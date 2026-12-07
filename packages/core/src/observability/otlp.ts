import { Layer } from "effect"
import { OtlpLogger } from "effect/unstable/observability"
import { Flag } from "../flag/flag"
import { InstallationChannel, InstallationVersion } from "../installation/version"
import { runID } from "./shared"

const endpoint = Flag.OTEL_EXPORTER_OTLP_ENDPOINT

const headers = Flag.OTEL_EXPORTER_OTLP_HEADERS
  ? Flag.OTEL_EXPORTER_OTLP_HEADERS.split(",").reduce(
      (acc, entry) => {
        const [key, ...value] = entry.split("=")
        acc[key] = value.join("=")
        return acc
      },
      {} as Record<string, string>,
    )
  : undefined

function resourceAttributes() {
  const value = process.env.OTEL_RESOURCE_ATTRIBUTES
  if (!value) return {}
  try {
    return Object.fromEntries(
      value.split(",").map((entry) => {
        const index = entry.indexOf("=")
        if (index < 1) throw new Error("Invalid OTEL_RESOURCE_ATTRIBUTES entry")
        return [decodeURIComponent(entry.slice(0, index)), decodeURIComponent(entry.slice(index + 1))]
      }),
    )
  } catch {
    return {}
  }
}

export function resource(): { serviceName: string; serviceVersion: string; attributes: Record<string, string> } {
  return {
    serviceName: "opencode",
    serviceVersion: InstallationVersion,
    attributes: {
      ...resourceAttributes(),
      "deployment.environment.name": InstallationChannel,
      "opencode.client": Flag.OPENCODE_CLIENT,
      "opencode.run": runID,
      "service.instance.id": runID,
    },
  }
}

export function loggers() {
  if (!endpoint) return []
  return [OtlpLogger.make({ url: `${endpoint}/v1/logs`, resource: resource(), headers })]
}

export async function tracingLayer() {
  if (!endpoint) return Layer.empty
  const NodeSdk = await import("@effect/opentelemetry/NodeSdk")
  const OTLP = await import("@opentelemetry/exporter-trace-otlp-http")
  const SdkBase = await import("@opentelemetry/sdk-trace-base")
  const { AsyncLocalStorageContextManager } = await import("@opentelemetry/context-async-hooks")
  const { context } = await import("@opentelemetry/api")

  // The Effect Node SDK does not register a global context manager, but the AI SDK uses it to parent spans.
  const manager = new AsyncLocalStorageContextManager()
  manager.enable()
  context.setGlobalContextManager(manager)

  // PERF/observability: optional head sampling via OPENCODE_TRACE_RATIO (default 1 = all traces).
  // Empty/garbage values fall back to full sampling; valid values are clamped to [0, 1].
  const parsed = Number(process.env.OPENCODE_TRACE_RATIO?.trim() || 1)
  const ratio = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 0), 1) : 1
  const base = ratio < 1 ? new SdkBase.ParentBasedSampler({ root: new SdkBase.TraceIdRatioBasedSampler(ratio) }) : undefined

  // Every statement the Effect SQL client runs gets its own span (db.query.text
  // included), which made sql.execute ~40% of all spans and most of the OTLP
  // export cost for statements whose CPU cost is already visible in the
  // profiler. Keep them off by default; OPENCODE_TRACE_SQL=1 records them.
  const dropSQL = process.env.OPENCODE_TRACE_SQL !== "1"
  const sampler: {
    shouldSample: InstanceType<typeof SdkBase.ParentBasedSampler>["shouldSample"]
    toString(): string
  } = {
    shouldSample(context, traceId, spanName, spanKind, attributes, links) {
      if (dropSQL && spanName === "sql.execute") return { decision: SdkBase.SamplingDecision.NOT_RECORD }
      return base
        ? base.shouldSample(context, traceId, spanName, spanKind, attributes, links)
        : { decision: SdkBase.SamplingDecision.RECORD_AND_SAMPLED }
    },
    toString() {
      return `SQLFilteringSampler{drop=${dropSQL},ratio=${ratio},parent=${base ? "sampled" : "root"}}`
    },
  }

  return NodeSdk.layer(() => ({
    resource: resource(),
    // NodeSdk.layer only forwards `tracerConfig` into the tracer provider; a
    // top-level `sampler` is silently ignored (and a conditional spread hides
    // it from excess-property checking), which made the ratio a no-op.
    tracerConfig: { sampler },
    spanProcessor: new SdkBase.BatchSpanProcessor(
      new OTLP.OTLPTraceExporter({
        url: `${endpoint}/v1/traces`,
        headers,
      }),
    ),
  }))
}

export * as Otlp from "./otlp"

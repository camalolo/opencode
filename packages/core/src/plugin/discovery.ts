import { Duration, Effect, Option, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/unstable/http"
import type { CredentialValue, ModelV2Info } from "@opencode-ai/sdk/v2/types"
import { Config } from "../config"
import { ConfigProvider } from "../config/provider"
import { ModelsDev } from "../models-dev"
import { define } from "./internal"

const packageName = "@ai-sdk/openai-compatible"
const refreshInterval = Duration.minutes(10)
const fetchTimeout = Duration.seconds(10)
const decodeJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)

type DiscoveredEntry = Record<string, unknown>
type DiscoveredModel = Pick<
  ModelV2Info,
  "name" | "api" | "capabilities" | "variants" | "time" | "cost" | "status" | "enabled" | "limit"
>
type DiscoveredSnapshot = { signature: string; models: Record<string, DiscoveredModel> }
type Target = { providerID: string; baseURL: string; apiKey?: string }

export const DiscoveryPlugin = define<Config.Service | ModelsDev.Service | HttpClient.HttpClient>({
  id: "provider-discovery",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    const modelsDev = yield* ModelsDev.Service
    const http = yield* HttpClient.HttpClient
    let snapshots = new Map<string, DiscoveredSnapshot>()

    const resolveTargets = Effect.fnUntraced(function* () {
      const documents = (yield* config.entries()).filter(
        (entry): entry is Config.Document => entry.type === "document",
      )
      const merged = new Map<string, { discover?: boolean; api?: ConfigProvider.Info["api"] }>()
      for (const document of documents) {
        for (const [id, item] of Object.entries(document.info.providers ?? {})) {
          const current = merged.get(id) ?? {}
          merged.set(id, { discover: item.discover ?? current.discover, api: item.api ?? current.api })
        }
      }
      const configured = Array.from(merged.entries()).filter(([, item]) => item.discover === true)
      if (configured.length === 0) return []
      const data = yield* modelsDev.get()
      return yield* Effect.forEach(
        configured,
        Effect.fnUntraced(function* ([providerID, item]) {
          const api = item.api ?? modelsDevApi(data[providerID])
          if (!api || api.type !== "aisdk" || api.package !== packageName || !api.url) return undefined
          const connection = yield* ctx.integration.connection.active(providerID)
          const credential = connection
            ? yield* ctx.integration.connection.resolve(connection).pipe(Effect.catch(() => Effect.succeed(undefined)))
            : undefined
          const target: Target = {
            providerID,
            baseURL: api.url,
            apiKey: resolvedKey(credential, api.settings?.apiKey),
          }
          return target
        }),
        { concurrency: "unbounded" },
      ).pipe(Effect.map((items) => items.filter((item): item is Target => item !== undefined)))
    })

    const refresh = Effect.fnUntraced(function* () {
      const targets = yield* resolveTargets()
      const fetched = yield* Effect.forEach(
        targets,
        (target) =>
          discoverModelsFromEndpoint({ http, baseURL: target.baseURL, apiKey: target.apiKey }).pipe(
            Effect.map((result) => ({ providerID: target.providerID, result })),
          ),
        { concurrency: "unbounded" },
      )
      const next = new Map<string, DiscoveredSnapshot>()
      let changed = false
      for (const item of fetched) {
        const previous = snapshots.get(item.providerID)
        if (!item.result) {
          if (previous) next.set(item.providerID, previous)
          continue
        }
        if (previous?.signature === item.result.signature) {
          next.set(item.providerID, previous)
          continue
        }
        next.set(item.providerID, item.result)
        changed = true
      }
      const pruned = Array.from(snapshots.keys()).some((providerID) => !next.has(providerID))
      snapshots = next
      return changed || pruned
    })

    yield* refresh().pipe(
      Effect.catchCause((cause) =>
        Effect.logError("provider discovery refresh failed", { cause }).pipe(Effect.as(false)),
      ),
    )

    yield* ctx.catalog.transform((catalog) => {
      for (const [providerID, snapshot] of snapshots) {
        if (!catalog.provider.get(providerID)) continue
        for (const [modelID, model] of Object.entries(snapshot.models)) {
          if (catalog.model.get(providerID, modelID)) continue
          catalog.model.update(providerID, modelID, (draft) => {
            draft.name = model.name
            draft.api = { ...model.api }
            draft.capabilities = {
              tools: model.capabilities.tools,
              input: [...model.capabilities.input],
              output: [...model.capabilities.output],
            }
            draft.variants = model.variants.map((variant) => ({
              id: variant.id,
              headers: { ...variant.headers },
              body: { ...variant.body },
            }))
            draft.time = { released: model.time.released }
            draft.cost = model.cost.map((cost) => ({
              input: cost.input,
              output: cost.output,
              cache: { ...cost.cache },
            }))
            draft.status = model.status
            draft.enabled = model.enabled
            draft.limit = { ...model.limit }
          })
        }
      }
    })

    yield* Effect.gen(function* () {
      yield* Effect.sleep(refreshInterval)
      const changed = yield* refresh().pipe(
        Effect.catchCause((cause) =>
          Effect.logError("provider discovery refresh failed", { cause }).pipe(Effect.as(false)),
        ),
      )
      if (changed) yield* ctx.catalog.reload()
    }).pipe(Effect.forever, Effect.ignore, Effect.forkScoped)
  }),
})

function resolvedKey(credential: CredentialValue | undefined, configured: unknown) {
  if (credential?.type === "key") return credential.key
  if (credential?.type === "oauth") return credential.access
  return typeof configured === "string" ? configured : undefined
}

function modelsDevApi(provider: ModelsDev.Provider | undefined): ConfigProvider.Info["api"] | undefined {
  if (provider?.npm !== packageName || !provider.api) return undefined
  return { type: "aisdk", package: provider.npm, url: provider.api }
}

function discoverModelsFromEndpoint(input: { http: HttpClient.HttpClient; baseURL: string; apiKey?: string }) {
  const url = `${input.baseURL.replace(/\/+$/, "")}/models`
  const request = input.apiKey
    ? HttpClientRequest.setHeader("Authorization", `Bearer ${input.apiKey}`)(HttpClientRequest.get(url))
    : HttpClientRequest.get(url)
  return input.http.execute(request).pipe(
    Effect.flatMap((response) => response.text),
    Effect.map((text) => Option.getOrUndefined(decodeJson(text))),
    Effect.map((json) => {
      const models: Record<string, DiscoveredModel> = {}
      const normalized: Array<ReturnType<typeof normalizeDiscoveredEntry> & { id: string }> = []
      for (const entry of entriesFrom(json)) {
        const normalizedEntry = normalizeDiscoveredEntry(entry)
        const id = normalizedEntry.id
        if (!id || models[id]) continue
        if (entry.active === false) continue
        const outputs = asStrings(entry.output_modalities)
        if (outputs && !outputs.includes("text")) continue
        normalized.push({ ...normalizedEntry, id })
        models[id] = discoveredModel({ modelID: id, baseURL: input.baseURL, entry })
      }
      normalized.sort((a, b) => a.id.localeCompare(b.id))
      return { signature: JSON.stringify(normalized), models }
    }),
    Effect.timeout(fetchTimeout),
    Effect.catch(() => Effect.succeed(undefined)),
  )
}

function entriesFrom(json: unknown): DiscoveredEntry[] {
  if (Array.isArray(json)) return json.filter(isRecord)
  if (isRecord(json) && Array.isArray(json.data)) return json.data.filter(isRecord)
  return []
}

function discoveredModel(input: { modelID: string; baseURL: string; entry: DiscoveredEntry }): DiscoveredModel {
  const cost = discoveredCost(input.entry)
  const limits = discoveredLimits(input.entry)
  const name =
    typeof input.entry.name === "string" && input.entry.name.trim() ? input.entry.name : input.modelID
  const release = typeof input.entry.release_date === "string" ? Date.parse(input.entry.release_date) : NaN
  return {
    name,
    api: { id: input.modelID, type: "aisdk", package: packageName, url: input.baseURL },
    capabilities: {
      tools: true,
      input: discoveredModalities(input.entry),
      output: ["text"],
    },
    variants: discoveredReasoningLevels(input.entry).map((level) => ({
      id: level,
      headers: {},
      body: { reasoning_effort: level },
    })),
    time: { released: Number.isFinite(release) ? release : 0 },
    cost: [
      {
        input: cost.input,
        output: cost.output,
        cache: { read: cost.cache_read, write: cost.cache_write },
      },
    ],
    status: "active",
    enabled: true,
    limit: limits,
  }
}

function discoveredModalities(entry: DiscoveredEntry) {
  const inputs = discoveredInputs(entry)
  const has = (modality: string) =>
    inputs.some((item) =>
      modality === "pdf"
        ? item === "pdf" || item === "application/pdf"
        : item === modality || item.startsWith(`${modality}/`),
    )
  return ["text", ...["audio", "image", "video", "pdf"].filter(has)]
}

function discoveredReasoningLevels(entry: DiscoveredEntry): string[] {
  const caps = discoveredCapabilities(entry)
  const capsReasoning = isRecord(caps?.reasoning) ? caps.reasoning : undefined
  return asStrings(entry.reasoning_levels) ?? asStrings(capsReasoning?.effort) ?? []
}

function normalizeDiscoveredEntry(entry: DiscoveredEntry) {
  const cost = discoveredCost(entry)
  const limits = discoveredLimits(entry)
  const caps = discoveredCapabilities(entry)
  const capsReasoning = isRecord(caps?.reasoning) ? caps.reasoning : undefined
  const levels = asStrings(entry.reasoning_levels) ?? asStrings(capsReasoning?.effort) ?? []
  const release = typeof entry.release_date === "string" ? Date.parse(entry.release_date) : NaN
  return {
    id: typeof entry.id === "string" ? entry.id : undefined,
    name: typeof entry.name === "string" && entry.name.trim() ? entry.name : undefined,
    limit: limits,
    inputs: [...discoveredInputs(entry)].sort(),
    reasoning:
      entry.can_reason === true || capsReasoning?.supported === true || (asStrings(entry.reasoning_levels)?.length ?? 0) > 0,
    levels,
    cost,
    release: Number.isFinite(release) ? release : 0,
  }
}

function discoveredCost(entry: DiscoveredEntry) {
  const empty = { input: 0, output: 0, cache_read: 0, cache_write: 0 }
  const cost = entry.cost
  if (isRecord(cost)) {
    const input = asPrice(cost.input)
    const output = asPrice(cost.output)
    if (input !== undefined || output !== undefined) {
      return {
        input: input ?? 0,
        output: output ?? 0,
        cache_read: asPrice(cost.cache_read) ?? 0,
        cache_write: asPrice(cost.cache_write) ?? 0,
      }
    }
  }
  const pricing = entry.pricing
  if (isRecord(pricing)) {
    const perMillion = (() => {
      const input = asPrice(pricing.input_per_1m)
      const output = asPrice(pricing.output_per_1m)
      if (input === undefined && output === undefined) return undefined
      return {
        input: input ?? 0,
        output: output ?? 0,
        cache_read: asPrice(pricing.cached_input_per_1m) ?? asPrice(pricing.cache_read_per_1m) ?? 0,
        cache_write: asPrice(pricing.cache_write_per_1m) ?? 0,
      }
    })()
    if (perMillion) return perMillion
    const prompt = asPrice(pricing.prompt)
    const completion = asPrice(pricing.completion)
    if (prompt !== undefined || completion !== undefined) {
      return {
        input: (prompt ?? 0) * 1_000_000,
        output: (completion ?? 0) * 1_000_000,
        cache_read: (asPrice(pricing.input_cache_read) ?? 0) * 1_000_000,
        cache_write: (asPrice(pricing.input_cache_write) ?? 0) * 1_000_000,
      }
    }
  }
  let input = 0
  let output = 0
  const properties = entry.properties
  if (!Array.isArray(properties)) return empty
  for (const prop of properties) {
    const id = isRecord(prop) ? prop.property_id : undefined
    const value = isRecord(prop) ? prop.value : undefined
    if (id !== "price" || !Array.isArray(value)) continue
    for (const item of value) {
      if (!isRecord(item)) continue
      const unit = item.unit
      const price = item.price
      if (typeof price !== "number" || !Number.isFinite(price)) continue
      if (unit === "per M input tokens") input = price
      if (unit === "per M output tokens") output = price
    }
  }
  return { input, output, cache_read: 0, cache_write: 0 }
}

function discoveredLimits(entry: DiscoveredEntry) {
  const limit = isRecord(entry.limit) ? entry.limit : undefined
  return {
    context: nonNegativeInt(
      asNumber(entry.context_length) ?? asNumber(entry.context_window) ?? asNumber(limit?.context),
    ),
    output: nonNegativeInt(
      asNumber(entry.max_completion_tokens) ??
        asNumber(entry.max_output_length) ??
        asNumber(entry.default_max_tokens) ??
        asNumber(limit?.output),
    ),
  }
}

function discoveredCapabilities(entry: DiscoveredEntry) {
  return isRecord(entry.capabilities) ? entry.capabilities : undefined
}

function discoveredInputs(entry: DiscoveredEntry): string[] {
  const flat = asStrings(entry.input_modalities)
  if (flat) return flat
  const modalities = isRecord(entry.modalities) ? entry.modalities : undefined
  return asStrings(modalities?.input) ?? ["text"]
}

function nonNegativeInt(value: number | undefined) {
  if (value === undefined) return 0
  return Math.max(0, Math.trunc(value))
}

function asNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function asPrice(value: unknown) {
  return asNumber(typeof value === "string" ? Number(value) : value)
}

function asStrings(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

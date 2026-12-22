import { SessionV1 } from "@opencode-ai/core/v1/session"

export type Routing = SessionV1.Routing
export type RoutingCandidate = NonNullable<Routing["dropped"]>[number]

const HEADER = "x-routing"

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Parse the proxy's `X-Routing` response header. The header is single-line
 * ASCII JSON, but it is untrusted input: anything malformed is treated as
 * absent rather than surfacing an error.
 */
export const parse = (value: string | undefined | null): Routing | undefined => {
  if (!value) return undefined
  let data: unknown
  try {
    data = JSON.parse(value)
  } catch {
    return undefined
  }
  return fromUnknown(data)
}

/** Parse routing from an extracted response-header record (lowercased keys). */
export const fromHeaders = (headers: Record<string, string> | undefined): Routing | undefined => {
  if (!headers) return undefined
  const raw = headers[HEADER] ?? Object.entries(headers).find(([key]) => key.toLowerCase() === HEADER)?.[1]
  return parse(raw)
}

/**
 * Validate an untrusted parsed value (e.g. from the LLMEvent providerMetadata
 * escape hatch) into a Routing shape.
 */
export const fromUnknown = (value: unknown): Routing | undefined => {
  if (!isRecord(value)) return undefined
  const item = value
  const routing: Routing = {}
  if (typeof item.served === "string" && item.served !== "") routing.served = item.served
  if (finite(item.status)) routing.status = item.status
  if (finite(item.attempt)) routing.attempt = item.attempt
  if (item.side === "planner" || item.side === "executor") routing.side = item.side
  if (Array.isArray(item.dropped)) {
    const dropped = item.dropped.flatMap((entry): RoutingCandidate[] => {
      if (!isRecord(entry)) return []
      const candidate = entry.candidate
      if (typeof candidate !== "string" || candidate === "") return []
      const next: RoutingCandidate = { candidate }
      if (finite(entry.status)) next.status = entry.status
      if (typeof entry.reason === "string" && entry.reason !== "") next.reason = entry.reason
      return [next]
    })
    if (dropped.length > 0) routing.dropped = dropped
  }
  if (Array.isArray(item.skipped)) {
    const skipped = item.skipped.filter((entry): entry is string => typeof entry === "string" && entry !== "")
    if (skipped.length > 0) routing.skipped = skipped
  }
  if (routing.served === undefined && routing.dropped === undefined && routing.skipped === undefined) return undefined
  return routing
}

/**
 * A routing record means the response was rerouted when candidates fell out
 * of the chain before the answer — including pre-flight skips, which reroute
 * with `attempt: 1` and no dropped entry.
 */
export const isReroute = (routing: Routing): boolean =>
  (routing.dropped?.length ?? 0) > 0 || (routing.skipped?.length ?? 0) > 0

/**
 * Fold a later routing record (next provider step or retry attempt of the
 * same assistant message) into the accumulated one: the serving fields follow
 * the newest record, while dropped/skipped candidates accumulate in order.
 */
export const merge = (prev: Routing | undefined, next: Routing): Routing => {
  if (!prev) return next
  const merged: Routing = {
    served: next.served ?? prev.served,
    status: next.status ?? prev.status,
    attempt: next.attempt ?? prev.attempt,
    side: next.side ?? prev.side,
    dropped: mergeDropped(prev.dropped, next.dropped),
    skipped: mergeSkipped(prev.skipped, next.skipped),
  }
  if (merged.dropped?.length === 0) delete merged.dropped
  if (merged.skipped?.length === 0) delete merged.skipped
  if (merged.served === undefined) delete merged.served
  if (merged.status === undefined) delete merged.status
  if (merged.attempt === undefined) delete merged.attempt
  if (merged.side === undefined) delete merged.side
  return merged
}

const sameCandidate = (a: RoutingCandidate, b: RoutingCandidate) =>
  a.candidate === b.candidate && a.status === b.status && a.reason === b.reason

function mergeDropped(prev: RoutingCandidate[] | undefined, next: RoutingCandidate[] | undefined) {
  if (!prev?.length) return next
  if (!next?.length) return prev
  const merged = [...prev]
  for (const entry of next) {
    if (!merged.some((item) => sameCandidate(item, entry))) merged.push(entry)
  }
  return merged
}

function mergeSkipped(prev: string[] | undefined, next: string[] | undefined) {
  if (!prev?.length) return next
  if (!next?.length) return prev
  return [...prev, ...next.filter((entry) => !prev.includes(entry))]
}

export * as SessionRouting from "./routing"

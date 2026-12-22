import type { AssistantMessage, Routing } from "@opencode-ai/sdk/v2"

/**
 * Per-assistant-message proxy reroute summary, built from the routing
 * metadata the LLM proxy reports via its `X-Routing` response header.
 */
export type RoutingNotice = {
  served?: { candidate: string; status?: number }
  dropped: { candidate: string; status?: number; reason?: string }[]
  skipped: string[]
}

/** One `candidate (status)` hop of the notice line, in failover order. */
export type RoutingSegment = { label: string; failed?: boolean }

/**
 * The render signal for a reroute: non-empty `dropped` or `skipped`. A
 * reroute can happen with `attempt: 1` when the primary was skipped
 * pre-flight (quota dead-until marks and the like) — `served` alone is not
 * a reroute.
 */
export function routingNotice(message: AssistantMessage): RoutingNotice | undefined {
  const routing = message.routing
  if (!routing) return undefined
  const dropped = routing.dropped ?? []
  const skipped = routing.skipped ?? []
  if (dropped.length === 0 && skipped.length === 0) return undefined
  return {
    served: routing.served ? { candidate: routing.served, status: routing.status } : undefined,
    dropped,
    skipped,
  }
}

/**
 * Which candidate answered this message; the value the next assistant
 * message's routing is compared against for the announce-on-change rule.
 */
export function routingServed(message: AssistantMessage): string | undefined {
  return message.routing?.served
}

const candidateLabel = (entry: { candidate: string; status?: number }) =>
  entry.status === undefined ? entry.candidate : `${entry.candidate} (${entry.status})`

/** The muted one-liner's hops: each dropped/skipped candidate, then the server. */
export function routingSegments(notice: RoutingNotice, failedLabel: string): RoutingSegment[] {
  const segments: RoutingSegment[] = notice.dropped.map((entry) => ({ label: candidateLabel(entry) }))
  for (const entry of notice.skipped) segments.push({ label: entry })
  if (notice.served) segments.push({ label: candidateLabel(notice.served) })
  else segments.push({ label: failedLabel, failed: true })
  return segments
}

/** Expanded detail lines: drop reasons and pre-flight skips. */
export function routingDetails(notice: RoutingNotice): string[] {
  const lines = notice.dropped.map((entry) => (entry.reason ? `${candidateLabel(entry)} — ${entry.reason}` : candidateLabel(entry)))
  return [...lines, ...notice.skipped]
}

/**
 * Decide per assistant message whether its reroute is announced. The proxy
 * announces every rerouted turn (a quota-dead primary reroutes for hours),
 * so the UI shows the notice only when the serving candidate changed versus
 * the previous assistant message — or on the session's first reroute.
 */
export function collectRoutingNotices(messages: AssistantMessage[]): Map<string, RoutingNotice> {
  const notices = new Map<string, RoutingNotice>()
  let previousServed: string | undefined
  for (const message of messages) {
    const routing: Routing | undefined = message.routing
    const notice = routingNotice(message)
    if (notice && (previousServed === undefined || routing?.served !== previousServed)) {
      notices.set(message.id, notice)
    }
    const served = routingServed(message)
    if (served) previousServed = served
  }
  return notices
}

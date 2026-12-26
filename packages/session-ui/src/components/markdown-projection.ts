import type { Block, Projection } from "./markdown-stream"

export function completedProjection(text: string): Projection {
  return { text, blocks: [{ raw: text, src: text, mode: "full" }] }
}

export function pendingProjection(text: string): Projection {
  return { text, blocks: text ? [{ raw: text, src: text, mode: "live" }] : [] }
}

// Never render a stale projection. `latest` can come from a worker request
// that failed (project error, dispose, worker crash) or was replaced without
// a successor; reading a failed resource's `latest` throws, which would kill
// the render effect and leave the message frozen at its last partial frame.
// A finished message always gets a synchronous completed projection so the
// final render never depends on the worker round-trip.
export function resolveProjection(input: {
  text: string
  latest: Projection | undefined
  streaming: boolean
  failed: boolean
}): Projection {
  if (!input.streaming) return completedProjection(input.text)
  if (input.latest?.text === input.text) return input.latest
  if (input.latest?.text && !input.failed) return input.latest
  return pendingProjection(input.text)
}

export function canReusePendingBlock(current: Pick<Block, "mode" | "raw"> | undefined, next: Block) {
  if (!current || current.mode !== next.mode) return false
  if (next.mode === "code" || next.mode === "live") return next.raw.startsWith(current.raw)
  return current.raw === next.raw
}

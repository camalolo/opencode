import type { OpenCodeEvent } from "@opencode-ai/client/promise"
import type { Event } from "@opencode-ai/sdk/v2/client"
import { createSimpleContext } from "@opencode-ai/ui/context"
import { createGlobalEmitter } from "@solid-primitives/event-bus"
import { makeEventListener } from "@solid-primitives/event-listener"
import { type Accessor, batch, createMemo, createResource, onCleanup, onMount } from "solid-js"
import { createApiForServer, createSdkForServer, type ServerApi } from "@/utils/server"
import { useLanguage } from "./language"
import { usePlatform } from "./platform"
import { ServerConnection, useServer } from "./server"
import { createRefCountMap } from "@/utils/refcount"
import { useGlobal } from "./global"
import { ServerScope } from "@/utils/server-scope"
import { detectServerProtocol, type ServerProtocol } from "@/utils/server-protocol"
import { createCompatibleApi, type CompatibleApi } from "@/utils/server-compat"
import { sessionEventTimestamp, type NextSessionEvent } from "./server-session-next-reducer"

const isAbortError = (error: unknown) =>
  error !== null && typeof error === "object" && "name" in error && error.name === "AbortError"

const isStreamClosed = (error: unknown, signal?: AbortSignal) => isAbortError(error) || signal?.aborted === true
export type ServerEvent = Event & { current?: OpenCodeEvent | NextSessionEvent }
type QueuedServerEvent = { directory: string; payload: ServerEvent }
type DeltaEvent = OpenCodeEvent | NextSessionEvent
type CurrentDelta = {
  event: DeltaEvent
  key: string
  field: "delta" | "text"
  fragment: string
}

const NEXT_SESSION_EVENT_PREFIX = "session.next."

const nextSessionEvent = (
  type: string,
  id: string | undefined,
  data: Record<string, unknown>,
  extra?: { created?: number; metadata?: Record<string, unknown>; location?: NextSessionEvent["location"] },
): NextSessionEvent | undefined => {
  if (!type.startsWith(NEXT_SESSION_EVENT_PREFIX)) return
  return {
    id,
    type: type as NextSessionEvent["type"],
    created: extra?.created ?? sessionEventTimestamp(data.timestamp),
    ...(extra?.metadata ? { metadata: extra.metadata } : {}),
    ...(extra?.location ? { location: extra.location } : {}),
    data,
  }
}

export function adaptLegacyServerEvent(directory: string | undefined, payload: Event): ServerEvent {
  const raw = payload as Event & { id?: string; type?: string; properties?: unknown }
  if (typeof raw.type !== "string" || !raw.type.startsWith(NEXT_SESSION_EVENT_PREFIX)) return raw
  const data =
    raw.properties !== null && typeof raw.properties === "object"
      ? (raw.properties as Record<string, unknown>)
      : {}
  const current = nextSessionEvent(raw.type, raw.id, data, {
    location: directory ? { directory } : undefined,
  })
  if (!current) return raw
  return { ...raw, current } as ServerEvent
}

export function adaptServerEvent(event: OpenCodeEvent): ServerEvent {
  const raw = event as unknown as {
    id?: string
    type: string
    data?: unknown
    created?: number
    metadata?: Record<string, unknown>
    location?: NextSessionEvent["location"]
  }
  if (raw.type.startsWith(NEXT_SESSION_EVENT_PREFIX)) {
    const data = raw.data !== null && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : {}
    const current = nextSessionEvent(raw.type, raw.id, data, {
      created: raw.created,
      metadata: raw.metadata,
      location: raw.location,
    })
    if (!current) return event as unknown as ServerEvent
    return { id: raw.id, type: raw.type, properties: data, current } as ServerEvent
  }
  if (event.type === "permission.v2.asked") {
    return {
      id: event.id,
      type: "permission.asked",
      properties: {
        id: event.data.id,
        sessionID: event.data.sessionID,
        permission: event.data.action,
        patterns: event.data.resources,
        always: event.data.save ?? [],
        metadata: event.data.metadata ?? {},
        tool:
          event.data.source?.type === "tool"
            ? { messageID: event.data.source.messageID, callID: event.data.source.callID }
            : undefined,
      },
      current: event,
    } as ServerEvent
  }
  if (event.type === "permission.v2.replied")
    return { id: event.id, type: "permission.replied", properties: event.data, current: event } as ServerEvent
  if (event.type === "question.v2.asked")
    return { id: event.id, type: "question.asked", properties: event.data, current: event } as ServerEvent
  if (event.type === "question.v2.replied")
    return { id: event.id, type: "question.replied", properties: event.data, current: event } as ServerEvent
  if (event.type === "question.v2.rejected")
    return { id: event.id, type: "question.rejected", properties: event.data, current: event } as ServerEvent
  return { id: event.id, type: event.type, properties: event.data, current: event } as ServerEvent
}

const coalescedKey = (event: QueuedServerEvent) => {
  if (event.payload.type === "lsp.updated") return `lsp.updated:${event.directory}`
  if (event.payload.type === "message.part.updated") {
    const part = event.payload.properties.part
    return `message.part.updated:${event.directory}:${part.messageID}:${part.id}`
  }
  return undefined
}

export function enqueueServerEvent(queue: QueuedServerEvent[], event: QueuedServerEvent) {
  const key = coalescedKey(event)
  const previous = queue[queue.length - 1]
  if (key && previous && coalescedKey(previous) === key) {
    queue[queue.length - 1] = event
    return false
  }
  queue.push(event)
  return true
}

export function coalesceServerEvents(events: QueuedServerEvent[]) {
  const output: QueuedServerEvent[] = []
  events.forEach((event) => {
    const current = currentDelta(event.payload.current)
    if (current) {
      const previous = output[output.length - 1]
      const prior = currentDelta(previous?.payload.current)
      if (previous && prior && previous.directory === event.directory && prior.key === current.key) {
        const fragment = prior.fragment + current.fragment
        const data = { ...(current.event.data as Record<string, unknown>), [current.field]: fragment }
        output[output.length - 1] = {
          directory: event.directory,
          payload: {
            ...event.payload,
            properties: data,
            current: { ...current.event, data } as ServerEvent["current"],
          } as ServerEvent,
        }
        return
      }
      output.push(event)
      return
    }
    if (event.payload.type !== "message.part.delta") {
      output.push(event)
      return
    }
    const props = event.payload.properties
    const previous = output[output.length - 1]
    if (
      !previous ||
      previous.payload.type !== "message.part.delta" ||
      previous.directory !== event.directory ||
      previous.payload.properties.messageID !== props.messageID ||
      previous.payload.properties.partID !== props.partID ||
      previous.payload.properties.field !== props.field
    ) {
      output.push({
        directory: event.directory,
        payload: { ...event.payload, properties: { ...props } },
      })
      return
    }
    output[output.length - 1] = {
      directory: event.directory,
      payload: {
        ...event.payload,
        properties: { ...props, delta: previous.payload.properties.delta + props.delta },
      },
    }
  })
  return output
}

export function dispatchServerEvents(
  output: QueuedServerEvent[],
  emit: (event: QueuedServerEvent) => void,
  onError?: (event: QueuedServerEvent, error: unknown) => void,
) {
  // Listeners run synchronously in registration order and lastEventId has
  // already advanced past this batch, so a throwing listener must not abort
  // the loop: the replay on reconnect cannot recover the events that would
  // be skipped, and messages silently vanish from the live timeline.
  for (const event of output) {
    try {
      emit(event)
    } catch (error) {
      console.error("[global-sdk] event dispatch failed", event.payload.type, error)
      onError?.(event, error)
    }
  }
}

function currentDelta(event: DeltaEvent | undefined): CurrentDelta | undefined {
  if (!event || typeof event.type !== "string") return
  const data = event.data as Record<string, unknown> | undefined
  if (!data || typeof data !== "object") return
  if (event.type === "session.text.delta" || event.type === "session.next.text.delta")
    return {
      event,
      key: `${event.type}:${data.sessionID}:${data.assistantMessageID}:${data.ordinal ?? data.textID}`,
      field: "delta",
      fragment: typeof data.delta === "string" ? data.delta : "",
    }
  if (event.type === "session.reasoning.delta" || event.type === "session.next.reasoning.delta")
    return {
      event,
      key: `${event.type}:${data.sessionID}:${data.assistantMessageID}:${data.ordinal ?? data.reasoningID}`,
      field: "delta",
      fragment: typeof data.delta === "string" ? data.delta : "",
    }
  if (event.type === "session.tool.input.delta" || event.type === "session.next.tool.input.delta")
    return {
      event,
      key: `${event.type}:${data.sessionID}:${data.assistantMessageID}:${data.callID}`,
      field: "delta",
      fragment: typeof data.delta === "string" ? data.delta : "",
    }
  if (event.type === "session.compaction.delta" || event.type === "session.next.compaction.delta")
    return {
      event,
      key: `${event.type}:${data.sessionID}`,
      field: "text",
      fragment: typeof data.text === "string" ? data.text : "",
    }
}

export function resumeStreamAfterPageShow(event: PageTransitionEvent, start: () => unknown) {
  if (!event.persisted) return
  start()
}

type ServerEventEmitter = ReturnType<typeof createGlobalEmitter<{ [key: string]: ServerEvent }>>
type ServerSDKBase = {
  server: ServerConnection.Any
  scope: ServerScope
  protocol: Promise<ServerProtocol>
  protocolKind: Accessor<ServerProtocol | undefined>
  url: string
  client: ReturnType<typeof createSdkForServer>
  api: CompatibleApi
  currentApi: ServerApi
  event: {
    on: ServerEventEmitter["on"]
    listen: ServerEventEmitter["listen"]
    start: () => Promise<void> | undefined
  }
  onReconnect: (listener: () => void) => () => void
  onSnapshotRequired: (listener: () => void) => () => void
  onStatusRefresh: (listener: () => void) => () => void
  createClient: (
    opts: Omit<Parameters<typeof createSdkForServer>[0], "server" | "fetch">,
  ) => ReturnType<typeof createSdkForServer>
}

function createServerSdkContextBase(server: ServerConnection.Any, scope: ServerScope): ServerSDKBase {
  const platform = usePlatform()
  const abort = new AbortController()

  const eventFetch = (() => {
    if (!platform.fetch || !server) return
    try {
      const url = new URL(server.http.url)
      const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1"
      if (url.protocol === "http:" && !loopback) return platform.fetch
    } catch {
      return
    }
  })()

  const eventApi = createApiForServer({ server: server.http, fetch: eventFetch })
  const eventSdk = createSdkForServer({
    signal: abort.signal,
    fetch: eventFetch,
    server: server.http,
  })
  const protocol = detectServerProtocol(server.http, platform.fetch ?? globalThis.fetch)
  const [protocolKind] = createResource(
    () => protocol,
    (value) => value,
  )
  const emitter = createGlobalEmitter<{
    [key: string]: ServerEvent
  }>()

  type Queued = QueuedServerEvent
  const FLUSH_FRAME_MS = 16
  const STREAM_YIELD_MS = 8
  const RECONNECT_DELAY_MS = 250
  // A server restart (deploy) leaves the browser's connection pool for the
  // host sick for a while: new stream requests fail instantly or hang until
  // the heartbeat watchdog aborts them. Hammering at the base delay cannot
  // fix that state and only churns sockets, so consecutive failures escalate
  // the wait up to this cap. The first successful event resets it.
  const RECONNECT_MAX_DELAY_MS = 5_000
  // Both event protocols heartbeat every 10 seconds. If nothing arrives for
  // ~2.5 beats the stream is dead (phone sleep/wake, silent network loss): the
  // pending read never settles, so the retry loop below never fires on its
  // own. A side-channel timer aborts the attempt to force a reconnect.
  // Reconnects are cheap when the server supports Last-Event-ID resume (it
  // replays the missed events instead of forcing a full refetch), so a
  // conservative margin matters less than fast recovery on flaky networks.
  const HEARTBEAT_IDLE_MS = 25_000
  const STREAM_CHECK_MS = 5_000

  let queue: Queued[] = []
  let buffer: Queued[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let last = 0

  const flush = () => {
    if (timer) clearTimeout(timer)
    timer = undefined

    if (queue.length === 0) return

    const events = queue
    queue = buffer
    buffer = events
    queue.length = 0

    last = Date.now()
    const output = coalesceServerEvents(events)
    batch(() => {
      let failed = false
      dispatchServerEvents(
        output,
        (event) => emitter.emit(event.directory, event.payload),
        (event) => {
          // lastEventId already advanced past this event, so a reconnect
          // replay can never deliver it again: rebuild every open store from
          // the server instead of leaving the skipped event silently missing.
          failed = true
          console.warn("[global-sdk] resyncing after event dispatch failure", {
            id: (event.payload as { id?: unknown }).id,
            type: event.payload.type,
            directory: event.directory,
          })
        },
      )
      if (failed) for (const listener of snapshotListeners) listener()
    })

    buffer.length = 0
  }

  const schedule = () => {
    if (timer) return
    const elapsed = Date.now() - last
    timer = setTimeout(flush, Math.max(0, FLUSH_FRAME_MS - elapsed))
  }

  let streamErrorLogged = false
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  let attempt: AbortController | undefined
  let run: Promise<void> | undefined
  let started = false
  let generation = 0
  let everConnected = false
  let lastEventAt = 0
  // cursor of the last applied v1 event (evt_ ids are monotonic, so the
  // server can replay "everything after" it on reconnect via Last-Event-ID)
  let lastEventId: string | undefined
  // boot id from the server's connection markers: a change means the server
  // restarted since the last event was seen, so its ring cannot vouch for
  // the gap and a resume must fall back to a full resync
  let lastBoot: string | undefined
  let streamCheck: ReturnType<typeof setInterval> | undefined
  const reconnectListeners = new Set<() => void>()
  // Heavy full-state resync listeners: only fired when the server says a
  // replay cannot vouch for the gap (buffer overflow, restart) — see the
  // server.resumed / server.snapshot-required handling below.
  const snapshotListeners = new Set<() => void>()
  // A first stream connect long after this context was created (document
  // loaded while its tab was hidden, or the server was unreachable at boot)
  // cannot vouch for events between the boot fetches and the stream, and a
  // fresh document has no Last-Event-ID cursor to replay them — treat it
  // like any other bridged gap and resync.
  const FIRST_CONNECT_RESYNC_MS = 5_000
  const created = Date.now()
  // Lightweight liveness refresh: unlike the full-refetch reconnect listeners
  // (which only fire when a gap actually had events), this runs on EVERY
  // successful (re)connect so sessions that started or finished a turn during
  // a silent gap - no events to replay, e.g. a model thinking without
  // streaming - still get their busy/idle status immediately.
  const statusListeners = new Set<() => void>()

  const abortStaleStream = () => {
    if (!started || !attempt || lastEventAt === 0) return
    if (Date.now() - lastEventAt > HEARTBEAT_IDLE_MS) attempt.abort()
  }

  // Browsers throttle timers in background tabs and phones freeze the page
  // on lock: on those wakeups the socket is usually half-dead while
  // lastEventAt still looks recent to the stalled checker. Cut detection
  // short by aborting immediately when the page becomes visible again and
  // the stream has been quiet for more than one heartbeat interval.
  if (typeof document !== "undefined") {
    const onVisible = () => {
      if (document.visibilityState !== "visible") return
      if (started && attempt && lastEventAt > 0 && Date.now() - lastEventAt > 10_000) attempt.abort()
    }
    document.addEventListener("visibilitychange", onVisible)
    abort.signal.addEventListener("abort", () => document.removeEventListener("visibilitychange", onVisible))
  }

  // v1 event stream via a raw reader instead of the generated SDK: the SDK
  // cannot send Last-Event-ID, and resume needs it. Yields the same
  // { directory?, payload } objects the SDK stream produced.
  async function* v1EventStream(input: { signal: AbortSignal }) {
    const headers: Record<string, string> = {}
    if (lastEventId) headers["last-event-id"] = lastEventId
    const doFetch = eventFetch ?? globalThis.fetch
    const base = server.http.url.endsWith("/") ? server.http.url.slice(0, -1) : server.http.url
    const response = await doFetch(`${base}/global/event`, { headers, signal: input.signal } as RequestInit)
    if (!response.ok || !response.body) throw new Error(`event stream HTTP ${response.status}`)
    const reader = response.body.getReader()
    // A consumer exit without signal abort (a throw that abandons the
    // for-await) must still release the response, or the browser keeps the
    // request in-flight and holds a per-host connection slot for the dead
    // stream — exactly the state a deploy restart leaves behind.
    try {
      const decoder = new TextDecoder()
      let carry = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        carry += decoder.decode(value, { stream: true })
        let boundary = carry.indexOf("\n\n")
        while (boundary !== -1) {
          const frame = carry.slice(0, boundary)
          carry = carry.slice(boundary + 2)
          boundary = carry.indexOf("\n\n")
          for (const rawLine of frame.split("\n")) {
            const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
            if (!line.startsWith("data:")) continue
            const text = line.slice(5).trim()
            if (!text) continue
            try {
              yield JSON.parse(text) as { directory?: string; payload: Event }
            } catch {
              // skip malformed frames; the next heartbeat proves liveness
            }
          }
        }
      }
    } finally {
      void reader.cancel().catch(() => {})
    }
  }

  const start = () => {
    if (started) return run
    started = true
    if (streamCheck === undefined) streamCheck = setInterval(abortStaleStream, STREAM_CHECK_MS)
    const active = ++generation
    const previous = run
    const current = (async () => {
      if (previous) await previous
      // Consecutive failed attempts drive the reconnect backoff; any event
      // proves the stream is live again and resets it.
      let failures = 0
      // oxlint-disable-next-line no-unmodified-loop-condition -- `started` is set to false by stop() which also aborts; both flags are checked to allow graceful exit
      while (!abort.signal.aborted && started && generation === active) {
        attempt = new AbortController()
        // Measure silence within this attempt only; otherwise a slow first
        // event on a fresh connection looks like a stale stream and gets
        // aborted by the checker before it can ever deliver.
        lastEventAt = Date.now()
        const onAbort = () => {
          attempt?.abort()
        }
        abort.signal.addEventListener("abort", onAbort)
        try {
          const kind = await protocol
          const events =
            kind === "v1"
              ? v1EventStream({ signal: attempt.signal })
              : eventApi.event.subscribe({ signal: attempt.signal })
          let yielded = Date.now()
          // A server with Last-Event-ID resume answers a cursor-bearing
          // reconnect with server.resumed + the missed events, so state
          // catches up from the replay and the full-refetch listeners can be
          // skipped. Any other first event (old server, snapshot-required,
          // fresh connect) falls through to the listener path: the first event
          // proves the stream is live and listeners close the gap.
          let pendingReconnect = everConnected || Date.now() - created > FIRST_CONNECT_RESYNC_MS
          for await (const event of events) {
            streamErrorLogged = false
            lastEventAt = Date.now()
            everConnected = true
            failures = 0
            const legacy = "payload" in event
            const payload = legacy
              ? adaptLegacyServerEvent(event.directory, event.payload as Event)
              : adaptServerEvent(event)
            const marker = legacy ? (payload.type as string) : undefined
            const markerBoot = legacy ? (payload.properties as { boot?: unknown } | undefined)?.boot : undefined
            if (typeof markerBoot === "string") {
              const bootChanged = lastBoot !== undefined && lastBoot !== markerBoot
              lastBoot = markerBoot
              // replayed events after a restart are still valid, but they say
              // nothing about what happened between disconnect and restart:
              // resync alongside the replay
              if (bootChanged && pendingReconnect) {
                pendingReconnect = false
                for (const listener of reconnectListeners) listener()
                for (const listener of snapshotListeners) listener()
                // A restart usually means a deploy swapped the UI out from
                // under this page: its lazy chunks may no longer exist in
                // dist and fail to import mid-session. Reload once; the
                // fresh document records the new boot as its first connect
                // and never re-enters this branch for it.
                location.reload()
              }
            }
            if (marker === "server.resumed") {
              // A complete resume (no snapshot-required) proves the ring
              // vouches for the whole gap: every missed event is replayed
              // below through the normal reducer, in order, exactly once —
              // the same sequence a live connection would have delivered.
              // Deltas apply through the store without a full refetch, so
              // only the cheap status refresh runs here. Partial gaps are
              // signalled separately via server.snapshot-required.
              pendingReconnect = false
              console.info("[global-sdk] stream resumed", {
                boot: markerBoot,
                replayed: (payload.properties as { replayed?: unknown } | undefined)?.replayed,
                cursor: lastEventId,
              })
              for (const listener of statusListeners) listener()
              continue
            }
            if (marker === "server.snapshot-required") {
              console.warn("[global-sdk] snapshot required", { boot: markerBoot, cursor: lastEventId })
              for (const listener of reconnectListeners) listener()
              for (const listener of snapshotListeners) listener()
              for (const listener of statusListeners) listener()
              continue
            }
            if (pendingReconnect) {
              pendingReconnect = false
              for (const listener of reconnectListeners) listener()
              for (const listener of snapshotListeners) listener()
            }
            if (marker === "server.connected") for (const listener of statusListeners) listener()
            if (legacy && typeof (payload as { id?: unknown }).id === "string") lastEventId = (payload as { id: string }).id
            // Legacy v1 streams carry a "sync" event type that no longer
            // exists in the v2 Event union — widen the check, keep the skip.
            if (legacy && (payload as { type?: string }).type === "sync") continue
            const directory = legacy ? (event.directory ?? "global") : (event.location?.directory ?? "global")
            if (enqueueServerEvent(queue, { directory, payload })) schedule()

            if (Date.now() - yielded < STREAM_YIELD_MS) continue
            yielded = Date.now()
            await wait(0)
          }
        } catch (error) {
          if (!isStreamClosed(error, attempt?.signal) && !streamErrorLogged) {
            streamErrorLogged = true
            console.error("[global-sdk] event stream failed", {
              url: server.http.url,
              fetch: eventFetch ? "platform" : "webview",
              error,
            })
          }
          failures++
        } finally {
          abort.signal.removeEventListener("abort", onAbort)
          attempt = undefined
        }

        if (abort.signal.aborted || !started || generation !== active) return
        // Escalate across consecutive failures (a restart window, a browser
        // connection pool clogged with the dead stream's sockets) instead of
        // retrying at 4 Hz; one failure keeps the snappy base delay.
        await wait(Math.min(RECONNECT_DELAY_MS * 2 ** Math.max(failures - 1, 0), RECONNECT_MAX_DELAY_MS))
      }
    })().finally(() => {
      if (run !== current) return
      run = undefined
      flush()
    })
    run = current
    return run
  }

  const stop = () => {
    started = false
    generation++
    attempt?.abort()
    if (streamCheck !== undefined) {
      clearInterval(streamCheck)
      streamCheck = undefined
    }
  }

  onMount(() => {
    makeEventListener(window, "pagehide", stop)
    makeEventListener(window, "pageshow", (event) => resumeStreamAfterPageShow(event, start))
    let hiddenAt = 0
    // Timers stay frozen until after visibilitychange on wake; check at once
    // so a stream that died mid-freeze reconnects immediately, not 35s later.
    makeEventListener(document, "visibilitychange", () => {
      if (document.visibilityState !== "visible") {
        hiddenAt = Date.now()
        return
      }
      // OS sleep and screen locks stop the stream via pagehide while the
      // matching wake pageshow never carries persisted=true (mobile freeze
      // paths). start() is idempotent, so revive unconditionally or the page
      // stays frozen at an old checkpoint until a manual reload.
      void start()
      abortStaleStream()
      // Background timers are throttled down to once per minute after a while
      // hidden; apply anything still sitting in the event queue at once
      // instead of showing stale content until the next throttled flush.
      flush()
      // A slept/frozen tab can miss status transitions without ever dropping
      // the stream (or reconnecting with an empty gap): refresh liveness on
      // return so a turn started/ended while away is not shown stale.
      if (hiddenAt && Date.now() - hiddenAt > 30_000) for (const listener of statusListeners) listener()
      hiddenAt = 0
    })
    // Page Lifecycle API: a tab frozen while visible fires `resume` on
    // restore without any visibilitychange — the other revival gap.
    const onLifecycleResume = () => {
      void start()
      abortStaleStream()
    }
    document.addEventListener("resume", onLifecycleResume)
    onCleanup(() => document.removeEventListener("resume", onLifecycleResume))
  })

  onCleanup(() => {
    stop()
    abort.abort()
    flush()
  })

  const sdk = createSdkForServer({
    server: server.http,
    fetch: platform.fetch,
    throwOnError: true,
  })
  const currentApi: ServerApi = createApiForServer({ server: server.http, fetch: platform.fetch })
  const legacy = (directory?: string) =>
    createSdkForServer({
      server: server.http,
      fetch: platform.fetch,
      throwOnError: true,
      directory,
    })
  const api = createCompatibleApi({ protocol, current: currentApi, legacy })

  return {
    server,
    scope,
    protocol,
    protocolKind,
    url: server.http.url,
    client: sdk,
    api,
    currentApi,
    event: {
      on: emitter.on.bind(emitter),
      listen: emitter.listen.bind(emitter),
      start,
    },
    onReconnect: (listener: () => void) => {
      reconnectListeners.add(listener)
      return () => reconnectListeners.delete(listener)
    },
    onSnapshotRequired: (listener: () => void) => {
      snapshotListeners.add(listener)
      return () => snapshotListeners.delete(listener)
    },
    onStatusRefresh: (listener: () => void) => {
      statusListeners.add(listener)
      return () => statusListeners.delete(listener)
    },
    createClient(opts: Omit<Parameters<typeof createSdkForServer>[0], "server" | "fetch">) {
      return createSdkForServer({
        server: server.http,
        fetch: platform.fetch,
        ...opts,
      })
    },
  }
}

export type ServerSDK = ServerSDKBase & {
  ensureDirSdkContext: (directory: string) => ReturnType<typeof createDirSdkContext>
}

export function createServerSdkContext(server: ServerConnection.Any, scope: ServerScope): ServerSDK {
  const sdk = createServerSdkContextBase(server, scope)
  return Object.assign(sdk, {
    ensureDirSdkContext: createRefCountMap((dir) => createDirSdkContext(dir, sdk)),
  })
}

export const { use: useServerSDK, provider: ServerSDKProvider } = createSimpleContext({
  name: "ServerSDK",
  // Returns an accessor so the resolved server can change reactively (e.g. a
  // /new-session draft retargeting its server) without re-instantiating the subtree.
  init: (props: { server?: Accessor<ServerConnection.Any | undefined> }) => {
    const global = useGlobal()
    const language = useLanguage()
    const server = useServer()

    return createMemo<ServerSDK>(() => {
      const conn = props.server?.() ?? server.current
      if (!conn) throw new Error(language.t("error.serverSDK.noServerAvailable"))
      return global.ensureServerCtx(conn).sdk
    })
  },
})

export function useServerProtocol() {
  const serverSDK = useServerSDK()
  return createMemo(() => serverSDK().protocolKind())
}

type SDKEventMap = {
  [key in Event["type"]]: Extract<ServerEvent, { type: key }>
}

function createDirSdkContext(directory: string, serverSDK: ServerSDKBase) {
  const client = serverSDK.createClient({
    directory,
    throwOnError: true,
  })

  const emitter = createGlobalEmitter<SDKEventMap>()

  const unsub = serverSDK.event.on(directory, (event) => {
    emitter.emit(event.type, event)
  })
  onCleanup(unsub)

  return {
    scope: serverSDK.scope,
    protocol: serverSDK.protocol,
    directory,
    client,
    api: createCompatibleApi({
      protocol: serverSDK.protocol,
      current: serverSDK.currentApi,
      legacy: (next) => serverSDK.createClient({ directory: next ?? directory, throwOnError: true }),
      directory,
    }),
    event: emitter,
    get url() {
      return serverSDK.url
    },
    createClient(opts: Parameters<typeof serverSDK.createClient>[0]) {
      return serverSDK.createClient(opts)
    },
  }
}

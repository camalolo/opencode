import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionSleepTable, SessionTable } from "@opencode-ai/core/session/sql"
import { Cause, Context, Effect, Layer } from "effect"
import { eq } from "drizzle-orm"
import { EffectBridge } from "@/effect/bridge"
import { SessionID } from "./schema"
import { Session } from "./session"

export const DAY = 24 * 60 * 60 * 1000

export interface Preview {
  readonly days: number
  readonly candidates: number
}

export interface StartResult {
  readonly started: boolean
  readonly reason?: string
  readonly candidates?: number
}

export interface Status {
  running: boolean
  days?: number
  startedAt?: number
  finishedAt?: number
  candidates?: number
  deleted?: number
  error?: string
}

export interface Interface {
  /**
   * Count the whole sessions (roots) whose entire tree has been idle for
   * `days`. Read-only, never deletes anything.
   */
  readonly preview: (days: number) => Effect.Effect<Preview>
  /**
   * Start deleting the sessions `preview` reports, in the background. Returns
   * immediately; poll `status()` for progress. Only one prune runs at a time.
   */
  readonly start: (days: number) => Effect.Effect<StartResult>
  readonly status: () => Effect.Effect<Status>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPrune") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const sessions = yield* Session.Service
    const bridge = yield* EffectBridge.make()

    const state: Status = { running: false }

    // Whole conversation = root session plus its children. A root is a
    // candidate only when the newest activity anywhere in its tree is older
    // than the cutoff: a child still working must never be deleted because its
    // parent looks stale. Armed sleeps do not bump `session.time_updated`, so
    // any pending trigger protects its session and every ancestor explicitly.
    const candidates = Effect.fn("SessionPrune.candidates")(function* (days: number) {
      const cutoff = Date.now() - days * DAY
      const rows = yield* db
        .select({ id: SessionTable.id, parent: SessionTable.parent_id, updated: SessionTable.time_updated })
        .from(SessionTable)
        .all()
      const pending = yield* db
        .select({ id: SessionSleepTable.session_id })
        .from(SessionSleepTable)
        .where(eq(SessionSleepTable.status, "pending"))
        .all()

      const parents = new Map<string, string | null>()
      const updated = new Map<string, number>()
      const children = new Map<string, string[]>()
      for (const row of rows) {
        parents.set(row.id, row.parent ?? null)
        updated.set(row.id, row.updated)
        if (row.parent) {
          const list = children.get(row.parent) ?? []
          list.push(row.id)
          children.set(row.parent, list)
        }
      }

      const latest = new Map<string, number>()
      const newest = (id: string): number => {
        const known = latest.get(id)
        if (known !== undefined) return known
        let value = updated.get(id) ?? 0
        for (const child of children.get(id) ?? []) value = Math.max(value, newest(child))
        latest.set(id, value)
        return value
      }

      const armed = new Set<string>()
      for (const row of pending) {
        let id: string | null | undefined = row.id
        while (id && !armed.has(id)) {
          armed.add(id)
          id = parents.get(id) ?? null
        }
      }

      return rows
        .filter((row) => !row.parent && !armed.has(row.id) && newest(row.id) < cutoff)
        .map((row) => row.id)
    })

    const run = (ids: SessionID[]) =>
      Effect.gen(function* () {
        let deleted = 0
        for (const id of ids) {
          // remove() swallows its own failures (broken sessions included) and
          // publishes session.deleted, which is what actually drops the rows.
          // A session that vanished since the scan is a no-op, not a failure.
          yield* sessions.remove(id).pipe(Effect.ignore)
          deleted += 1
          state.deleted = deleted
          // Yield the writer lock between deletes so live sessions keep
          // answering while a large backlog is trimmed.
          if (deleted % 20 === 0) yield* Effect.sleep("10 millis")
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            state.error = Cause.pretty(cause)
            yield* Effect.logError("session prune failed", { cause: state.error })
          }),
        ),
        Effect.ensuring(
          Effect.gen(function* () {
            state.running = false
            state.finishedAt = Date.now()
            yield* Effect.logInfo("session prune finished", {
              days: state.days,
              candidates: state.candidates,
              deleted: state.deleted,
              durationMs: state.startedAt ? state.finishedAt - state.startedAt : 0,
              error: state.error,
            })
          }),
        ),
      )

    const preview: Interface["preview"] = Effect.fn("SessionPrune.preview")(
      function* (days: number) {
        return { days, candidates: (yield* candidates(days)).length }
      },
      Effect.orDie,
    )

    const start: Interface["start"] = Effect.fn("SessionPrune.start")(function* (days: number) {
      if (state.running) {
        yield* Effect.logInfo("session prune already running", { days })
        return { started: false, reason: "A prune is already running" }
      }
      // Claim the flag before the async scan so two requests cannot both start.
      state.running = true
      state.days = days
      state.startedAt = Date.now()
      state.finishedAt = undefined
      state.candidates = 0
      state.deleted = 0
      state.error = undefined

      let forked = false
      return yield* Effect.gen(function* () {
        const ids = yield* candidates(days).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              state.error = Cause.pretty(cause)
              yield* Effect.logError("session prune failed", { cause: state.error })
              return [] as SessionID[]
            }),
          ),
        )
        state.candidates = ids.length
        if (state.error) return { started: false, reason: state.error }
        yield* Effect.logInfo("session prune started", { days, candidates: ids.length })
        if (ids.length === 0) {
          yield* Effect.logInfo("session prune finished", {
            days,
            candidates: 0,
            deleted: 0,
            durationMs: state.startedAt ? Date.now() - state.startedAt : 0,
          })
          return { started: true, candidates: 0 }
        }
        bridge.fork(run(ids))
        forked = true
        return { started: true, candidates: ids.length }
      }).pipe(
        // A disconnect mid-scan interrupts this effect before the background
        // job owns the flag; never leave the prune stuck in "running".
        Effect.ensuring(
          Effect.sync(() => {
            if (!forked) {
              state.running = false
              state.finishedAt = Date.now()
            }
          }),
        ),
      )
    })

    const status: Interface["status"] = Effect.fn("SessionPrune.status")(function* () {
      return { ...state }
    })

    return Service.of({ preview, start, status })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer,
  deps: [Database.node, Session.node],
})

export * as SessionPrune from "./prune"

export * as ToolRanking from "./ranking"

import { sql } from "drizzle-orm"
import { Context, Effect, Layer, Ref, Schedule, Semaphore } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"

/** How far back tool usage is counted. */
const WINDOW_MS = 90 * 24 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The usage window is kept as per-day buckets so a rescan only has to read
 * parts it has not seen yet: every refresh walks the `part` table forward from
 * the last `(time_created, id)` it counted instead of re-parsing the whole
 * table (a full windowed rescan of a large database costs seconds on the
 * database worker, every ten minutes).
 */
const REFRESH_MS = 10 * 60 * 1000

/** Parts read per query so one refresh never holds the database worker for long. */
const BATCH = 500

type Usage = {
  readonly global: ReadonlyMap<string, number>
  readonly byDirectory: ReadonlyMap<string, ReadonlyMap<string, number>>
}

type State = {
  /** Last `time_created` counted; undefined until the first walk reaches the end. */
  readonly cursor: number | undefined
  /** `${day}\0${directory}\0${name}` -> count. Days before the window are dropped on scan. */
  readonly buckets: ReadonlyMap<string, number>
  readonly usage: Usage
}

type Row = {
  readonly time_created: number
  readonly directory: string | null
  readonly tool: string | null
  /** JSON text of `metadata.toolCalls` (code-mode child calls), when it is an array. */
  readonly calls: string | null
}

const emptyUsage: Usage = { global: new Map(), byDirectory: new Map() }

const bucketKey = (day: number, directory: string | null, name: string) =>
  `${day}\0${directory ?? ""}\0${name}`

const decodeBucketKey = (key: string) => {
  const first = key.indexOf("\0")
  const second = key.indexOf("\0", first + 1)
  return {
    day: Number(key.slice(0, first)),
    directory: key.slice(first + 1, second),
    name: key.slice(second + 1),
  }
}

/**
 * Tool usage counts derived from recorded tool parts. Code-mode child calls
 * are counted from the `execute` part's recorded call list so they keep
 * informing catalog ranking after direct tool calls disappear.
 *
 * Counting is incremental: rows removed after they were counted (session
 * revert, pruned parts) keep counting until their day leaves the window, and
 * rows inserted with an old `time_created` after the cursor passed them are
 * not seen. Parts sharing the exact `time_created` of a batch boundary can
 * straddle the page cut and be missed. All three only shift ranking weights,
 * never correctness of the tools.
 *
 * The walk keysets on `time_created` alone (`ORDER BY time_created`, the
 * existing `part_time_created_idx`) so SQLite streams and stops at `LIMIT`
 * instead of materializing and sorting the remaining range: an `(time, id)`
 * keyset turns the `WHERE` into a `MULTI-INDEX OR`, which re-scans and sorts
 * everything past the cursor on every batch (measured 17s for a 40k-part
 * walk, versus 326ms for this form).
 */
export interface Interface {
  /** Usage counts for one directory, falling back to all-directory totals. */
  readonly counts: (directory?: string) => Effect.Effect<ReadonlyMap<string, number>>
  /** Walk parts recorded since the last scan and refresh the counts. */
  readonly refresh: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ToolRanking") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const state = yield* Ref.make<State>({ cursor: undefined, buckets: new Map(), usage: emptyUsage })
    // Overlapping walks (boot scan + first reader + periodic refresh) would
    // double count rows both of them read.
    const lock = Semaphore.makeUnsafe(1)

    const scan = Effect.fn("ToolRanking.scan")(function* () {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const cutoffDay = Math.floor((Date.now() - WINDOW_MS) / DAY_MS)
          const current = yield* Ref.get(state)
          const buckets = new Map(current.buckets)
          let cursor = current.cursor

          const record = (row: Row) => {
            const day = Math.floor(row.time_created / DAY_MS)
            if (day < cutoffDay) return
            const add = (name: string | null) => {
              if (!name) return
              const key = bucketKey(day, row.directory, name)
              buckets.set(key, (buckets.get(key) ?? 0) + 1)
            }
            add(row.tool)
            if (!row.calls) return
            const calls: unknown = JSON.parse(row.calls)
            if (!Array.isArray(calls)) return
            for (const call of calls) {
              if (call && typeof call === "object" && "tool" in call && typeof call.tool === "string") add(call.tool)
            }
          }

          for (;;) {
            const rows = yield* database.db
              .all<Row>(sql`
                SELECT p.time_created AS time_created, s.directory AS directory,
                  json_extract(p.data, '$.tool') AS tool,
                  CASE WHEN json_type(p.data, '$.metadata.toolCalls') = 'array'
                    THEN json_extract(p.data, '$.metadata.toolCalls') END AS calls
                FROM part p
                LEFT JOIN session s ON s.id = p.session_id
                WHERE json_extract(p.data, '$.type') = 'tool'
                  AND p.time_created > ${cursor ?? -1}
                ORDER BY p.time_created
                LIMIT ${BATCH}
              `)
              .pipe(Effect.orDie)
            for (const row of rows) record(row)
            const last = rows.at(-1)
            if (last) cursor = last.time_created
            if (rows.length < BATCH) break
          }

          const global = new Map<string, number>()
          const byDirectory = new Map<string, Map<string, number>>()
          for (const [key, count] of buckets) {
            const bucket = decodeBucketKey(key)
            if (bucket.day < cutoffDay) {
              buckets.delete(key)
              continue
            }
            global.set(bucket.name, (global.get(bucket.name) ?? 0) + count)
            if (!bucket.directory) continue
            const counts = byDirectory.get(bucket.directory) ?? new Map<string, number>()
            counts.set(bucket.name, (counts.get(bucket.name) ?? 0) + count)
            byDirectory.set(bucket.directory, counts)
          }
          yield* Ref.set(state, { cursor, buckets, usage: { global, byDirectory } })
        }),
      )
    })

    const guarded = scan().pipe(Effect.catchCause((cause) => Effect.logWarning("tool usage scan failed", { cause })))

    // The boot scan may run before the process has done any work (tests seed
    // rows afterwards), so the first reader also triggers one scan of its own.
    const firstScan = yield* Effect.cached(guarded)

    yield* Effect.forkScoped(guarded.pipe(Effect.repeat(Schedule.spaced(REFRESH_MS)), Effect.ignore))

    const counts: Interface["counts"] = Effect.fnUntraced(function* (directory?: string) {
      const current = yield* Ref.get(state)
      if (current.usage.global.size === 0) yield* firstScan
      const latest = yield* Ref.get(state)
      const local = directory ? latest.usage.byDirectory.get(directory) : undefined
      return local && local.size > 0 ? local : latest.usage.global
    })

    return Service.of({ counts, refresh: scan })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node] })

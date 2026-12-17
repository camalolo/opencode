export * as SessionTempCleanup from "./session-temp-cleanup"

import path from "path"
import { Effect, Layer, Option, Schema, Schedule } from "effect"
import { inArray } from "drizzle-orm"
import { Database } from "./database/database"
import { SessionTable } from "./session/sql"
import { SessionSchema } from "./session/schema"
import { FSUtil } from "./fs-util"
import { Global } from "./global"
import { SessionTmp } from "./session-temp"
import { makeGlobalNode } from "./effect/app-node"

const GRACE_MS = 60 * 60 * 1000
const SWEEP_EVERY = "1 hour"
const SESSION_PREFIX = /^ses_/

// Session temp directories (`<tmp>/sessions/<sessionID>`) are removed with the
// session. Foreign keys do not cover the filesystem, so sessions deleted
// before this cleanup existed (or by a crash mid-removal) can leave orphans.
// Sweep missing sessions' directories, plus the legacy flat `<tmp>/uploads/<id>`
// layout, on startup and hourly. Live sessions' files are never touched.
export const sweep = Effect.fn("SessionTempCleanup.sweep")(function* () {
  const fs = yield* FSUtil.Service
  const global = yield* Global.Service
  const { db } = yield* Database.Service
  const cutoff = Date.now() - GRACE_MS

  const staleIn = Effect.fnUntraced(function* (root: string) {
    const entries = yield* fs.readDirectory(root).pipe(Effect.catch(() => Effect.succeed([] as string[])))
    const result: { id: string; dir: string }[] = []
    for (const entry of entries) {
      if (!SESSION_PREFIX.test(entry)) continue
      const dir = path.join(root, entry)
      const info = yield* fs.stat(dir).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (!info || info.type !== "Directory") continue
      const mtime = Option.getOrUndefined(info.mtime)
      if (mtime && mtime.getTime() > cutoff) continue
      result.push({ id: entry, dir })
    }
    return result
  })

  const stale = [
    ...(yield* staleIn(SessionTmp.sessionsDir(global.tmp))),
    ...(yield* staleIn(path.join(global.tmp, "uploads"))),
  ]
  if (stale.length === 0) return 0

  const alive = new Set<string>()
  const decodeID = Schema.decodeUnknownOption(SessionSchema.ID)
  const ids = [...new Set(stale.map((item) => item.id))].flatMap((id) => {
    const parsed = decodeID(id)
    return Option.isSome(parsed) ? [parsed.value] : []
  })
  for (let i = 0; i < ids.length; i += 500) {
    const rows = yield* db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(inArray(SessionTable.id, ids.slice(i, i + 500)))
      .all()
      .pipe(Effect.orDie)
    for (const row of rows) alive.add(row.id)
  }

  let removed = 0
  for (const item of stale) {
    if (alive.has(item.id)) continue
    yield* fs.remove(item.dir, { recursive: true }).pipe(Effect.catch(() => Effect.void))
    removed++
  }
  if (removed > 0) yield* Effect.logInfo("session temp cleanup removed orphan directories", { removed })
  return removed
})

const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* Effect.gen(function* () {
      yield* Effect.sleep("1 minute")
      yield* sweep().pipe(
        Effect.catchCause((cause) => Effect.logWarning("session temp cleanup failed", { cause })),
        Effect.repeat(Schedule.spaced(SWEEP_EVERY)),
      )
    }).pipe(Effect.forkScoped)
  }),
)

export const node = makeGlobalNode({
  name: "session-temp-cleanup",
  layer,
  deps: [Database.node, Global.node, FSUtil.node],
})

export * as Database from "./database"

import { EffectDrizzleSqlite } from "@opencode-ai/effect-drizzle-sqlite"
import { convertToIncrementalAutoVacuum, inspectAutoVacuum, layer as sqliteLayer } from "#sqlite"
import { Cause, Context, Effect, Layer } from "effect"
import { statfs } from "node:fs/promises"
import { Global } from "../global"
import { Flag } from "../flag/flag"
import { dirname, isAbsolute, join } from "path"
import { DatabaseMigration } from "./migration"
import { InstallationChannel } from "../installation/version"
import { makeGlobalNode } from "../effect/app-node"
import { KeyedMutex } from "../effect/keyed-mutex"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>

const AUTO_VACUUM_INCREMENTAL = 2
// VACUUM rewrites the file next to the original, so it needs roughly the
// current size again; keep a margin for page overhead and WAL frames.
const SPACE_MARGIN = 64 * 1024 * 1024

export interface Interface {
  db: DatabaseShape
}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/storage/Database") {}

// Incremental auto-vacuum has no steady-state cost beyond a pointer-map entry
// per page (~0.1% space, a few percent on page churn), but it is the only way
// free pages ever return to the filesystem without a manual VACUUM. Existing
// databases need a one-time conversion at open: it runs before the connection
// pool exists (the pool's reader connection blocks leaving WAL mode) and is
// serialized so two layer builds cannot race on the same file.
const conversionLock = KeyedMutex.makeUnsafe<string>()

const ensureIncrementalAutoVacuum = (filename: string) =>
  Effect.gen(function* () {
    const state = yield* Effect.promise(() => inspectAutoVacuum(filename))
    if (state.autoVacuum === AUTO_VACUUM_INCREMENTAL) return

    if (state.size > 0) {
      const available = yield* Effect.promise(() => statfs(dirname(filename))).pipe(
        Effect.map((stat) => Number(stat.bavail) * Number(stat.bsize)),
      )
      if (available < state.size + SPACE_MARGIN) {
        yield* Effect.logWarning("database auto-vacuum conversion needs more free space", {
          filename,
          size: state.size,
          available,
        })
        return
      }
    }

    yield* Effect.logInfo("converting database to incremental auto-vacuum", { filename, size: state.size })
    yield* Effect.promise(() => convertToIncrementalAutoVacuum(filename))
    yield* Effect.logInfo("database auto-vacuum conversion complete", { filename })
  })

const makeLayer = (filename: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      yield* conversionLock.withLock(filename)(ensureIncrementalAutoVacuum(filename)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("database auto-vacuum conversion skipped", { cause: Cause.pretty(cause) }),
        ),
      )

      return Layer.effect(
        Service,
        Effect.gen(function* () {
          const db = yield* makeDatabase
          yield* db.run("PRAGMA busy_timeout = 5000")
          yield* db.run("PRAGMA journal_mode = WAL")
          yield* db.run("PRAGMA synchronous = NORMAL")
          yield* db.run("PRAGMA cache_size = -64000")
          yield* db.run("PRAGMA foreign_keys = ON")
          // Without a size cap the WAL file keeps every page it ever held
          // until a checkpoint(TRUNCATE) shrinks it, so a burst of large
          // commits leaves a multi-hundred-MB file behind even after every
          // frame is checkpointed.
          yield* db.run("PRAGMA journal_size_limit = 268435456")
          yield* db.run("PRAGMA wal_checkpoint(PASSIVE)")
          yield* DatabaseMigration.apply(db)

          return { db }
        }).pipe(Effect.orDie),
      ).pipe(Layer.provide(sqliteLayer({ filename })))
    }),
  )

export function layerFromPath(filename: string) {
  return makeLayer(filename)
}

export function path() {
  if (Flag.OPENCODE_DB) {
    if (Flag.OPENCODE_DB === ":memory:" || isAbsolute(Flag.OPENCODE_DB)) return Flag.OPENCODE_DB
    return join(Global.Path.data, Flag.OPENCODE_DB)
  }
  if (
    ["latest", "beta", "prod"].includes(InstallationChannel) ||
    process.env.OPENCODE_DISABLE_CHANNEL_DB === "1" ||
    process.env.OPENCODE_DISABLE_CHANNEL_DB === "true"
  )
    return join(Global.Path.data, "opencode.db")
  return join(Global.Path.data, `opencode-${InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")}.db`)
}

export const node = makeGlobalNode({ service: Service, layer: layerFromPath(path()), deps: [] })

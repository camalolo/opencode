import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Database } from "@opencode-ai/core/database/database"
import { SessionFileReadTable } from "@opencode-ai/core/session/sql"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { and, eq } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import type { SessionID } from "../session/schema"

// Per-session record of files the model has read, enforcing read-before-edit/write.
// Stored in the database rather than process memory so a restart (deploy, crash)
// does not force the model to re-read files it has already seen.
export interface Interface {
  readonly markRead: (sessionID: SessionID, filePath: string) => Effect.Effect<void>
  readonly hasRead: (sessionID: SessionID, filePath: string) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ReadState") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service

    const markRead = Effect.fn("ReadState.markRead")(function* (sessionID: SessionID, filePath: string) {
      yield* db
        .insert(SessionFileReadTable)
        .values({ session_id: sessionID, path: FSUtil.normalizePath(filePath) })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
    })

    const hasRead = Effect.fn("ReadState.hasRead")(function* (sessionID: SessionID, filePath: string) {
      const row = yield* db
        .select({ path: SessionFileReadTable.path })
        .from(SessionFileReadTable)
        .where(
          and(
            eq(SessionFileReadTable.session_id, sessionID),
            eq(SessionFileReadTable.path, FSUtil.normalizePath(filePath)),
          ),
        )
        .get()
        .pipe(Effect.orDie)
      return row !== undefined
    })

    return Service.of({ markRead, hasRead })
  }),
)

export const node = LayerNode.make({ service: Service, layer, deps: [Database.node] })

export * as ReadState from "./read-state"

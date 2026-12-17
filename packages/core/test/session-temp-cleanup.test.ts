import { afterAll, describe, expect } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { Project } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { Database } from "@opencode-ai/core/database/database"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionTable } from "@opencode-ai/core/session/sql"
import { SessionTempCleanup } from "@opencode-ai/core/session-temp-cleanup"
import { SessionTmp } from "@opencode-ai/core/session-temp"
import { testEffect } from "./lib/effect"

const ROOT = mkdtempSync(path.join(tmpdir(), "opencode-session-temp-cleanup-"))
mkdirSync(path.join(ROOT, "data"), { recursive: true })
afterAll(() => rmSync(ROOT, { recursive: true, force: true }))

const databaseNode = makeGlobalNode({
  service: Database.Service,
  layer: Database.layerFromPath(path.join(ROOT, "data", "test.db")),
  deps: [],
})
const layer = AppNodeBuilder.build(
  LayerNode.group([SessionTempCleanup.node, Database.node, FSUtil.node, Global.node]),
  [
    [Global.node, Global.layerWith({ data: path.join(ROOT, "data"), tmp: path.join(ROOT, "tmp") })],
    [Database.node, databaseNode],
  ],
)
const it = testEffect(layer)

describe("SessionTempCleanup", () => {
  it.live("removes stale orphan directories and keeps live or recent ones", () =>
    Effect.gen(function* () {
      const { db } = yield* Database.Service
      const global = yield* Global.Service
      const fs = yield* FSUtil.Service
      const live = SessionSchema.ID.make("ses_live_session")
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({
          id: live,
          project_id: Project.ID.global,
          slug: "live",
          directory: "/project",
          title: "live",
          version: "test",
        })
        .run()
        .pipe(Effect.orDie)

      const liveDir = SessionTmp.dir(global.tmp, live)
      const orphanDir = SessionTmp.dir(global.tmp, "ses_orphan_session")
      const recentDir = SessionTmp.dir(global.tmp, "ses_recent_orphan")
      const legacyDir = path.join(global.tmp, "uploads", "ses_legacy_orphan")
      for (const dir of [liveDir, orphanDir, recentDir, legacyDir]) {
        yield* fs.ensureDir(dir).pipe(Effect.orDie)
      }
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
      for (const dir of [liveDir, orphanDir, legacyDir]) {
        yield* fs.utimes(dir, old, old).pipe(Effect.orDie)
      }

      const removed = yield* SessionTempCleanup.sweep()
      expect(removed).toBe(2)
      expect(yield* fs.exists(liveDir)).toBe(true)
      expect(yield* fs.exists(orphanDir)).toBe(false)
      expect(yield* fs.exists(recentDir)).toBe(true)
      expect(yield* fs.exists(legacyDir)).toBe(false)
    }),
  )
})

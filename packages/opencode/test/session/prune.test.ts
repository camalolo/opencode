import { describe, expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { SessionProjector } from "@opencode-ai/core/session/projector"
import { SessionSleepTable, SessionTable } from "@opencode-ai/core/session/sql"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { SessionPrune } from "@/session/prune"
import { SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"

const it = testEffect(
  LayerNode.compile(LayerNode.group([SessionPrune.node, Session.node, SessionProjector.node, Database.node])),
)

const DAY = 24 * 60 * 60 * 1000

function idleDays(sessionID: SessionID, days: number) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    // time_updated carries $onUpdate, so the ORM update builder would stamp
    // "now" over the backdate; go through raw SQL instead.
    yield* db.run(sql`update session set time_updated = ${Date.now() - days * DAY} where id = ${sessionID}`)
  })
}

function armSleep(sessionID: SessionID) {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db.insert(SessionSleepTable).values({
      id: `sleep_${sessionID}`,
      session_id: sessionID,
      condition: "",
      description: "test trigger",
      interval_ms: 60_000,
      check_timeout_ms: 1_000,
      deadline: Date.now() + DAY,
      cwd: "/tmp",
      next_check_at: Date.now(),
      status: "pending",
    })
  })
}

function sessionIDs() {
  return Effect.gen(function* () {
    const { db } = yield* Database.Service
    const rows = yield* db.select({ id: SessionTable.id }).from(SessionTable)
    return rows.map((row) => row.id)
  })
}

function waitForIdle() {
  return Effect.gen(function* () {
    const prune = yield* SessionPrune.Service
    for (let attempt = 0; attempt < 200; attempt++) {
      const status = yield* prune.status()
      if (!status.running) return status
      yield* Effect.sleep("20 millis")
    }
    return yield* prune.status()
  })
}

describe("session prune", () => {
  it.instance("counts only conversations whose whole tree is idle and not armed", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const prune = yield* SessionPrune.Service

      const idle = yield* sessions.create({ title: "idle" })
      const idleChild = yield* sessions.create({ parentID: idle.id, title: "idle child" })
      const recent = yield* sessions.create({ title: "recent" })
      // Parent stale but its child is working: the conversation must survive.
      const activeParent = yield* sessions.create({ title: "active parent" })
      const activeChild = yield* sessions.create({ parentID: activeParent.id, title: "active child" })
      // Root stale, but a sleep is armed on the child: it will wake later.
      const armed = yield* sessions.create({ title: "armed" })
      const armedChild = yield* sessions.create({ parentID: armed.id, title: "armed child" })

      yield* idleDays(idle.id, 40)
      yield* idleDays(idleChild.id, 40)
      yield* idleDays(activeParent.id, 40)
      yield* idleDays(armed.id, 40)
      yield* idleDays(armedChild.id, 40)
      yield* armSleep(armedChild.id)

      const preview = yield* prune.preview(30)
      expect(preview).toEqual({ days: 30, candidates: 1 })

      const wider = yield* prune.preview(60)
      expect(wider.candidates).toBe(0)

      expect(yield* sessionIDs()).toContain(recent.id)
      expect(yield* sessionIDs()).toContain(activeChild.id)
    }),
  )

  it.instance("deletes the whole conversation in the background", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const prune = yield* SessionPrune.Service

      const idle = yield* sessions.create({ title: "idle" })
      const idleChild = yield* sessions.create({ parentID: idle.id, title: "idle child" })
      const keep = yield* sessions.create({ title: "keep" })
      yield* idleDays(idle.id, 40)
      yield* idleDays(idleChild.id, 40)
      yield* idleDays(keep.id, 40)
      yield* armSleep(keep.id)

      const started = yield* prune.start(30)
      expect(started).toEqual({ started: true, candidates: 1 })

      const status = yield* waitForIdle()
      expect(status.running).toBe(false)
      expect(status.candidates).toBe(1)
      expect(status.deleted).toBe(1)
      expect(status.error).toBeUndefined()

      const ids = yield* sessionIDs()
      expect(ids).not.toContain(idle.id)
      expect(ids).not.toContain(idleChild.id)
      expect(ids).toContain(keep.id)
    }),
  )
})

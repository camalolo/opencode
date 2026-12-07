import { describe, expect } from "bun:test"
import { Database } from "@opencode-ai/core/database/database"
import { EventRetention } from "@opencode-ai/core/event-retention"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { EventSequenceTable, EventTable } from "@opencode-ai/core/event/sql"
import { ID } from "@opencode-ai/core/event"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([Database.node])))

const DAY = 24 * 60 * 60 * 1000

const seed = Effect.gen(function* () {
  const { db } = yield* Database.Service
  const aggregate = "ses_retention_test"
  yield* db
    .insert(EventSequenceTable)
    .values({ aggregate_id: aggregate, seq: 0 })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  let seq = 0
  const rows: (typeof EventTable.$inferInsert)[] = [
    {
      id: ID.make("evt_ret_old_part"),
      aggregate_id: aggregate,
      seq: seq++,
      type: "message.part.updated.1",
      data: { sessionID: aggregate, part: {}, time: Date.now() - 30 * DAY },
    },
    {
      id: ID.make("evt_ret_new_part"),
      aggregate_id: aggregate,
      seq: seq++,
      type: "message.part.updated.1",
      data: { sessionID: aggregate, part: {}, time: Date.now() - 1 * DAY },
    },
    {
      id: ID.make("evt_ret_old_msg"),
      aggregate_id: aggregate,
      seq: seq++,
      type: "message.updated.1",
      data: { sessionID: aggregate, info: { time: { updated: Date.now() - 30 * DAY } } },
    },
    {
      id: ID.make("evt_ret_old_msg_created"),
      aggregate_id: aggregate,
      seq: seq++,
      type: "message.updated.1",
      // real message events only carry created/completed, never updated
      data: { sessionID: aggregate, info: { time: { created: Date.now() - 30 * DAY } } },
    },
    {
      id: ID.make("evt_ret_old_session"),
      aggregate_id: aggregate,
      seq: seq++,
      type: "session.updated.1",
      data: { sessionID: aggregate, info: { time: { updated: Date.now() - 30 * DAY } } },
    },
  ]
  yield* db.insert(EventTable).values(rows).run().pipe(Effect.orDie)
  return { aggregate, ids: rows.map((row) => row.id!) }
})

describe("event.retention", () => {
  it.instance(
    "prunes old part/message journal rows and keeps everything else",
    () =>
      Effect.gen(function* () {
        const { aggregate, ids } = yield* seed
        const { db } = yield* Database.Service

        const deleted = yield* EventRetention.sweep(db)
        expect(deleted).toBe(3)

        const left = yield* db
          .select()
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, aggregate))
          .all()
          .pipe(Effect.orDie)
        const remaining = new Set(left.map((row) => row.id))
        expect(remaining.has(ID.make("evt_ret_old_part"))).toBe(false)
        expect(remaining.has(ID.make("evt_ret_old_msg"))).toBe(false)
        expect(remaining.has(ID.make("evt_ret_old_msg_created"))).toBe(false)
        expect(remaining.has(ID.make("evt_ret_new_part"))).toBe(true)
        expect(remaining.has(ID.make("evt_ret_old_session"))).toBe(true)

        expect(yield* EventRetention.sweep(db)).toBe(0)
        void ids
      }),
  )

  it.instance(
    "drains a backlog larger than one batch",
    () =>
      Effect.gen(function* () {
        const { db } = yield* Database.Service
        const aggregate = "ses_retention_backlog"
        yield* db
          .insert(EventSequenceTable)
          .values({ aggregate_id: aggregate, seq: 0 })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        const stale = Date.now() - 30 * 24 * 60 * 60 * 1000
        const fresh = Date.now() - 1 * 24 * 60 * 60 * 1000
        // more old prunable rows than one 2000-row batch, interleaved with
        // rows the sweep must keep
        const rows: (typeof EventTable.$inferInsert)[] = []
        for (let i = 0; i < 2001; i++) {
          rows.push({
            id: ID.make(`evt_backlog_old_${i}`),
            aggregate_id: aggregate,
            seq: i * 2,
            type: "message.part.updated.1",
            data: { sessionID: aggregate, part: {}, time: stale },
          })
          rows.push({
            id: ID.make(`evt_backlog_keep_${i}`),
            aggregate_id: aggregate,
            seq: i * 2 + 1,
            type: "session.updated.1",
            data: { sessionID: aggregate, info: { time: { updated: stale } } },
          })
        }
        rows.push({
          id: ID.make("evt_backlog_new_part"),
          aggregate_id: aggregate,
          seq: 100_000,
          type: "message.part.updated.1",
          data: { sessionID: aggregate, part: {}, time: fresh },
        })
        yield* db.insert(EventTable).values(rows).run().pipe(Effect.orDie)

        expect(yield* EventRetention.sweep(db)).toBe(2001)

        const left = yield* db
          .select({ id: EventTable.id })
          .from(EventTable)
          .where(eq(EventTable.aggregate_id, aggregate))
          .all()
          .pipe(Effect.orDie)
        expect(left).toHaveLength(2002)
        expect(new Set(left.map((row) => row.id)).has(ID.make("evt_backlog_new_part"))).toBe(true)
        expect(left.some((row) => row.id.includes("backlog_old"))).toBe(false)
      }),
    60_000,
  )
})

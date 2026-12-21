import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { eq } from "drizzle-orm"
import { Database } from "@opencode-ai/core/database/database"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionSleep } from "@opencode-ai/core/session/sleep"
import { SessionTable, SessionSleepTable } from "@opencode-ai/core/session/sql"
import { MessageID } from "@opencode-ai/core/v1/session"
import { tmpdir } from "./fixture/tmpdir"

const insertSession = (db: Database.Interface["db"], sessionID: string) =>
  Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({
        id: ProjectV2.ID.make(`prj_${sessionID}`),
        worktree: AbsolutePath.make("/tmp/test"),
        name: "test",
        sandboxes: [],
        time_created: 1,
        time_updated: 1,
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({
        id: SessionSchema.ID.make(sessionID),
        project_id: ProjectV2.ID.make(`prj_${sessionID}`),
        slug: sessionID,
        directory: AbsolutePath.make("/tmp/test"),
        title: "test",
        version: "test",
        time_created: 1,
        time_updated: 1,
      })
      .run()
      .pipe(Effect.orDie)
  })

const armInput = (sessionID: string, overrides: Partial<Parameters<typeof SessionSleep.arm>[1]> = {}) => ({
  id: SessionSleep.ID.ascending(),
  sessionID: SessionSchema.ID.make(sessionID),
  condition: "exit 1",
  description: "waiting for something",
  intervalMs: 60_000,
  checkTimeoutMs: 30_000,
  deadline: Date.now() + 3_600_000,
  cwd: "/tmp/test",
  nextCheckAt: Date.now(),
  ...overrides,
})

// One sqlite worker pair is built per test, which can take a few seconds on
// Windows; give the tests a generous timeout.
const TEST_TIMEOUT = 30_000

const withDb = (body: (db: Database.Interface["db"]) => Effect.Effect<void>) => async () => {
  await using tmp = await tmpdir()
  const filename = `${tmp.path}/test.sqlite`
  // layerFromPath applies pending migrations while building.
  await Effect.gen(function* () {
    const database = yield* Database.Service
    yield* body(database.db)
  }).pipe(Effect.provide(Database.layerFromPath(filename)), Effect.scoped, Effect.runPromise)
}

const itDb = (name: string, body: (db: Database.Interface["db"]) => Effect.Effect<void>) =>
  test(name, withDb(body), TEST_TIMEOUT)

describe("SessionSleep", () => {
  itDb(
    "arm inserts a pending trigger and replaces an existing pending one",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_a")
        const first = yield* SessionSleep.arm(db, armInput("ses_a"))
        expect(first.status).toBe("pending")

        const second = yield* SessionSleep.arm(db, armInput("ses_a"))
        expect(second.id).not.toBe(first.id)

        const fetched = yield* SessionSleep.get(db, SessionSchema.ID.make("ses_a"))
        expect(fetched?.id).toBe(second.id)

        const refreshedFirst = yield* SessionSleep.byID(db, first.id)
        expect(refreshedFirst?.status).toBe("cancelled")
      }),
  )

  itDb(
    "cancel disarms only the pending row",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_a")
        expect(yield* SessionSleep.cancel(db, SessionSchema.ID.make("ses_a"))).toBe(false)
        yield* SessionSleep.arm(db, armInput("ses_a"))
        expect(yield* SessionSleep.cancel(db, SessionSchema.ID.make("ses_a"))).toBe(true)
        expect(yield* SessionSleep.cancel(db, SessionSchema.ID.make("ses_a"))).toBe(false)
      }),
  )

  itDb(
    "loop_forever persists on arm and stopLoop breaks the chain on a terminal row",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_loop")
        const plain = yield* SessionSleep.arm(db, armInput("ses_loop"))
        expect(plain.loopForever).toBe(false)
        const looping = yield* SessionSleep.arm(db, armInput("ses_loop", { loopForever: true }))
        expect(looping.loopForever).toBe(true)

        // stopLoop only acts on a terminal fired/timed_out loop row.
        expect(yield* SessionSleep.stopLoop(db, SessionSchema.ID.make("ses_loop"))).toBe(false)
        yield* SessionSleep.finish(db, looping.id, "fired", SessionSleep.wakeMessageID(looping))
        expect(yield* SessionSleep.stopLoop(db, SessionSchema.ID.make("ses_loop"))).toBe(true)
        expect((yield* SessionSleep.byID(db, looping.id))?.loopForever).toBe(false)
        expect(yield* SessionSleep.stopLoop(db, SessionSchema.ID.make("ses_loop"))).toBe(false)
      }),
  )

  itDb(
    "claimCheck arbitrates and advances the schedule by the interval",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_a")
        const trigger = yield* SessionSleep.arm(db, armInput("ses_a", { intervalMs: 500 }))

        const due = yield* SessionSleep.due(db, Date.now() + 1)
        expect(due.map((row) => row.id)).toContain(trigger.id)

        expect(yield* SessionSleep.claimCheck(db, trigger.id, Date.now())).toBe(true)
        const claimed = yield* SessionSleep.byID(db, trigger.id)
        expect(claimed && claimed.nextCheckAt > Date.now() + 300).toBe(true)

        // Second claim before the interval elapses loses the race.
        expect(yield* SessionSleep.claimCheck(db, trigger.id, Date.now())).toBe(false)
      }),
  )

  itDb(
    "finish claims exactly once and feeds the deliverable queue",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_a")
        const trigger = yield* SessionSleep.arm(db, armInput("ses_a"))

        const won = yield* SessionSleep.finish(
          db,
          trigger.id,
          "fired",
          MessageID.make(`msg_sleep_${trigger.id}`),
          "payload",
        )
        expect(won).toBe(true)
        const lost = yield* SessionSleep.finish(db, trigger.id, "timed_out", MessageID.make(`msg_other_${trigger.id}`))
        expect(lost).toBe(false)

        const finished = yield* SessionSleep.byID(db, trigger.id)
        expect(finished?.status).toBe("fired")
        expect(finished?.messageID).toBe(`msg_sleep_${trigger.id}`)
        expect(finished?.lastOutput).toBe("payload")

        const deliverable = yield* SessionSleep.deliverable(db)
        expect(deliverable.map((row) => row.id)).toContain(trigger.id)

        expect(yield* SessionSleep.claimDelivery(db, trigger.id)).toBe(1)
        expect(yield* SessionSleep.claimDelivery(db, trigger.id)).toBeUndefined()

        yield* SessionSleep.releaseDelivery(db, trigger.id)
        const retried = yield* SessionSleep.deliverable(db)
        expect(retried.map((row) => row.id)).toContain(trigger.id)

        yield* SessionSleep.confirmDelivery(db, trigger.id)
        const done = yield* SessionSleep.deliverable(db)
        expect(done.map((row) => row.id)).not.toContain(trigger.id)
      }),
  )

  itDb(
    "recordFailure accumulates across the trigger's whole life and recordNotMet never resets it",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_a")
        const trigger = yield* SessionSleep.arm(db, armInput("ses_a"))

        expect(yield* SessionSleep.recordFailure(db, trigger.id, "boom")).toBe(1)
        expect(yield* SessionSleep.recordFailure(db, trigger.id, "boom")).toBe(2)
        // A flaky condition must not reset its own evidence by interleaving
        // unmet results; only a met verdict ends the trigger.
        yield* SessionSleep.recordNotMet(db, trigger.id, "fine")
        const after = yield* SessionSleep.byID(db, trigger.id)
        expect(after?.consecutiveFailures).toBe(2)
        expect(after?.lastOutput).toBe("fine")
      }),
  )

  itDb(
    "deliverable gives up after the retry budget",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_a")
        const trigger = yield* SessionSleep.arm(db, armInput("ses_a"))
        yield* SessionSleep.finish(db, trigger.id, "timed_out", MessageID.make(`msg_sleep_${trigger.id}`))

        for (let i = 0; i < SessionSleep.MAX_DELIVER_ATTEMPTS + 1; i++) {
          const claimed = yield* SessionSleep.claimDelivery(db, trigger.id)
          if (claimed === undefined) break
          yield* SessionSleep.releaseDelivery(db, trigger.id)
        }

        const deliverable = yield* SessionSleep.deliverable(db)
        expect(deliverable.map((row) => row.id)).not.toContain(trigger.id)
        const row = yield* SessionSleep.byID(db, trigger.id)
        expect(row?.deliverAttempts).toBe(SessionSleep.MAX_DELIVER_ATTEMPTS + 1)
      }),
  )

  itDb(
    "pendingAll lists armed triggers across directories and skips terminal rows",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_dir_a")
        yield* insertSession(db, "ses_dir_b")
        yield* insertSession(db, "ses_dir_c")
        yield* SessionSleep.arm(db, armInput("ses_dir_a", { description: "watch alpha" }))
        yield* SessionSleep.arm(db, armInput("ses_dir_b", { description: "watch beta" }))
        // A fired row must not come back.
        const spent = yield* SessionSleep.arm(db, armInput("ses_dir_c", { description: "spent" }))
        yield* SessionSleep.finish(db, spent.id, "fired", MessageID.make(`msg_sleep_${spent.id}`))

        const pending = yield* SessionSleep.pendingAll(db)
        expect(pending.map((row) => row.description).toSorted()).toEqual(["watch alpha", "watch beta"])
        expect(pending.every((row) => typeof row.wakeAt === "number")).toBe(true)
      }),
  )

  itDb(
    "sweepOverdue finalizes only expired pending rows regardless of claim state",
    (db) =>
      Effect.gen(function* () {
        // One trigger per session: arming replaces the session's pending row.
        yield* insertSession(db, "ses_sweep_expired")
        yield* insertSession(db, "ses_sweep_hung")
        yield* insertSession(db, "ses_sweep_healthy")
        const expired = yield* SessionSleep.arm(
          db,
          armInput("ses_sweep_expired", { deadline: Date.now() - 1_000 }),
        )
        const hung = yield* SessionSleep.arm(db, armInput("ses_sweep_hung", { intervalMs: 3_600_000 }))
        expect(yield* SessionSleep.claimCheck(db, hung.id, Date.now())).toBe(true)
        const healthy = yield* SessionSleep.arm(db, armInput("ses_sweep_healthy"))

        // First sweep converts the already-expired row, but must leave the
        // hung row alone: it is not due and its deadline is still ahead.
        expect(yield* SessionSleep.sweepOverdue(db, Date.now())).toBe(1)
        expect((yield* SessionSleep.byID(db, expired.id))?.status).toBe("timed_out")
        expect((yield* SessionSleep.byID(db, hung.id))?.status).toBe("pending")
        expect((yield* SessionSleep.byID(db, healthy.id))?.status).toBe("pending")

        // Once the hung row's deadline passes, the sweep converts it to a
        // timeout wake even though it never became due again — this is the
        // production limbo backstop.
        yield* db
          .update(SessionSleepTable)
          .set({ deadline: Date.now() - 1_000 })
          .where(eq(SessionSleepTable.id, hung.id))
          .run()
          .pipe(Effect.orDie)
        expect(yield* SessionSleep.sweepOverdue(db, Date.now())).toBe(1)

        expect((yield* SessionSleep.byID(db, hung.id))?.status).toBe("timed_out")
        expect((yield* SessionSleep.byID(db, healthy.id))?.status).toBe("pending")
        // Swept rows land in the delivery queue with deterministic wake ids.
        const deliverable = yield* SessionSleep.deliverable(db)
        expect(deliverable.map((row) => row.id)).toContain(expired.id)
        expect(deliverable.map((row) => row.messageID)).toContain(`msg_sleep_${expired.id}`)
      }),
  )

  itDb(
    "history reads newest first across replaced triggers",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_history")
        const first = yield* SessionSleep.arm(db, armInput("ses_history", { description: "first" }))
        yield* SessionSleep.finish(db, first.id, "timed_out", SessionSleep.wakeMessageID(first))
        const second = yield* SessionSleep.arm(db, armInput("ses_history", { description: "second" }))
        yield* SessionSleep.finish(db, second.id, "timed_out", SessionSleep.wakeMessageID(second))
        const third = yield* SessionSleep.arm(db, armInput("ses_history", { description: "third" }))

        const history = yield* SessionSleep.history(db, SessionSchema.ID.make("ses_history"))
        expect(history.map((row) => row.id)).toEqual([third.id, second.id, first.id])
        expect(history.map((row) => row.status)).toEqual(["pending", "timed_out", "timed_out"])
      }),
  )

  itDb(
    "pendingAll carries the heartbeat fields for stall detection",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_heartbeat")
        const trigger = yield* SessionSleep.arm(db, armInput("ses_heartbeat", { intervalMs: 45_000 }))
        yield* SessionSleep.claimCheck(db, trigger.id, Date.now())

        const pending = yield* SessionSleep.pendingAll(db)
        const row = pending.find((candidate) => candidate.sessionID === SessionSchema.ID.make("ses_heartbeat"))
        expect(row?.intervalMs).toBe(45_000)
        expect(row && row.nextCheckAt > Date.now()).toBe(true)
      }),
  )

  itDb(
    "pendingAll carries loop, broken-check, and variant fields for the status overlay",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_pending_rich")
        const trigger = yield* SessionSleep.arm(
          db,
          armInput("ses_pending_rich", {
            loopForever: true,
            variant: JSON.stringify({ type: "url_status", url: "https://example.com", expect: 200 }),
          }),
        )
        yield* db
          .update(SessionSleepTable)
          .set({ consecutive_failures: 2 })
          .where(eq(SessionSleepTable.id, trigger.id))
          .run()
          .pipe(Effect.orDie)

        const pending = yield* SessionSleep.pendingAll(db)
        const row = pending.find((candidate) => candidate.sessionID === SessionSchema.ID.make("ses_pending_rich"))
        expect(row?.loopForever).toBe(true)
        expect(row?.brokenChecks).toBe(2)
        expect(row?.variant).toContain("url_status")
      }),
  )

  itDb(
    "refusal audit rows are skipped by get and watchProgress, and history returns them",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_refused")
        const first = yield* SessionSleep.arm(db, armInput("ses_refused", { loopForever: true }))
        yield* SessionSleep.finish(db, first.id, "timed_out", SessionSleep.wakeMessageID(first))
        const second = yield* SessionSleep.arm(db, armInput("ses_refused", { loopForever: true }))
        yield* SessionSleep.finish(db, second.id, "timed_out", SessionSleep.wakeMessageID(second))
        const pending = yield* SessionSleep.arm(db, armInput("ses_refused", { loopForever: true }))

        yield* SessionSleep.recordRefusal(db, {
          id: SessionSleep.ID.ascending(),
          sessionID: SessionSchema.ID.make("ses_refused"),
          description: "refused wait",
          intervalMs: 60_000,
          checkTimeoutMs: 30_000,
          deadline: Date.now() + 3_600_000,
          cwd: "/tmp/test",
          reason: "Predicate already true at arm time — not armed.",
        })

        // get skips refused rows, so the pending trigger still wins.
        const latest = yield* SessionSleep.get(db, SessionSchema.ID.make("ses_refused"))
        expect(latest?.id).toBe(pending.id)
        expect(latest?.status).toBe("pending")

        const history = yield* SessionSleep.history(db, SessionSchema.ID.make("ses_refused"))
        expect(history[0]?.status).toBe("refused")
        expect(history[0]?.lastOutput).toContain("Predicate already true at arm time")
        expect(history.map((row) => row.status)).toEqual(["refused", "pending", "timed_out", "timed_out"])

        const progress = yield* SessionSleep.watchProgress(db, pending)
        expect(progress.consecutiveTimeouts).toBe(2)
        expect(progress.watchStartedAt).toBe(first.timeCreated)
      }),
  )

  itDb(
    "deleting the session cascades its triggers away",
    (db) =>
      Effect.gen(function* () {
        yield* insertSession(db, "ses_a")
        yield* SessionSleep.arm(db, armInput("ses_a"))
        yield* db
          .delete(SessionTable)
          .where(eq(SessionTable.id, SessionSchema.ID.make("ses_a")))
          .run()
          .pipe(Effect.orDie)
        const rows = yield* db.select().from(SessionTable).all().pipe(Effect.orDie)
        expect(rows).toHaveLength(0)
      }),
  )
})

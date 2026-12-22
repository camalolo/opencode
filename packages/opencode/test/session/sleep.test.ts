import { Database } from "@opencode-ai/core/database/database"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionSleep } from "@opencode-ai/core/session/sleep"
import { SessionSleepTable, SessionTable } from "@opencode-ai/core/session/sql"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTable } from "@opencode-ai/core/project/sql"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import { eq } from "drizzle-orm"
import { utimes } from "node:fs/promises"
import path from "path"
import { Config } from "@/config/config"
import type * as Tool from "@/tool/tool"
import { InstanceBootstrap } from "@/project/bootstrap"
import type { InstanceContext } from "@/project/instance-context"
import { InstanceRef } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
import { TestInstance } from "../fixture/fixture"
import { TestConfig } from "../fixture/config"
import { MessageID, SessionID } from "@/session/schema"
import { SessionPrompt } from "@/session/prompt"
import { SessionSleepDelivery, wakeText } from "@/session/sleep-delivery"
import { SessionSleepScheduler } from "@/session/sleep-scheduler"
import { SessionStatus } from "@/session/status"
import { Truncate } from "@/tool/truncate"
import { Agent } from "@/agent/agent"
import { conditionClock, conditionSelfMatch, SleepCancelTool, SleepStatusTool, SleepUntilTool } from "@/tool/sleep"
import { pollWithTimeout, testEffect } from "../lib/effect"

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

const fakeWithParts = (sessionID: SessionID): SessionV1.WithParts => ({
  info: {
    id: MessageID.make(`msg_fake_${Math.random().toString(36).slice(2)}`),
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: "build",
    model: { providerID: ProviderV2.ID.make("test"), modelID: ModelV2.ID.make("test-model") },
  },
  parts: [],
})

// An unmet condition must produce output: a silent exit 1 classifies as a
// broken check and the arm-time probe refuses it.
const unmetWithOutput = process.platform === "win32" ? "echo still waiting & exit 1" : "echo 'still waiting'; exit 1"

// State-check fixtures, portable across cmd.exe and POSIX sh: the observe
// prints a state document; the predicate greps it for the `done` marker on
// stdin, exiting 1 with a progress line while the marker is absent. No quotes
// on the findstr pattern: through `cmd /s /c` a quoted pattern fails to match
// piped stdin.
const observeState = "echo state-abc"
const predicateDone =
  process.platform === "win32"
    ? `findstr done >NUL 2>&1 || (echo still waiting & exit 1)`
    : `grep -q done || { echo 'still waiting'; exit 1; }`
const metExample = "state-abc done"
const stateCheck = {
  check: { type: "custom" as const, observe: observeState, predicate: predicateDone, met_example: metExample },
}

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------

const schedulerIt = testEffect(LayerNode.compile(LayerNode.group([SessionSleepScheduler.node, Database.node])))

const arm = (sessionID: string, overrides: Partial<Parameters<SessionSleepScheduler.Interface["arm"]>[0]> = {}) => {
  const input: Parameters<SessionSleepScheduler.Interface["arm"]>[0] = {
    sessionID: SessionID.make(sessionID),
    condition: "exit 1",
    description: "forum reply appears",
    intervalMs: 60_000,
    timeoutMs: 3_600_000,
    checkTimeoutMs: 30_000,
    cwd: process.cwd(),
    ...overrides,
  }
  return Effect.gen(function* () {
    const scheduler = yield* SessionSleepScheduler.Service
    return yield* scheduler.arm(input)
  })
}

schedulerIt.effect(
  "probe reports exit codes from the condition check",
  () =>
    Effect.gen(function* () {
      const scheduler = yield* SessionSleepScheduler.Service
      const met = yield* scheduler.probe({ condition: "exit 0", cwd: process.cwd() })
      expect(met.exitCode).toBe(0)
      const unmet = yield* scheduler.probe({ condition: "exit 1", cwd: process.cwd() })
      expect(unmet.exitCode).toBe(1)
      const broken = yield* scheduler.probe({ condition: "exit 7", cwd: process.cwd() })
      expect(broken.exitCode).toBe(7)
    }),
  30_000,
)

test("classifyCheck sorts met, unmet, and broken check results", () => {
  const reasonOf = (verdict: SessionSleepScheduler.CheckVerdict) => (verdict.kind === "broken" ? verdict.reason : "")
  expect(SessionSleepScheduler.classifyCheck({ exitCode: 0, output: "", timedOut: false })).toMatchObject({
    kind: "met",
  })
  expect(SessionSleepScheduler.classifyCheck({ exitCode: 1, output: "3/9 done", timedOut: false })).toMatchObject({
    kind: "unmet",
  })
  expect(SessionSleepScheduler.classifyCheck({ exitCode: 7, output: "boom", timedOut: false })).toMatchObject({
    kind: "broken",
  })
  expect(reasonOf(SessionSleepScheduler.classifyCheck({ exitCode: 7, output: "boom", timedOut: false }))).toContain(
    "exit code 7",
  )
  expect(
    SessionSleepScheduler.classifyCheck({ exitCode: undefined, output: "check timed out", timedOut: true }),
  ).toMatchObject({ kind: "broken", reason: "the check timed out" })
  expect(
    SessionSleepScheduler.classifyCheck({ exitCode: undefined, output: "spawn failed", timedOut: false }),
  ).toMatchObject({
    kind: "broken",
    reason: "spawn failed",
  })
  // cmd.exe reports a missing command with exit code 1; the stderr line is the tell.
  expect(
    SessionSleepScheduler.classifyCheck({
      exitCode: 1,
      output: "'foo' is not recognized as an internal or external command,\r\noperable program or batch file.",
      timedOut: false,
    }),
  ).toMatchObject({ kind: "broken" })
  expect(
    reasonOf(
      SessionSleepScheduler.classifyCheck({
        exitCode: 1,
        output: "'foo' is not recognized as an internal or external command,\r\noperable program or batch file.",
        timedOut: false,
      }),
    ),
  ).toContain("command not found")
  // PowerShell phrases a missing command differently but also collapses it to exit code 1.
  expect(
    SessionSleepScheduler.classifyCheck({
      exitCode: 1,
      output: "The term 'foo' is not recognized as the name of a cmdlet, function, script file, or executable program.",
      timedOut: false,
    }),
  ).toMatchObject({ kind: "broken" })
  // POSIX shells exit 127 for a missing command.
  expect(SessionSleepScheduler.classifyCheck({ exitCode: 127, output: "", timedOut: false })).toMatchObject({
    kind: "broken",
  })
  expect(reasonOf(SessionSleepScheduler.classifyCheck({ exitCode: 127, output: "", timedOut: false }))).toContain(
    "command not found",
  )
  // An unmet check must prove it is alive: a silent exit 1 counts as broken.
  expect(SessionSleepScheduler.classifyCheck({ exitCode: 1, output: "", timedOut: false })).toMatchObject({
    kind: "broken",
  })
  expect(reasonOf(SessionSleepScheduler.classifyCheck({ exitCode: 1, output: "   \n\t", timedOut: false }))).toContain(
    "silent check",
  )
})

schedulerIt.effect(
  "arm persists the trigger and get returns the latest row",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_sched_arm")
      const scheduler = yield* SessionSleepScheduler.Service
      const first = yield* arm("ses_sched_arm")
      expect(first.status).toBe("pending")
      const second = yield* arm("ses_sched_arm", { description: "second" })
      const latest = yield* scheduler.get(SessionID.make("ses_sched_arm"))
      expect(latest?.id).toBe(second.id)
      expect(latest?.description).toBe("second")
      const refreshedFirst = yield* SessionSleep.byID(db, first.id)
      expect(refreshedFirst?.status).toBe("cancelled")
    }),
  30_000,
)

schedulerIt.effect(
  "get and history break time_created ties by ascending id",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = SessionSchema.ID.make("ses_sched_tie")
      yield* insertSession(db, "ses_sched_tie")
      const older = SessionSleep.ID.ascending()
      const newer = SessionSleep.ID.ascending()
      const row = (id: string, description: string) => ({
        id,
        session_id: sessionID,
        condition: "true",
        description,
        interval_ms: 1_000,
        check_timeout_ms: 1_000,
        deadline: 1,
        cwd: "/tmp/test",
        next_check_at: 1,
        status: "pending" as const,
        time_created: 1_000,
        time_updated: 1_000,
      })
      yield* db.insert(SessionSleepTable).values(row(older, "older")).run().pipe(Effect.orDie)
      yield* db.insert(SessionSleepTable).values(row(newer, "newer")).run().pipe(Effect.orDie)
      expect((yield* SessionSleep.get(db, sessionID))?.id).toBe(newer)
      expect((yield* SessionSleep.history(db, sessionID)).map((item) => item.id)).toEqual([newer, older])
    }),
  30_000,
)

schedulerIt.effect(
  "flush fires a met condition and arms nothing for unmet checks",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_sched_fire")
      const scheduler = yield* SessionSleepScheduler.Service
      const trigger = yield* arm("ses_sched_fire", { condition: "exit 0" })

      yield* scheduler.flush()

      const fired = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, trigger.id)
          return row?.status === "fired" ? row : undefined
        }),
        "trigger never fired",
      )
      expect(fired.lastOutput).toContain("")

      const unmet = yield* arm("ses_sched_fire", { condition: unmetWithOutput, description: "unmet" })
      yield* scheduler.flush()
      const stillPending = yield* SessionSleep.byID(db, unmet.id)
      expect(stillPending?.status).toBe("pending")
      expect(stillPending?.consecutiveFailures).toBe(0)
    }),
  30_000,
)

schedulerIt.effect(
  "repeated broken checks disarm the trigger as failed",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_sched_fail")
      const scheduler = yield* SessionSleepScheduler.Service
      // Tiny interval so every flush finds the row due again immediately.
      const trigger = yield* arm("ses_sched_fail", { condition: "exit 7", intervalMs: 1 })

      for (let i = 0; i < 5; i++) yield* scheduler.flush()

      const failed = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, trigger.id)
          return row?.status === "failed" ? row : undefined
        }),
        "trigger never disarmed as failed",
      )
      expect(failed.consecutiveFailures).toBeGreaterThanOrEqual(5)
    }),
  30_000,
)

schedulerIt.effect(
  "broken checks accumulate across unmet checks until the breaker trips",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_sched_breaker")
      const scheduler = yield* SessionSleepScheduler.Service
      const trigger = yield* arm("ses_sched_breaker", { condition: "exit 7", intervalMs: 1 })

      // Two broken checks, then a healthy unmet one: the unmet result must not
      // reset the broken count, or a flaky condition could evade the breaker
      // forever by alternating.
      yield* scheduler.flush()
      yield* scheduler.flush()
      yield* SessionSleep.recordNotMet(db, trigger.id, "3/9 done")
      const current = yield* SessionSleep.byID(db, trigger.id)
      expect(current?.consecutiveFailures).toBe(2)

      for (let i = 0; i < 3; i++) yield* scheduler.flush()

      const failed = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, trigger.id)
          return row?.status === "failed" ? row : undefined
        }),
        "trigger never disarmed as failed",
      )
      expect(failed.consecutiveFailures).toBeGreaterThanOrEqual(5)
    }),
  30_000,
)

schedulerIt.effect(
  "expired deadline wakes as timed out without running the check",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_sched_timeout")
      const scheduler = yield* SessionSleepScheduler.Service
      const trigger = yield* arm("ses_sched_timeout", { timeoutMs: 0 })

      yield* scheduler.flush()

      const timedOut = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, trigger.id)
          return row?.status === "timed_out" ? row : undefined
        }),
        "trigger never timed out",
      )
      expect(timedOut.timeFinished).toBeDefined()
    }),
  30_000,
)

schedulerIt.effect(
  "deadline sweep catches a claimed-but-never-checked trigger (loop-death limbo)",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_sched_sweep")
      const scheduler = yield* SessionSleepScheduler.Service
      const trigger = yield* arm("ses_sched_sweep", { timeoutMs: 0, intervalMs: 3_600_000 })
      // Simulate a claim whose check never completes (wedged loop): the row's
      // next check moves past the deadline, so it is never due again — the
      // production limbo. The sweep must still convert it to a timeout wake.
      expect(yield* SessionSleep.claimCheck(db, trigger.id, Date.now())).toBe(true)
      const claimed = yield* SessionSleep.byID(db, trigger.id)
      expect(claimed && claimed.nextCheckAt > Date.now()).toBe(true)

      yield* scheduler.flush()

      const timedOut = yield* SessionSleep.byID(db, trigger.id)
      expect(timedOut?.status).toBe("timed_out")
    }),
  30_000,
)

// ---------------------------------------------------------------------------
// loop_forever settleIdle
// ---------------------------------------------------------------------------

const settleStatus = () => {
  const recorded: Array<{ sessionID: SessionID; status: SessionStatus.Info }> = []
  return {
    recorded,
    set: (sessionID: SessionID, status: SessionStatus.Info) =>
      Effect.sync(() => {
        recorded.push({ sessionID, status })
      }),
  }
}

// Arms a trigger and drives it to a terminal status, optionally marking its
// wake delivered — the state a session is in when settleIdle runs after a
// wake turn ends.
const finishLoopTrigger = (
  db: Database.Interface["db"],
  sessionID: string,
  overrides: Partial<Parameters<SessionSleepScheduler.Interface["arm"]>[0]> = {},
  status: Exclude<SessionSleep.Status, "pending" | "cancelled" | "refused"> = "fired",
  delivered = true,
) =>
  Effect.gen(function* () {
    const scheduler = yield* SessionSleepScheduler.Service
    const trigger = yield* scheduler.arm({
      sessionID: SessionID.make(sessionID),
      condition: "exit 1",
      description: "forum reply loop",
      intervalMs: 60_000,
      timeoutMs: 3_600_000,
      checkTimeoutMs: 30_000,
      cwd: process.cwd(),
      loopForever: true,
      ...overrides,
    })
    yield* SessionSleep.finish(db, trigger.id, status, SessionSleep.wakeMessageID(trigger))
    if (delivered) yield* SessionSleep.confirmDelivery(db, trigger.id)
    return trigger
  })

const loopCheck = { condition: undefined, observe: observeState, predicate: predicateDone, metExample: metExample }

schedulerIt.effect(
  "settleIdle re-arms a delivered loop_forever trigger and reseeds sleeping",
  () =>
    Effect.gen(function* () {
      const sessionID = SessionID.make("ses_loop_rearm")
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_loop_rearm")
      const scheduler = yield* SessionSleepScheduler.Service
      const status = settleStatus()
      const original = yield* finishLoopTrigger(db, "ses_loop_rearm", {
        ...loopCheck,
        intervalMs: 120_000,
      })

      yield* SessionSleepScheduler.settleIdle(scheduler, status, sessionID, { maxConsecutiveFailures: 3 })

      const rearmed = yield* scheduler.get(sessionID)
      expect(rearmed?.id).not.toBe(original.id)
      expect(rearmed?.status).toBe("pending")
      expect(rearmed?.loopForever).toBe(true)
      expect(rearmed?.description).toBe("forum reply loop")
      expect(rearmed?.observe).toBe(observeState)
      expect(rearmed?.predicate).toBe(predicateDone)
      expect(rearmed?.metExample).toBe(metExample)
      expect(rearmed?.intervalMs).toBe(120_000)
      // The first re-check waits one full interval, so a still-met condition
      // cannot refire seconds after the turn ended.
      expect(rearmed!.nextCheckAt).toBeGreaterThan(Date.now())
      expect(status.recorded.at(-1)?.status.type).toBe("sleeping")
    }),
  30_000,
)

schedulerIt.effect(
  "settleIdle only re-arms loop_forever wakes that fired or timed out and were delivered",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const scheduler = yield* SessionSleepScheduler.Service
      const status = settleStatus()

      // Without loop_forever a handled wake stays finished.
      yield* insertSession(db, "ses_loop_plain")
      yield* finishLoopTrigger(db, "ses_loop_plain", { loopForever: false })
      yield* SessionSleepScheduler.settleIdle(scheduler, status, SessionID.make("ses_loop_plain"), {
        maxConsecutiveFailures: 3,
      })
      expect((yield* scheduler.get(SessionID.make("ses_loop_plain")))?.status).toBe("fired")

      // An undelivered wake was never handled: no turn ended, no re-arm.
      yield* insertSession(db, "ses_loop_undelivered")
      yield* finishLoopTrigger(db, "ses_loop_undelivered", {}, "fired", false)
      yield* SessionSleepScheduler.settleIdle(scheduler, status, SessionID.make("ses_loop_undelivered"), {
        maxConsecutiveFailures: 3,
      })
      expect((yield* scheduler.get(SessionID.make("ses_loop_undelivered")))?.status).toBe("fired")

      // A failed (broken-check) trigger needs its check fixed first.
      yield* insertSession(db, "ses_loop_failed")
      yield* finishLoopTrigger(db, "ses_loop_failed", {}, "failed")
      yield* SessionSleepScheduler.settleIdle(scheduler, status, SessionID.make("ses_loop_failed"), {
        maxConsecutiveFailures: 3,
      })
      expect((yield* scheduler.get(SessionID.make("ses_loop_failed")))?.status).toBe("failed")

      // A cancelled row ends the loop: it was explicitly stopped.
      yield* insertSession(db, "ses_loop_cancelled")
      yield* arm("ses_loop_cancelled", { loopForever: true })
      yield* scheduler.cancel(SessionID.make("ses_loop_cancelled"))
      yield* SessionSleepScheduler.settleIdle(scheduler, status, SessionID.make("ses_loop_cancelled"), {
        maxConsecutiveFailures: 3,
      })
      expect(status.recorded.at(-1)?.status.type).toBe("idle")

      for (const session of ["ses_loop_plain", "ses_loop_undelivered", "ses_loop_failed", "ses_loop_cancelled"]) {
        expect(status.recorded.filter((entry) => entry.sessionID === SessionID.make(session)).at(-1)?.status.type).toBe(
          "idle",
        )
      }
    }),
  30_000,
)

schedulerIt.effect(
  "stopLoop breaks the chain so settleIdle goes idle",
  () =>
    Effect.gen(function* () {
      const sessionID = SessionID.make("ses_loop_stop")
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_loop_stop")
      const scheduler = yield* SessionSleepScheduler.Service
      const status = settleStatus()
      yield* finishLoopTrigger(db, "ses_loop_stop")

      expect(yield* scheduler.stopLoop(sessionID)).toBe(true)
      expect((yield* scheduler.get(sessionID))?.loopForever).toBe(false)
      expect(yield* scheduler.stopLoop(sessionID)).toBe(false)

      yield* SessionSleepScheduler.settleIdle(scheduler, status, sessionID, { maxConsecutiveFailures: 3 })
      expect((yield* scheduler.get(sessionID))?.status).toBe("fired")
      expect(status.recorded.at(-1)?.status.type).toBe("idle")
    }),
  30_000,
)

schedulerIt.effect(
  "timeouts keep the loop alive, a broken check stops it",
  () =>
    Effect.gen(function* () {
      const sessionID = SessionID.make("ses_loop_budget")
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_loop_budget")
      const scheduler = yield* SessionSleepScheduler.Service
      const status = settleStatus()
      yield* finishLoopTrigger(db, "ses_loop_budget", loopCheck, "timed_out")

      // An eternal watch times out every cycle — that is its heartbeat, not a
      // failure: consecutive timeouts of the same check keep re-arming while
      // below the cap (a high limit proves the chain survives many cycles).
      for (let i = 0; i < 3; i++) {
        yield* SessionSleepScheduler.settleIdle(scheduler, status, sessionID, { maxConsecutiveFailures: 10 })
        const rearmed = yield* scheduler.get(sessionID)
        expect(rearmed?.status).toBe("pending")
        expect(rearmed?.loopForever).toBe(true)
        expect(status.recorded.at(-1)?.status.type).toBe("sleeping")
        yield* SessionSleep.finish(db, rearmed!.id, "timed_out", SessionSleep.wakeMessageID(rearmed!))
        yield* SessionSleep.confirmDelivery(db, rearmed!.id)
      }

      // A broken check is a defect in the watcher itself: the breaker walks up
      // over consecutive failed cycles and stops the loop.
      for (let i = 0; i < 3; i++) {
        const current = yield* scheduler.get(sessionID)
        yield* SessionSleep.finish(db, current!.id, "failed", SessionSleep.wakeMessageID(current!))
        yield* SessionSleep.confirmDelivery(db, current!.id)
        yield* SessionSleepScheduler.settleIdle(scheduler, status, sessionID, { maxConsecutiveFailures: 10 })
      }
      expect((yield* scheduler.get(sessionID))?.status).toBe("failed")
      expect(status.recorded.at(-1)?.status.type).toBe("idle")
    }),
  30_000,
)

schedulerIt.effect(
  "consecutive timeouts reach the cap and stop the loop",
  () =>
    Effect.gen(function* () {
      const sessionID = SessionID.make("ses_loop_timeout_cap")
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_loop_timeout_cap")
      const scheduler = yield* SessionSleepScheduler.Service
      const status = settleStatus()
      yield* finishLoopTrigger(db, "ses_loop_timeout_cap", loopCheck, "timed_out")

      // First timeout (count 1) → re-arms.
      yield* SessionSleepScheduler.settleIdle(scheduler, status, sessionID, { maxConsecutiveFailures: 3 })
      const first = yield* scheduler.get(sessionID)
      expect(first?.status).toBe("pending")
      expect(first?.loopForever).toBe(true)
      yield* SessionSleep.finish(db, first!.id, "timed_out", SessionSleep.wakeMessageID(first!))
      yield* SessionSleep.confirmDelivery(db, first!.id)

      // Second consecutive timeout (count 2) → still re-arms.
      yield* SessionSleepScheduler.settleIdle(scheduler, status, sessionID, { maxConsecutiveFailures: 3 })
      const second = yield* scheduler.get(sessionID)
      expect(second?.status).toBe("pending")
      yield* SessionSleep.finish(db, second!.id, "timed_out", SessionSleep.wakeMessageID(second!))
      yield* SessionSleep.confirmDelivery(db, second!.id)

      // Third consecutive timeout (count 3) → cap reached: the loop stops,
      // loop_forever is cleared, and the session settles idle.
      yield* SessionSleepScheduler.settleIdle(scheduler, status, sessionID, { maxConsecutiveFailures: 3 })
      const stopped = yield* scheduler.get(sessionID)
      expect(stopped?.status).toBe("timed_out")
      expect(stopped?.loopForever).toBe(false)
      expect(status.recorded.at(-1)?.status.type).toBe("idle")
      const progress = yield* SessionSleep.watchProgress(db, stopped!)
      expect(progress.consecutiveTimeouts).toBe(3)
    }),
  30_000,
)

// ---------------------------------------------------------------------------
// Loop liveness
// ---------------------------------------------------------------------------

/**
 * A poisoned Database whose next `update` access throws, simulating a
 * transient sqlite failure inside a scheduler tick. `Database.node` carries no
 * dependencies, so the real implementation is built inline underneath.
 */
const trip = { current: false }
const flakyDatabase = Layer.effect(
  Database.Service,
  Effect.gen(function* () {
    const real = yield* Database.Service
    const db = new Proxy(real.db, {
      get(target, prop, receiver) {
        if (trip.current && prop === "update") {
          trip.current = false
          throw new Error("simulated sqlite busy")
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    return { db }
  }),
  // Provided as a layer dependency (not built inside the effect) so the real
  // database stays open for the flaky layer's whole lifetime.
).pipe(Layer.provide(Database.node.implementation as Layer.Layer<Database.Service, never>))

const loopIt = testEffect(
  LayerNode.compile(LayerNode.group([SessionSleepScheduler.node, Database.node]), [
    [Database.node, flakyDatabase],
  ] as const),
)

// Runs against the real forked tick loop (live clock): the first tick dies on
// the poisoned db, and the loop must survive it and drain the row anyway.
loopIt.live(
  "a failed tick does not kill the scheduler loop",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_sched_loop")
      const scheduler = yield* SessionSleepScheduler.Service
      const trigger = yield* arm("ses_sched_loop", { condition: "exit 0", intervalMs: 1 })
      trip.current = true

      const fired = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, trigger.id)
          return row?.status === "fired" ? row : undefined
        }),
        "trigger never fired after a broken tick",
        "30 seconds",
      )
      expect(fired.status).toBe("fired")
    }),
  60_000,
)

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

const makeDelivery = () => {
  const prompts: SessionPrompt.PromptInput[] = []
  const statuses: Array<{ sessionID: SessionID; status: SessionStatus.Info }> = []
  const fail = { current: false }
  const defect = { current: false }

  const prompt = Layer.mock(SessionPrompt.Service, {
    prompt: (input: SessionPrompt.PromptInput) =>
      defect.current
        ? Effect.die(new Error("simulated prompt defect"))
        : fail.current
          ? Effect.fail(new Error("simulated prompt failure") as never)
          : Effect.sync(() => {
              prompts.push(input)
              return fakeWithParts(input.sessionID)
            }),
  })
  // Mirror real InstanceStore.provide, which installs InstanceRef: Config.get
  // requires it, and the global delivery loop runs outside any instance.
  const instances = Layer.mock(InstanceStore.Service, {
    provide: <A, E, R>(input: InstanceStore.LoadInput, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(InstanceRef, { directory: input.directory } as InstanceContext)),
  })
  const status = Layer.mock(SessionStatus.Service, {
    set: (sessionID: SessionID, info: SessionStatus.Info) =>
      Effect.sync(() => {
        statuses.push({ sessionID, status: info })
      }),
  })
  const config = TestConfig.layer({
    get: () =>
      Effect.gen(function* () {
        if (!(yield* InstanceRef)) return yield* Effect.die(new Error("InstanceRef not provided"))
        return {}
      }),
  })

  const layer = LayerNode.compile(LayerNode.group([SessionSleepDelivery.node, Database.node, Config.node]), [
    [Config.node, config],
    [InstanceStore.node, instances],
    [SessionPrompt.node, prompt],
    [SessionStatus.node, status],
  ] as const)
  const it = testEffect(layer)
  return { it, prompts, statuses, fail, defect }
}

const delivery = makeDelivery()

const finishPending = (sessionID: string, condition: string, output?: string) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const trigger = yield* SessionSleep.arm(db, {
      id: SessionSleep.ID.ascending(),
      sessionID: SessionID.make(sessionID),
      condition,
      description: "forum reply appears",
      intervalMs: 60_000,
      checkTimeoutMs: 30_000,
      deadline: Date.now() + 3_600_000,
      cwd: "/tmp/test",
      nextCheckAt: Date.now(),
    })
    yield* SessionSleep.finish(db, trigger.id, "fired", MessageID.make(`msg_sleep_${trigger.id}`), output)
    return trigger
  })

delivery.it.effect(
  "delivers a fired wake as a prompt and confirms the row",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = SessionID.make("ses_deliver_ok")
      yield* insertSession(db, "ses_deliver_ok")
      const trigger = yield* finishPending("ses_deliver_ok", "exit 0", "new reply from alice")

      const deliverySvc = yield* SessionSleepDelivery.Service
      yield* deliverySvc.flush()

      const forSession = delivery.prompts.filter((input) => input.sessionID === sessionID)
      expect(forSession).toHaveLength(1)
      expect(forSession[0]?.parts[0]).toMatchObject({ type: "text" })
      const text = (forSession[0]?.parts[0] as { text: string }).text
      expect(text).toContain("Sleep trigger fired: forum reply appears")
      expect(text).toContain("new reply from alice")

      yield* pollWithTimeout(
        Effect.gen(function* () {
          const rows = yield* SessionSleep.deliverable(db)
          return rows.some((candidate) => candidate.id === trigger.id) ? undefined : (true as const)
        }),
        "wake row never confirmed",
      )

      // A second flush does not re-deliver the confirmed row.
      const count = forSession.length
      yield* deliverySvc.flush()
      expect(delivery.prompts.filter((input) => input.sessionID === sessionID)).toHaveLength(count)
    }),
  30_000,
)

delivery.it.effect(
  "failed delivery releases the claim, resets status, and retries",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = SessionID.make("ses_deliver_retry")
      yield* insertSession(db, "ses_deliver_retry")
      const trigger = yield* finishPending("ses_deliver_retry", "exit 0", "payload")

      delivery.fail.current = true
      const deliverySvc = yield* SessionSleepDelivery.Service
      yield* deliverySvc.flush()
      expect(delivery.prompts.filter((input) => input.sessionID === sessionID)).toHaveLength(0)
      expect(delivery.statuses.some((entry) => entry.sessionID === sessionID && entry.status.type === "idle")).toBe(
        true,
      )
      const stillDue = yield* SessionSleep.deliverable(db)
      expect(stillDue.map((row) => row.id)).toContain(trigger.id)

      delivery.fail.current = false
      yield* deliverySvc.flush()
      expect(delivery.prompts.filter((input) => input.sessionID === sessionID)).toHaveLength(1)
    }),
  30_000,
)

delivery.it.effect(
  "a defect during delivery releases the claim so the wake can retry",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = SessionID.make("ses_deliver_defect")
      yield* insertSession(db, "ses_deliver_defect")
      const trigger = yield* finishPending("ses_deliver_defect", "exit 0", "payload")

      delivery.defect.current = true
      const deliverySvc = yield* SessionSleepDelivery.Service
      yield* deliverySvc.flush()
      delivery.defect.current = false
      expect(delivery.prompts.filter((input) => input.sessionID === sessionID)).toHaveLength(0)
      const stillDue = yield* SessionSleep.deliverable(db)
      expect(stillDue.map((row) => row.id)).toContain(trigger.id)

      yield* deliverySvc.flush()
      expect(delivery.prompts.filter((input) => input.sessionID === sessionID)).toHaveLength(1)
    }),
  30_000,
)

delivery.it.effect(
  "delivery gives up after exhausting the attempt budget",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = SessionID.make("ses_deliver_budget")
      yield* insertSession(db, "ses_deliver_budget")
      const trigger = yield* finishPending("ses_deliver_budget", "exit 0", "payload")

      delivery.fail.current = true
      const deliverySvc = yield* SessionSleepDelivery.Service
      for (let i = 0; i < SessionSleep.MAX_DELIVER_ATTEMPTS; i++) yield* deliverySvc.flush()

      // Budget exhausted: the row is abandoned (confirmed) and no more prompts run.
      const before = yield* SessionSleep.deliverable(db)
      expect(before.map((row) => row.id)).not.toContain(trigger.id)
      yield* deliverySvc.flush()
      expect(delivery.prompts.filter((input) => input.sessionID === sessionID)).toHaveLength(0)
    }),
  30_000,
)

// ---------------------------------------------------------------------------
// Wake text
// ---------------------------------------------------------------------------

const row = (status: SessionSleep.Status, output = "", extra: Partial<SessionSleep.Trigger> = {}) =>
  ({
    id: SessionSleep.ID.make("slp_test"),
    sessionID: SessionSchema.ID.make("ses_x"),
    condition: "exit 0",
    description: "forum reply appears",
    intervalMs: 60_000,
    checkTimeoutMs: 30_000,
    deadline: Date.now(),
    cwd: "/tmp",
    nextCheckAt: Date.now(),
    consecutiveFailures: 0,
    status,
    deliverAttempts: 0,
    timeCreated: Date.now(),
    ...(output ? { lastOutput: output } : {}),
    ...extra,
  }) as SessionSleep.Trigger

test("wake text covers fired, timed out, and failed outcomes", () => {
  const fired = wakeText(row("fired", "hello world"), "hello world")
  expect(fired).toContain("Sleep trigger fired: forum reply appears")
  expect(fired).toContain("hello world")
  expect(fired).toContain("The marker is a routing signal, not proof — re-read the underlying evidence.")

  const timedOut = wakeText(row("timed_out"), "")
  expect(timedOut).toContain("timed out")
  expect(timedOut).toContain("consecutive timeouts: 1")

  const failed = wakeText(row("failed"), "boom")
  expect(failed).toContain("disarmed itself")
  expect(failed).toContain("boom")
})

test("wake text renders the typed check from the armed variant", () => {
  const variant = JSON.stringify({ type: "output_marker", command: "make build", marker: "deploy done" })
  const fired = wakeText(row("fired", "deploy done\n", { variant }), "deploy done\n")
  expect(fired).toContain('Check: output of make build contains "deploy done"')
  expect(fired).toContain("Sleep trigger fired: forum reply appears")

  const timedOut = wakeText(row("timed_out", "", { variant }), "")
  expect(timedOut).toContain('Check: output of make build contains "deploy done"')
})

test("wake text renders a corrupt variant as the raw shell triple", () => {
  const corrupted = wakeText(
    row("fired", "x\n", { variant: "not json {", observe: "tail -n 50 x.log", predicate: "grep -q done" }),
    "x\n",
  )
  expect(corrupted).toContain("Check: tail -n 50 x.log | grep -q done")
})

test("wake text speaks state-check vocabulary for state triggers", () => {
  const state = { observe: "tail -n 50 x.log", predicate: "grep -q done", metExample: "done" }
  const fired = wakeText(row("fired", "[state]\njob done", state), "[state]\njob done")
  expect(fired).toContain("predicate judged the observed state met")
  expect(fired).not.toContain("condition check you armed")

  const timedOut = wakeText(row("timed_out", "", state), "")
  expect(timedOut).toContain("predicate never judged the state document met")

  const failed = wakeText(row("failed", "boom", state), "boom")
  expect(failed).toContain("fix the observe or predicate")
})

test("wake text announces the loop_forever auto re-arm and how to stop it", () => {
  const fired = wakeText(row("fired", "hello", { loopForever: true }), "hello")
  expect(fired).toContain("re-arms itself automatically when your turn ends")
  expect(fired).toContain("sleep_cancel")
  expect(fired).not.toContain("re-arm without loop_forever")

  const timedOut = wakeText(row("timed_out", "", { loopForever: true }), "")
  expect(timedOut).toContain("the loop continues")
  expect(timedOut).toContain("sleep_cancel")
  expect(timedOut).not.toContain("Re-arm it, adjust the condition")

  const failed = wakeText(row("failed", "boom", { loopForever: true }), "boom")
  expect(failed).toContain("never re-arms a failed")

  // Plain wakes keep the manual guidance.
  expect(wakeText(row("fired", "hello"), "hello")).not.toContain("loop_forever")
  const plainTimeout = wakeText(row("timed_out", ""), "")
  expect(plainTimeout).toContain("Re-arm it, adjust the condition")
  expect(plainTimeout).not.toContain("loop_forever")
})

test("wake text announces the consecutive-timeout stop once the cap is reached", () => {
  const capped = wakeText(row("timed_out", "", { loopForever: true }), "", {
    consecutiveTimeouts: 3,
    timeoutLimit: 3,
  })
  expect(capped).toContain("consecutive timeouts: 3")
  expect(capped).toContain("The loop stopped after 3 consecutive timeouts — condition may be unreachable")
  expect(capped).not.toContain("the loop continues")
})

// ---------------------------------------------------------------------------
// Arm-time condition validation
// ---------------------------------------------------------------------------

test("conditionSelfMatch refuses pgrep -f patterns that match their own wrapper shell", () => {
  // The production bug: pgrep -f matches the sh -c / ssh wrapper carrying the
  // whole condition text, so the check always reports the unmet state.
  expect(
    conditionSelfMatch(
      `ssh devshop 'if ! sudo pgrep -f "dpkg-buildpackage" >/dev/null; then echo BUILD_DONE; exit 0; fi; echo RUNNING; exit 1'`,
    ),
  ).toContain("own wrapper shell")
  expect(conditionSelfMatch(`pgrep -f dpkg-buildpackage >/dev/null && exit 1; echo running; exit 1`)).toContain(
    "own wrapper shell",
  )
  expect(conditionSelfMatch(`pkill -f 'my-worker' --signal 0; exit 1`)).toContain("own wrapper shell")

  // Non-full-match pgrep only sees process names; the wrapper's comm is sh/bash.
  expect(conditionSelfMatch(`pgrep dpkg-buildpackage >/dev/null || exit 1`)).toBeUndefined()
  expect(conditionSelfMatch(`pgrep -x dpkg-buildpackage >/dev/null || exit 1`)).toBeUndefined()
  // Bracket trick: the regex no longer matches the condition text itself.
  expect(
    conditionSelfMatch(`pgrep -f "[d]pkg-buildpackage" >/dev/null || { echo running; exit 1; }; echo done`),
  ).toBeUndefined()
  // No pgrep at all.
  expect(conditionSelfMatch(`test -f /tmp/done || { echo waiting; exit 1; }`)).toBeUndefined()
})

test("observeProblem only breaks on a missing state document", () => {
  // The observe's exit code is meaningless — `grep -q pattern file` legitimately
  // exits 1 while printing the state is what matters.
  expect(SessionSleepScheduler.observeProblem({ exitCode: 1, output: "state-abc", timedOut: false })).toBeUndefined()
  expect(
    SessionSleepScheduler.observeProblem({ exitCode: 7, output: "odd but present", timedOut: false }),
  ).toBeUndefined()
  expect(SessionSleepScheduler.observeProblem({ exitCode: 127, output: "", timedOut: false })).toContain(
    "command not found",
  )
  expect(
    SessionSleepScheduler.observeProblem({ exitCode: undefined, output: "check timed out", timedOut: true }),
  ).toContain("timed out")
  expect(SessionSleepScheduler.observeProblem({ exitCode: undefined, output: "spawn failed", timedOut: false })).toBe(
    "spawn failed",
  )
})

test("conditionClock flags time literals in predicates", () => {
  expect(conditionClock(`awk '$1 > "15:29" || { echo waiting; exit 1; }'`)).toContain("clock time")
  expect(conditionClock(`grep -q '2026-10-28 done' || { echo waiting; exit 1; }`)).toContain("calendar date")
  expect(conditionClock(`test "$(date +%s)" -gt 1790000000`)).toContain("$(date")
  // A date *regex* matches a timestamp field of the state — a value, not a
  // window — so it is deliberately not flagged.
  expect(conditionClock(`grep -qE '^\\d{4}-\\d{2}-\\d{2}' || { echo waiting; exit 1; }`)).toBeUndefined()
  expect(conditionClock(predicateDone)).toBeUndefined()
})

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const noopBootstrap = Layer.succeed(InstanceBootstrap.Service, InstanceBootstrap.Service.of({ run: Effect.void }))

// The tool wrapper ends with Effect.orDie, so the model-facing error lives in
// the exit cause as a defect.
const toolDieMessage = (exit: Exit.Exit<unknown>) => {
  expect(Exit.isFailure(exit)).toBe(true)
  if (!Exit.isFailure(exit)) return ""
  const die = exit.cause.reasons.find(Cause.isDieReason)
  return (die?.defect as Error)?.message ?? String(die?.defect)
}

const toolIt = testEffect(
  LayerNode.compile(
    LayerNode.group([
      Config.node,
      SessionStatus.node,
      SessionSleepScheduler.node,
      InstanceStore.node,
      Database.node,
      Truncate.node,
      Agent.node,
    ]),
    [[InstanceStore.bootstrapNode, noopBootstrap]],
  ),
)

toolIt.instance(
  "sleep_until probes, arms, replaces; sleep_cancel disarms",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool")
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_tool")
      const scheduler = yield* SessionSleepScheduler.Service
      const asks: unknown[] = []
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: (req) => Effect.sync(() => asks.push(req)),
      }

      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      // Condition already met: no sleep armed, permission still asked.
      const met = yield* untilDef.execute(
        {
          check: { type: "custom", observe: "echo state-a", predicate: "exit 0", met_example: "" },
          description: "instant",
        },
        ctx,
      )
      expect(met.output).toContain("Predicate already true at arm time — not armed")
      expect(met.output).toContain("Check: custom check: echo state-a")
      expect(met.output).toContain("Check command: echo state-a | exit 0")
      expect(asks).toHaveLength(1)
      expect(yield* scheduler.get(sessionID)).toBeUndefined()
      // The refusal is persisted as an audit-only row: get skips it, history shows it.
      const refusedRows = yield* SessionSleep.history(db, sessionID)
      expect(refusedRows[0]?.status).toBe("refused")
      expect(refusedRows[0]?.lastOutput).toContain("Predicate already true at arm time")
      expect((yield* SessionSleep.get(db, sessionID))).toBeUndefined()

      // Live state unmet plus a met_example the predicate accepts: arms a
      // pending trigger.
      const armed = yield* untilDef.execute({ ...stateCheck, description: "forum reply" }, ctx)
      expect(armed.output).toContain("Sleep armed")
      expect(armed.output).toContain("proven at arm time")
      const first = yield* scheduler.get(sessionID)
      expect(first?.status).toBe("pending")
      expect(first?.description).toBe("forum reply")
      expect(first?.observe).toBe(observeState)
      expect(first?.predicate).toBe(predicateDone)
      expect(first?.metExample).toBe(metExample)

      // Re-arming replaces the previous trigger.
      yield* untilDef.execute({ ...stateCheck, description: "second wait" }, ctx)
      const second = yield* scheduler.get(sessionID)
      expect(second?.id).not.toBe(first?.id)
      expect(second?.description).toBe("second wait")
      const refreshedFirst = yield* SessionSleep.byID(db, first!.id)
      expect(refreshedFirst?.status).toBe("cancelled")

      // sleep_status peeks at the armed trigger, including recorded check output.
      const statusTool = yield* SleepStatusTool
      const statusDef = yield* statusTool.init()
      yield* SessionSleep.recordNotMet(db, second!.id, "21/27 images")
      const peek = yield* statusDef.execute({}, ctx)
      expect(peek.output).toContain("pending")
      expect(peek.output).toContain("second wait")
      expect(peek.output).toContain("21/27 images")
      expect(peek.output).toContain("Check: custom check:")
      expect(peek.output).toContain("Consecutive timeouts: 0")
      expect(peek.output).toContain("Total watch time:")
      const peekEmpty = yield* statusDef.execute({}, { ...ctx, sessionID: SessionID.make("ses_tool_none") })
      expect(peekEmpty.output).toContain("No sleep trigger")

      // Cancel disarms.
      const cancel = yield* SleepCancelTool
      const cancelDef = yield* cancel.init()
      const cancelled = yield* cancelDef.execute({}, ctx)
      expect(cancelled.output).toContain("cancelled")
      expect((yield* scheduler.get(sessionID))?.status).toBe("cancelled")

      // Cancelling again reports nothing to cancel.
      const noop = yield* cancelDef.execute({}, ctx)
      expect(noop.output).toContain("No armed sleep trigger")
    }),
  30_000,
)

toolIt.instance(
  "sleep_until loop_forever arms a self-rearming watcher that sleep_cancel stops",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_loop")
      const db = (yield* Database.Service).db
      yield* insertSession(db, "ses_tool_loop")
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool_loop"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const armed = yield* untilDef.execute({ ...stateCheck, description: "loop watch", loop_forever: true }, ctx)
      expect(armed.output).toContain("loop_forever is on")
      expect(armed.metadata).toMatchObject({ loop_forever: true })
      const trigger = yield* scheduler.get(sessionID)
      expect(trigger?.loopForever).toBe(true)

      const statusTool = yield* SleepStatusTool
      const statusDef = yield* statusTool.init()
      const peek = yield* statusDef.execute({}, ctx)
      expect(peek.output).toContain("loop_forever is on")

      // The wake fires and is delivered: no pending trigger remains, so the
      // cancel must break the loop_forever chain instead of reporting nothing
      // to cancel.
      yield* SessionSleep.finish(db, trigger!.id, "fired", SessionSleep.wakeMessageID(trigger!))
      yield* SessionSleep.confirmDelivery(db, trigger!.id)
      const cancel = yield* SleepCancelTool
      const cancelDef = yield* cancel.init()
      const stopped = yield* cancelDef.execute({}, ctx)
      expect(stopped.output).toContain("loop_forever")
      expect((yield* scheduler.get(sessionID))?.loopForever).toBe(false)

      // The broken chain settles idle instead of re-arming.
      const status = settleStatus()
      yield* SessionSleepScheduler.settleIdle(scheduler, status, sessionID, { maxConsecutiveFailures: 3 })
      expect(status.recorded.at(-1)?.status.type).toBe("idle")
    }),
  30_000,
)

toolIt.instance(
  "sleep_until refuses to arm when the observe is broken",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_obs_broken")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool_obs_broken"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      // A missing command cannot print the state document: on Windows cmd.exe
      // reports it with exit code 1, so the detection cannot rely on the code
      // alone.
      const refused = yield* untilDef
        .execute(
          {
            check: {
              type: "custom",
              observe: "opencode-sleep-missing-cmd",
              predicate: predicateDone,
              met_example: metExample,
            },
            description: "broken",
          },
          ctx,
        )
        .pipe(Effect.exit)
      expect(toolDieMessage(refused)).toContain("refused to arm")
      expect(toolDieMessage(refused)).toContain("observe is broken")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()
      expect(yield* SessionSleep.get(db, sessionID)).toBeUndefined()
    }),
  30_000,
)

toolIt.instance(
  "sleep_until refuses to arm when the predicate is broken on the live state",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_broken")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool_broken"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      // Non-zero, non-1 exit code from the predicate: broken contract, nothing armed.
      const exit7 = yield* untilDef
        .execute(
          {
            check: { type: "custom", observe: observeState, predicate: "exit 7", met_example: "" },
            description: "broken",
          },
          ctx,
        )
        .pipe(Effect.exit)
      expect(toolDieMessage(exit7)).toContain("refused to arm")
      expect(toolDieMessage(exit7)).toContain("predicate is broken")
      expect(toolDieMessage(exit7)).toContain("exit code 7")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()
    }),
  30_000,
)

toolIt.instance(
  "sleep_until refuses to arm a silent unmet condition",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_silent")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool_silent"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      // exit 1 with no output cannot prove the predicate is alive, so arming
      // is refused instead of sleeping to the timeout on a dead check.
      const silent = yield* untilDef
        .execute(
          {
            check: { type: "custom", observe: observeState, predicate: "exit 1", met_example: "" },
            description: "silent",
          },
          ctx,
        )
        .pipe(Effect.exit)
      const message = toolDieMessage(silent)
      expect(message).toContain("refused to arm")
      expect(message).toContain("silent check")
      expect(message).toContain("echo")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()
      expect(yield* SessionSleep.get(db, sessionID)).toBeUndefined()

      // The same predicate with progress output and a matching met_example arms fine.
      const armed = yield* untilDef.execute({ ...stateCheck, description: "loud" }, ctx)
      expect(armed.output).toContain("Sleep armed")
      expect((yield* scheduler.get(sessionID))?.status).toBe("pending")
    }),
  30_000,
)

toolIt.instance(
  "sleep_until refuses to arm a condition that matches its own wrapper shell",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_selfmatch")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool_selfmatch"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      // The pgrep pattern appears in the predicate text, so the check would
      // always find its own sh -c / ssh wrapper and never report the waited
      // -for state. Refused before arming (and before the permission ask).
      const predicate = `pgrep -f dpkg-buildpackage >/dev/null || { echo running; exit 1; }; echo done`
      const refused = yield* untilDef
        .execute(
          { check: { type: "custom", observe: observeState, predicate, met_example: "" }, description: "build watch" },
          ctx,
        )
        .pipe(Effect.exit)
      expect(toolDieMessage(refused)).toContain("refused to arm")
      expect(toolDieMessage(refused)).toContain("own wrapper shell")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()
      expect(yield* SessionSleep.get(db, sessionID)).toBeUndefined()
    }),
  30_000,
)

toolIt.instance(
  "sleep_until stops re-arming the same wait after repeated timeouts but allows different waits",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_budget")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool_budget"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const stateCheckOther = {
        check: {
          type: "custom" as const,
          observe: "echo state-xyz",
          predicate: predicateDone,
          met_example: "state-xyz done",
        },
      }
      const failWait = (params: typeof stateCheck) =>
        Effect.gen(function* () {
          const armed = yield* untilDef.execute({ ...params, description: "budget loop" }, ctx)
          expect(armed.output).toContain("Sleep armed")
          const trigger = yield* scheduler.get(sessionID)
          yield* SessionSleep.finish(db, trigger!.id, "timed_out", SessionSleep.wakeMessageID(trigger!))
        })

      // Two failures of the same wait are still below the budget.
      yield* failWait(stateCheck)
      yield* failWait(stateCheck)

      // A failure of a DIFFERENT wait must not push the same-wait count over,
      // and the different wait itself is freely re-armable.
      yield* failWait(stateCheckOther)
      const differentOk = yield* untilDef.execute({ ...stateCheckOther, description: "other again" }, ctx)
      expect(differentOk.output).toContain("Sleep armed")
      const otherTrigger = yield* scheduler.get(sessionID)
      yield* SessionSleep.finish(db, otherTrigger!.id, "timed_out", SessionSleep.wakeMessageID(otherTrigger!))

      // Third failure of the original wait: the exact "pod never came up,
      // re-arm, timeout, re-arm" loop that burns billed turns. The next arm
      // of the same wait must be refused.
      yield* failWait(stateCheck)
      const refused = yield* untilDef.execute({ ...stateCheck, description: "wait 4" }, ctx).pipe(Effect.exit)
      const message = toolDieMessage(refused)
      expect(message).toContain("refused to arm")
      expect(message).toContain("cost guard")
      expect(message).toContain("same observe and predicate")

      // Still locked out of the same wait even after another wait times out.
      yield* failWait(stateCheckOther)
      const stillRefused = yield* untilDef.execute({ ...stateCheck, description: "wait 5" }, ctx).pipe(Effect.exit)
      expect(toolDieMessage(stillRefused)).toContain("refused to arm")

      // A met trigger breaks the scan: the budget only caps same-wait loops,
      // not sessions that get their wake and continue.
      const fresh = yield* SessionSleep.arm(db, {
        id: SessionSleep.ID.ascending(),
        sessionID,
        condition: unmetWithOutput,
        description: "met before",
        intervalMs: 60_000,
        checkTimeoutMs: 30_000,
        deadline: Date.now() + 3_600_000,
        cwd: "/tmp/test",
        nextCheckAt: Date.now(),
      })
      yield* SessionSleep.finish(db, fresh.id, "fired", SessionSleep.wakeMessageID(fresh))
      const recovered = yield* untilDef.execute({ ...stateCheck, description: "fresh wait" }, ctx)
      expect(recovered.output).toContain("Sleep armed")
    }),
  30_000,
)

toolIt.instance(
  "sleep_until refuses to arm when the met_example fails the predicate",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_example")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool_example"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      // The predicate ignores stdin entirely and always reports "not met": it
      // is the exact class of never-firing check the arm gate must reject.
      // The fabricated positive is the only thing that can tell.
      const predicate = process.platform === "win32" ? "echo not yet & exit 1" : "echo 'not yet'; exit 1"
      const refused = yield* untilDef
        .execute(
          {
            check: { type: "custom", observe: observeState, predicate, met_example: "state done" },
            description: "vague",
          },
          ctx,
        )
        .pipe(Effect.exit)
      const message = toolDieMessage(refused)
      expect(message).toContain("refused to arm")
      expect(message).toContain("met_example does not satisfy your own predicate")
      expect(message).toContain("Predicate on live state")
      expect(message).toContain("Predicate on met_example")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()
      expect(yield* SessionSleep.get(db, sessionID)).toBeUndefined()
    }),
  30_000,
)

toolIt.instance(
  "sleep_until refuses clock-window predicates unless explicitly allowed",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_clock")
      yield* insertSession((yield* Database.Service).db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool_clock"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      // The predicate compares against a clock literal: the exact time-window
      // trap that silently expires. Refused by default, even though the
      // met_example below would satisfy it.
      const predicate =
        process.platform === "win32"
          ? `findstr 15:29 >NUL 2>&1 || (echo waiting & exit 1)`
          : `grep -q '15:29 done' || { echo waiting; exit 1; }`
      const refused = yield* untilDef
        .execute(
          {
            check: { type: "custom", observe: observeState, predicate, met_example: "at 15:29 done" },
            description: "clock",
          },
          ctx,
        )
        .pipe(Effect.exit)
      expect(toolDieMessage(refused)).toContain("clock time")
      expect(toolDieMessage(refused)).toContain("allow_clock_predicate")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()

      // The explicit override arms it — the escape hatch stays visible.
      const armed = yield* untilDef.execute(
        {
          check: { type: "custom", observe: observeState, predicate, met_example: "at 15:29 done" },
          allow_clock_predicate: true,
          description: "clock, allowed",
        },
        ctx,
      )
      expect(armed.output).toContain("Sleep armed")
    }),
  30_000,
)

toolIt.instance(
  "a state trigger fires when the state document changes",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const sessionID = SessionID.make("ses_tool_state_fire")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx: Tool.Context = {
        sessionID,
        messageID: MessageID.make("msg_tool_state_fire"),
        callID: "",
        agent: "build",
        abort: AbortSignal.any([]),
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const watch = path.join(test.directory, "watch.log")
      yield* Effect.promise(() => Bun.write(watch, "job started\n"))
      const observe = process.platform === "win32" ? `type ${watch}` : `cat ${watch}`
      const armed = yield* untilDef.execute(
        {
          check: { type: "custom", observe, predicate: predicateDone, met_example: "job done\n" },
          description: "job completes",
        },
        ctx,
      )
      expect(armed.output).toContain("Sleep armed")
      const trigger = yield* scheduler.get(sessionID)

      // State without the marker: the background check records progress and
      // leaves the trigger pending.
      yield* scheduler.flush()
      const pending = yield* SessionSleep.byID(db, trigger!.id)
      expect(pending?.status).toBe("pending")
      expect(pending?.lastOutput).toContain("[state]")
      expect(pending?.lastOutput).toContain("job started")
      expect(pending?.lastOutput).toContain("still waiting")

      // The marker appears: the wake carries the state document. The first
      // flush claimed the check and advanced next_check_at by the interval, so
      // backdate it to make the row due again.
      const claimed = yield* SessionSleep.byID(db, trigger!.id)
      yield* db
        .update(SessionSleepTable)
        .set({ next_check_at: Date.now() - 1 })
        .where(eq(SessionSleepTable.id, trigger!.id))
        .run()
        .pipe(Effect.orDie)
      expect(claimed?.lastOutput).toContain("still waiting")
      yield* Effect.promise(() => Bun.write(watch, "job started\njob done\n"))
      yield* scheduler.flush()
      const fired = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, trigger!.id)
          return row?.status === "fired" ? row : undefined
        }),
        "state trigger never fired",
        "30 seconds",
      )
      expect(fired.lastOutput).toContain("[state]")
      expect(fired.lastOutput).toContain("job done")
    }),
  30_000,
)

// ---------------------------------------------------------------------------
// Typed checks
// ---------------------------------------------------------------------------

const typedCtx = (sessionID: SessionID): Tool.Context => ({
  sessionID,
  messageID: MessageID.make("msg_tool_typed"),
  callID: "",
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
})

toolIt.instance(
  "sleep_until arms a typed output_marker check with the compiled triple",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_typed_marker")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx = typedCtx(sessionID)
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const armed = yield* untilDef.execute(
        {
          check: { type: "output_marker", command: "echo build running", marker: "deploy complete" },
          description: "deploy finishes",
        },
        ctx,
      )
      expect(armed.output).toContain("Sleep armed")
      expect(armed.output).toContain('output of echo build running contains "deploy complete"')
      const trigger = yield* scheduler.get(sessionID)
      expect(trigger?.status).toBe("pending")
      expect(trigger?.observe).toBe("echo build running 2>&1")
      expect(trigger?.predicate).toContain("grep -qF -- 'deploy complete'")
      expect(trigger?.metExample).toBe("deploy complete")
      expect(trigger?.variant).toBe(
        JSON.stringify({ type: "output_marker", command: "echo build running", marker: "deploy complete" }),
      )
    }),
  30_000,
)

toolIt.instance(
  "sleep_until refuses a typed check whose condition is already met",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_typed_met")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx = typedCtx(sessionID)
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const met = yield* untilDef.execute(
        {
          check: { type: "output_marker", command: "echo deploy complete", marker: "deploy complete" },
          description: "already done",
        },
        ctx,
      )
      expect(met.output).toContain("Predicate already true at arm time — not armed")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()
    }),
  30_000,
)

toolIt.instance(
  "sleep_until arms a typed file_quiet check without the clock gate",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_typed_quiet")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx = typedCtx(sessionID)
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const armed = yield* untilDef.execute(
        {
          check: { type: "file_quiet", path: "/var/log/nonexistent-quiet.log", seconds: 600 },
          description: "log goes quiet",
        },
        ctx,
      )
      // A missing file reads as quiet: the live probe reports "already met"
      // instead of arming a trigger on a typo'd path.
      expect(armed.output).toContain("Predicate already true at arm time — not armed")

      const log = path.join((yield* TestInstance).directory, "activity.log")
      yield* Effect.promise(() => Bun.write(log, "activity\n"))
      const armedReal = yield* untilDef.execute(
        { check: { type: "file_quiet", path: log, seconds: 600 }, description: "activity stops" },
        ctx,
      )
      expect(armedReal.output).toContain("Sleep armed")
      const trigger = yield* scheduler.get(sessionID)
      expect(trigger?.status).toBe("pending")
      // Engine-generated clock arithmetic, not an agent-authored time window.
      expect(trigger?.predicate).toContain("date +%s")
    }),
  30_000,
)

toolIt.instance(
  "sleep_until refuses typed checks that do not compile, and suggests typed forms for refused custom checks",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_typed_refuse")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx = typedCtx(sessionID)
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const refused = yield* untilDef
        .execute({ check: { type: "process_exited", pattern: "-foo" }, description: "worker exits" }, ctx)
        .pipe(Effect.exit)
      expect(toolDieMessage(refused)).toContain("refused to arm")
      expect(toolDieMessage(refused)).toContain("pattern must start with a letter or digit")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()

      // A refused custom check that a typed shape expresses directly points at it.
      const silentGrep = yield* untilDef
        .execute(
          {
            check: { type: "custom", observe: "echo building", predicate: "grep -q done; exit 1", met_example: "done" },
            description: "build watch",
          },
          ctx,
        )
        .pipe(Effect.exit)
      expect(toolDieMessage(silentGrep)).toContain("refused to arm")
      expect(toolDieMessage(silentGrep)).toContain("output_marker")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()

      // New typed shapes are suggested for the shell patterns they replace.
      const customShape = (observe: string, predicate: string, expected: string) =>
        Effect.gen(function* () {
          const result = yield* untilDef
            .execute({ check: { type: "custom", observe, predicate, met_example: "done" }, description: "shape" }, ctx)
            .pipe(Effect.exit)
          expect(toolDieMessage(result)).toContain("refused to arm")
          expect(toolDieMessage(result)).toContain(expected)
          expect(yield* scheduler.get(sessionID)).toBeUndefined()
        })
      yield* customShape("curl -s http://127.0.0.1:1/ready", "grep -q ready; date +%s >/dev/null", "url_status")
      yield* customShape("nc -z 127.0.0.1 3000 && echo open || echo closed", "date +%s; exit 1", "port_open")
      yield* customShape("[ -e /tmp/x ] && echo yes || echo no", "date +%s; exit 1", "file_exists")
    }),
  30_000,
)

toolIt.instance(
  "typed checks are evaluated natively and fire across platforms",
  () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const db = (yield* Database.Service).db
      const scheduler = yield* SessionSleepScheduler.Service
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const dueAgain = (id: string) =>
        db
          .update(SessionSleepTable)
          .set({ next_check_at: Date.now() - 1 })
          .where(eq(SessionSleepTable.id, id))
          .run()
          .pipe(Effect.orDie)

      // output_marker: the command is re-run through the platform shell, while
      // the marker match and verdict are native.
      const markerScript = path.join(test.directory, "marker.js")
      const markerFlag = path.join(test.directory, "marker.flag")
      yield* Effect.promise(() =>
        Bun.write(
          markerScript,
          `const fs = require("node:fs")\nconsole.log(fs.existsSync(process.argv[2]) ? "DEPLOY_COMPLETE" : "building")\n`,
        ),
      )
      const markerSession = SessionID.make("ses_native_marker")
      yield* insertSession(db, markerSession)
      const markerCtx = typedCtx(markerSession)
      const markerArmed = yield* untilDef.execute(
        {
          check: {
            type: "output_marker",
            command: `"${process.execPath}" "${markerScript}" "${markerFlag}"`,
            marker: "DEPLOY_COMPLETE",
          },
          description: "deploy finishes",
        },
        markerCtx,
      )
      expect(markerArmed.output).toContain("Sleep armed")
      const markerTrigger = yield* scheduler.get(markerSession)
      yield* scheduler.flush()
      const markerPending = yield* SessionSleep.byID(db, markerTrigger!.id)
      expect(markerPending?.status).toBe("pending")
      expect(markerPending?.lastOutput).toContain("waiting for DEPLOY_COMPLETE in command output")
      expect(markerPending?.lastOutput).toContain("building")
      yield* Effect.promise(() => Bun.write(markerFlag, "x"))
      yield* dueAgain(markerTrigger!.id)
      yield* scheduler.flush()
      const markerFired = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, markerTrigger!.id)
          return row?.status === "fired" ? row : undefined
        }),
        "native output_marker trigger never fired",
        "30 seconds",
      )
      expect(markerFired.lastOutput).toContain("done: DEPLOY_COMPLETE")

      // file_contains: native tail read of the last 200 lines.
      const fileSession = SessionID.make("ses_native_file")
      yield* insertSession(db, fileSession)
      const fileCtx = typedCtx(fileSession)
      const log = path.join(test.directory, "native-file.log")
      yield* Effect.promise(() => Bun.write(log, "started\n"))
      const fileArmed = yield* untilDef.execute(
        { check: { type: "file_contains", path: log, pattern: "target-token" }, description: "token appears" },
        fileCtx,
      )
      expect(fileArmed.output).toContain("Sleep armed")
      const fileTrigger = yield* scheduler.get(fileSession)
      yield* scheduler.flush()
      expect((yield* SessionSleep.byID(db, fileTrigger!.id))?.lastOutput).toContain("started")
      yield* Effect.promise(() => Bun.write(log, "started\ntarget-token\n"))
      yield* dueAgain(fileTrigger!.id)
      yield* scheduler.flush()
      const fileFired = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, fileTrigger!.id)
          return row?.status === "fired" ? row : undefined
        }),
        "native file_contains trigger never fired",
        "30 seconds",
      )
      expect(fileFired.lastOutput).toContain("done: target-token found")

      // file_exists: native stat check, no test/[ shell builtins.
      const existsSession = SessionID.make("ses_native_exists")
      yield* insertSession(db, existsSession)
      const existsCtx = typedCtx(existsSession)
      const existsTarget = path.join(test.directory, "native-exists.flag")
      const existsArmed = yield* untilDef.execute(
        { check: { type: "file_exists", path: existsTarget }, description: "artifact appears" },
        existsCtx,
      )
      expect(existsArmed.output).toContain("Sleep armed")
      const existsTrigger = yield* scheduler.get(existsSession)
      yield* scheduler.flush()
      expect((yield* SessionSleep.byID(db, existsTrigger!.id))?.lastOutput).toContain("waiting for")
      yield* Effect.promise(() => Bun.write(existsTarget, "x"))
      yield* dueAgain(existsTrigger!.id)
      yield* scheduler.flush()
      const existsFired = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, existsTrigger!.id)
          return row?.status === "fired" ? row : undefined
        }),
        "native file_exists trigger never fired",
        "30 seconds",
      )
      expect(existsFired.lastOutput).toContain(`${existsTarget} exists`)

      // file_quiet: native mtime comparison, no date/stat shell tools.
      const quietSession = SessionID.make("ses_native_quiet")
      yield* insertSession(db, quietSession)
      const quietCtx = typedCtx(quietSession)
      const quietLog = path.join(test.directory, "native-quiet.log")
      yield* Effect.promise(() => Bun.write(quietLog, "active\n"))
      const quietArmed = yield* untilDef.execute(
        { check: { type: "file_quiet", path: quietLog, seconds: 30 }, description: "log goes quiet" },
        quietCtx,
      )
      expect(quietArmed.output).toContain("Sleep armed")
      const quietTrigger = yield* scheduler.get(quietSession)
      const past = new Date(Date.now() - 120_000)
      yield* Effect.promise(() => utimes(quietLog, past, past))
      yield* scheduler.flush()
      const quietFired = yield* pollWithTimeout(
        Effect.gen(function* () {
          const row = yield* SessionSleep.byID(db, quietTrigger!.id)
          return row?.status === "fired" ? row : undefined
        }),
        "native file_quiet trigger never fired",
        "30 seconds",
      )
      expect(quietFired.lastOutput).toContain("quiet: no write for")

      // url_status: native HTTP status check (no curl binary needed).
      let status = 500
      let body = "starting"
      const server = Bun.serve({ port: 0, fetch: () => new Response(body, { status }) })
      try {
        const urlSession = SessionID.make("ses_native_url")
        yield* insertSession(db, urlSession)
        const urlCtx = typedCtx(urlSession)
        const urlArmed = yield* untilDef.execute(
          {
            check: { type: "url_status", url: `http://127.0.0.1:${server.port}/health`, expect: 201 },
            description: "health returns 201",
          },
          urlCtx,
        )
        expect(urlArmed.output).toContain("Sleep armed")
        const urlTrigger = yield* scheduler.get(urlSession)
        status = 201
        yield* scheduler.flush()
        const urlFired = yield* pollWithTimeout(
          Effect.gen(function* () {
            const row = yield* SessionSleep.byID(db, urlTrigger!.id)
            return row?.status === "fired" ? row : undefined
          }),
          "native url_status trigger never fired",
          "30 seconds",
        )
        expect(urlFired.lastOutput).toContain("url status 201")

        // url_status with body_contains: the status matches immediately but the
        // body substring must appear before the trigger fires.
        const bodySession = SessionID.make("ses_native_url_body")
        yield* insertSession(db, bodySession)
        const bodyCtx = typedCtx(bodySession)
        const bodyArmed = yield* untilDef.execute(
          {
            check: {
              type: "url_status",
              url: `http://127.0.0.1:${server.port}/health`,
              expect: 201,
              body_contains: "all-ready",
            },
            description: "page says all-ready",
          },
          bodyCtx,
        )
        expect(bodyArmed.output).toContain("Sleep armed")
        const bodyTrigger = yield* scheduler.get(bodySession)
        yield* scheduler.flush()
        expect((yield* SessionSleep.byID(db, bodyTrigger!.id))?.lastOutput).toContain("waiting for body to contain")
        body = "service all-ready now"
        yield* dueAgain(bodyTrigger!.id)
        yield* scheduler.flush()
        const bodyFired = yield* pollWithTimeout(
          Effect.gen(function* () {
            const row = yield* SessionSleep.byID(db, bodyTrigger!.id)
            return row?.status === "fired" ? row : undefined
          }),
          "native url_status body_contains trigger never fired",
          "30 seconds",
        )
        expect(bodyFired.lastOutput).toContain('body contains "all-ready"')
      } finally {
        void server.stop(true)
      }

      // port_open: native TCP connect probe.
      const listen = (port: number) => Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } })
      const probe = listen(0)
      const freePort = probe.port
      probe.stop(true)
      let opened: ReturnType<typeof listen> | undefined
      try {
        const portSession = SessionID.make("ses_native_port")
        yield* insertSession(db, portSession)
        const portCtx = typedCtx(portSession)
        const portArmed = yield* untilDef.execute(
          {
            check: { type: "port_open", host: "127.0.0.1", port: freePort },
            description: "dev server listens",
          },
          portCtx,
        )
        expect(portArmed.output).toContain("Sleep armed")
        const portTrigger = yield* scheduler.get(portSession)
        yield* scheduler.flush()
        expect((yield* SessionSleep.byID(db, portTrigger!.id))?.lastOutput).toContain(
          `waiting for 127.0.0.1:${freePort} to accept connections`,
        )
        opened = listen(freePort)
        yield* dueAgain(portTrigger!.id)
        yield* scheduler.flush()
        const portFired = yield* pollWithTimeout(
          Effect.gen(function* () {
            const row = yield* SessionSleep.byID(db, portTrigger!.id)
            return row?.status === "fired" ? row : undefined
          }),
          "native port_open trigger never fired",
          "30 seconds",
        )
        expect(portFired.lastOutput).toContain(`port 127.0.0.1:${freePort} open`)
      } finally {
        opened?.stop(true)
      }

      // process_exited: native process enumeration against the real process list.
      const token = `sleepwatch${Date.now()}`
      const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)", token], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      })
      try {
        const procSession = SessionID.make("ses_native_proc")
        yield* insertSession(db, procSession)
        const procCtx = typedCtx(procSession)
        const procArmed = yield* untilDef.execute(
          { check: { type: "process_exited", pattern: token }, description: "worker exits" },
          procCtx,
        )
        expect(procArmed.output).toContain("Sleep armed")
        expect(procArmed.output).toContain(token)
        const procTrigger = yield* scheduler.get(procSession)
        child.kill()
        yield* Effect.promise(() => child.exited)
        yield* scheduler.flush()
        const procFired = yield* pollWithTimeout(
          Effect.gen(function* () {
            const row = yield* SessionSleep.byID(db, procTrigger!.id)
            return row?.status === "fired" ? row : undefined
          }),
          "native process_exited trigger never fired",
          "30 seconds",
        )
        expect(procFired.lastOutput).toContain("process exited")
      } finally {
        child.kill()
        yield* Effect.promise(() => child.exited)
      }
    }),
  90_000,
)

toolIt.instance(
  "sleep_until refuses a typed output_marker whose command is missing",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_typed_broken")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx = typedCtx(sessionID)
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const refused = yield* untilDef
        .execute(
          {
            check: { type: "output_marker", command: "opencode-sleep-missing-typed", marker: "done" },
            description: "broken typed observe",
          },
          ctx,
        )
        .pipe(Effect.exit)
      expect(toolDieMessage(refused)).toContain("refused to arm")
      expect(toolDieMessage(refused)).toContain("observe is broken")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()
    }),
  30_000,
)

toolIt.instance(
  "sleep_until warns about tautological marker commands on armed and not-armed responses",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_tautology")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx = typedCtx(sessionID)
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      // Not armed: the pipeline emits the marker unconditionally.
      const met = yield* untilDef.execute(
        {
          check: {
            type: "output_marker",
            command: "echo running | head -1 && echo deploy complete",
            marker: "deploy complete",
          },
          description: "done already",
        },
        ctx,
      )
      expect(met.metadata).toMatchObject({ trigger_status: "not_armed" })
      expect(met.output).toContain("WARNING:")
      expect(met.output).toContain("grep -q … && echo MARKER")
      expect(yield* scheduler.get(sessionID)).toBeUndefined()

      // Armed: the marker is absent at arm time, yet the command is still flagged.
      const armed = yield* untilDef.execute(
        {
          check: {
            type: "output_marker",
            command: "echo running | head -1 && echo still-there",
            marker: "deploy complete",
          },
          description: "wait for deploy",
        },
        ctx,
      )
      expect(armed.output).toContain("Sleep armed")
      expect(armed.output).toContain("WARNING:")
      expect((yield* scheduler.get(sessionID))?.status).toBe("pending")
    }),
  30_000,
)

toolIt.instance(
  "sleep_until refusal audit rows never shadow or cancel an armed trigger, and status reports progress",
  () =>
    Effect.gen(function* () {
      yield* TestInstance
      const sessionID = SessionID.make("ses_tool_refusal_audit")
      const db = (yield* Database.Service).db
      yield* insertSession(db, sessionID)
      const scheduler = yield* SessionSleepScheduler.Service
      const ctx = typedCtx(sessionID)
      const until = yield* SleepUntilTool
      const untilDef = yield* until.init()

      const armed = yield* untilDef.execute(
        {
          check: { type: "port_open", host: "127.0.0.1", port: 1 },
          description: "listener starts",
          loop_forever: true,
        },
        ctx,
      )
      expect(armed.output).toContain("Sleep armed")
      const pending = yield* scheduler.get(sessionID)

      const refused = yield* untilDef
        .execute({ check: { type: "process_exited", pattern: "-bad" }, description: "bad pattern" }, ctx)
        .pipe(Effect.exit)
      expect(toolDieMessage(refused)).toContain("refused to arm")

      const latest = yield* scheduler.get(sessionID)
      expect(latest?.id).toBe(pending?.id)
      expect(latest?.status).toBe("pending")
      const history = yield* SessionSleep.history(db, sessionID)
      expect(history[0]?.status).toBe("refused")
      expect(history[0]?.lastOutput).toContain("pattern must start with a letter or digit")
      expect(history.map((row) => row.id)).toContain(pending!.id)

      // Timeout cycle, then the loop re-arms: status reports the derived progress.
      yield* SessionSleep.finish(db, pending!.id, "timed_out", SessionSleep.wakeMessageID(pending!))
      yield* SessionSleep.confirmDelivery(db, pending!.id)
      const rearmed = yield* scheduler.rearmLoop({ sessionID, maxConsecutiveFailures: 3 })
      expect(rearmed?.status).toBe("pending")

      const statusTool = yield* SleepStatusTool
      const statusDef = yield* statusTool.init()
      const peek = yield* statusDef.execute({}, ctx)
      expect(peek.output).toContain("Consecutive timeouts: 1")
      expect(peek.output).toContain("Total watch time:")
    }),
  30_000,
)

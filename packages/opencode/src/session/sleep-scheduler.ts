export * as SessionSleepScheduler from "./sleep-scheduler"

import { Context, Duration, Effect, Layer, Schedule } from "effect"
import { Database, Database as DatabaseNode } from "@opencode-ai/core/database/database"
import { AppProcess } from "@opencode-ai/core/process"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { SessionSchema } from "@opencode-ai/core/session/schema"
import { SessionStore } from "@opencode-ai/core/session/store"
import { MAX_BROKEN_CHECKS, SessionSleep } from "@opencode-ai/core/session/sleep"
import { Idle } from "@opencode-ai/core/idle"
import { SupervisedLoop } from "@/effect/supervised"
import type { Config } from "@/config/config"
import { SleepCheck } from "@/tool/sleep-check"
import { SessionStatus } from "./status"
import { SleepEval } from "./sleep-eval"

export const classifyCheck = SleepEval.classifyCheck
export const observeProblem = SleepEval.observeProblem
export type CheckResult = SleepEval.CheckResult
export type CheckOutcome = SleepEval.CheckOutcome
export type CheckVerdict = SleepEval.CheckVerdict

/** How often the scheduler scans for due checks. */
const TICK = "5 seconds"

/** How often the watchdog verifies the loop is still making progress. */
const WATCHDOG = "30 seconds"

/**
 * Watchdog stall threshold. Must exceed both several tick periods and a
 * plausible in-flight check (check timeout defaults to 30s), so a legitimately
 * slow check batch is not mistaken for a wedged loop. A false positive is
 * harmless anyway — the forced drain is claim-safe.
 */
const STALL_AFTER_MS = 60_000

const PROBE_TIMEOUT_MS = 30_000

export interface ArmInput {
  readonly sessionID: SessionSchema.ID
  readonly description: string
  readonly intervalMs: number
  readonly timeoutMs: number
  readonly checkTimeoutMs: number
  readonly cwd: string
  readonly shell?: string
  /** Legacy single-string condition; omit when arming a state check. */
  readonly condition?: string
  /** State check: observe prints the state, predicate judges it, metExample was proven to satisfy the predicate at arm time. */
  readonly observe?: string
  readonly predicate?: string
  readonly metExample?: string
  /** The agent-authored check, JSON-encoded, for human rendering in status and wakes. */
  readonly variant?: string
  /** loop_forever arms: re-armed with the same check when a turn ends without a new sleep_until. */
  readonly loopForever?: boolean
}

export interface Interface {
  /** Replaces any armed trigger for the session with this one. */
  readonly arm: (input: ArmInput) => Effect.Effect<SessionSleep.Trigger>
  /** Cancels the session's armed trigger; false when nothing was armed. */
  readonly cancel: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Latest trigger for a session, regardless of status. */
  readonly get: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSleep.Trigger | undefined>
  /**
   * loop_forever auto re-arm: when the session's latest delivered wake was a
   * fired/timed_out loop_forever trigger, re-arm the same check. Undefined when
   * no loop applies, a revert is staged, or the cost guard blocked it.
   */
  readonly rearmLoop: (input: {
    readonly sessionID: SessionSchema.ID
    readonly maxConsecutiveFailures: number
  }) => Effect.Effect<SessionSleep.Trigger | undefined>
  /** Breaks the session's loop_forever chain so end-of-turn auto re-arm stops. False when there was nothing to stop. */
  readonly stopLoop: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>
  /** Runs one condition check without arming anything. Used for the arm-time proof gate. */
  readonly probe: (input: {
    readonly condition: string
    readonly cwd: string
    readonly shell?: string
    readonly timeoutMs?: number
    readonly stdin?: string
  }) => Effect.Effect<CheckResult>
  /**
   * Observe stage of a typed or custom check: typed variants evaluate natively
   * (cross-platform), custom checks run their shell observe.
   */
  readonly observeCheck: (input: {
    readonly check: SleepCheck.Check
    readonly cwd: string
    readonly shell?: string
    readonly timeoutMs?: number
  }) => Effect.Effect<CheckResult>
  /**
   * Predicate stage of a typed or custom check against a state document:
   * typed variants judge natively, custom checks run their shell predicate.
   */
  readonly judgeCheck: (input: {
    readonly check: SleepCheck.Check
    readonly state: string
    readonly cwd: string
    readonly shell?: string
    readonly timeoutMs?: number
  }) => Effect.Effect<CheckResult>
  /** Drains all due checks now instead of waiting for the next tick. */
  readonly flush: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionSleepScheduler") {}

const tail = (output: string, max: number) =>
  output.length <= max ? output : `…${output.slice(-max)}`

/**
 * Global trigger scheduler. Owns the poll loop that turns armed
 * `session_sleep` rows into terminal rows (fired / timed_out / failed); the
 * companion SessionSleepDelivery service observes those terminal rows and
 * wakes the sessions. A watchdog fiber forces a drain whenever the loop stops
 * making progress, so a wedged tick cannot leave armed triggers in limbo.
 * Deliberately knows nothing about prompts or instances
 * so that the tool registry can depend on it without a dependency cycle.
 *
 * Every mutation is a row-level claim in sqlite, which is what makes several
 * concurrent schedulers safe (duplicated layer copies, TUI plus server
 * processes) rather than any single-instance assumption.
 */
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const store = yield* SessionStore.Service
    const appProcess = yield* AppProcess.Service

    const probe: Interface["probe"] = (input) =>
      SleepEval.runShell(appProcess, { ...input, timeoutMs: input.timeoutMs ?? PROBE_TIMEOUT_MS })

    const observeCheck: Interface["observeCheck"] = (input) => {
      const timeoutMs = input.timeoutMs ?? PROBE_TIMEOUT_MS
      if (SleepEval.isTypedCheck(input.check))
        return SleepEval.observeTyped(appProcess, input.check, {
          cwd: input.cwd,
          ...(input.shell === undefined ? {} : { shell: input.shell }),
          timeoutMs,
        })
      return SleepEval.runShell(appProcess, {
        condition: input.check.observe,
        cwd: input.cwd,
        ...(input.shell === undefined ? {} : { shell: input.shell }),
        timeoutMs,
      })
    }

    const judgeCheck: Interface["judgeCheck"] = (input) => {
      const timeoutMs = input.timeoutMs ?? PROBE_TIMEOUT_MS
      if (SleepEval.isTypedCheck(input.check)) return Effect.succeed(SleepEval.judgeTyped(input.check, input.state))
      return SleepEval.runShell(appProcess, {
        condition: input.check.predicate,
        cwd: input.cwd,
        ...(input.shell === undefined ? {} : { shell: input.shell }),
        timeoutMs,
        stdin: input.state,
      })
    }

    /**
     * Watchdog heartbeat: refreshed whenever the loop scans, claims, or
     * finishes work. If it goes stale past STALL_AFTER_MS, the loop is wedged
     * or dead and the watchdog forces a claim-safe drain from this process.
     */
    let lastProgressAt = Date.now()

    const processRow = Effect.fn("SessionSleepScheduler.processRow")(function* (row: SessionSleep.Trigger) {
      lastProgressAt = Date.now()
      const now = Date.now()
      const lateMs = now - row.nextCheckAt
      if (lateMs > Math.max(row.intervalMs * 3, 120_000))
        yield* Effect.logWarning("sleep check claimed late; the scheduler loop is being starved", {
          "session.id": row.sessionID,
          trigger: row.id,
          late_ms: lateMs,
          interval_ms: row.intervalMs,
        })
      if (now >= row.deadline) {
        yield* SessionSleep.finish(db, row.id, "timed_out", SessionSleep.wakeMessageID(row))
        return
      }
      // A staged revert means the user discarded the branch this trigger
      // works on; pause it (stays due, resumes when the revert clears).
      if (yield* SessionSleep.reverted(db, row.sessionID)) return
      if (!(yield* SessionSleep.claimCheck(db, row.id, now))) return
      const outcome = SessionSleep.isStateTrigger(row)
        ? yield* SleepEval.runStateCheck(appProcess, {
            observe: row.observe,
            predicate: row.predicate,
            ...(row.variant === undefined ? {} : { variant: row.variant }),
            cwd: row.cwd,
            ...(row.shell === undefined ? {} : { shell: row.shell }),
            timeoutMs: row.checkTimeoutMs,
          })
        : yield* SleepEval.runShell(appProcess, {
            condition: row.condition,
            cwd: row.cwd,
            ...(row.shell === undefined ? {} : { shell: row.shell }),
            timeoutMs: row.checkTimeoutMs,
          }).pipe(Effect.map((result) => ({ verdict: classifyCheck(result), output: result.output })))
      lastProgressAt = Date.now()
      const verdict = outcome.verdict
      if (verdict.kind === "met") {
        yield* SessionSleep.finish(db, row.id, "fired", SessionSleep.wakeMessageID(row), tail(outcome.output, 4096))
        yield* Effect.logInfo("sleep trigger fired", { "session.id": row.sessionID, trigger: row.id })
        return
      }
      if (verdict.kind === "unmet") {
        yield* SessionSleep.recordNotMet(db, row.id, tail(outcome.output, 4096))
        return
      }
      const failures = yield* SessionSleep.recordFailure(db, row.id, tail(outcome.output, 4096))
      if (failures !== undefined && failures >= MAX_BROKEN_CHECKS) {
        yield* SessionSleep.finish(db, row.id, "failed", SessionSleep.wakeMessageID(row))
        yield* Effect.logWarning("sleep trigger disarmed after broken checks", {
          "session.id": row.sessionID,
          trigger: row.id,
          failures,
          reason: verdict.reason,
        })
      }
    })

    const tick = Effect.fn("SessionSleepScheduler.tick")(function* () {
      // Deadline authority lives here even though processRow also checks it:
      // a row whose claim was taken by a hung check never becomes due again,
      // and this sweep is what guarantees a pending trigger can outlive its
      // timeout by at most one tick.
      yield* SessionSleep.sweepOverdue(db, Date.now()).pipe(
        Effect.catchCause((cause) => Effect.logWarning("sleep deadline sweep failed", { cause })),
      )
      const due = yield* SessionSleep.due(db, Date.now())
      // Armed triggers keep the fast tick even while the process is idle:
      // their checks run on this loop, and check precision is the trigger's
      // contract.
      const pending = yield* SessionSleep.pendingAll(db)
      lastProgressAt = Date.now()
      // Each row is caught on its own so one defecting row cannot take the
      // whole batch (and with it the loop's progress heartbeat) down.
      yield* Effect.forEach(
        due,
        (row) =>
          processRow(row).pipe(
            Effect.catchCause((cause) => Effect.logWarning("sleep check failed", { cause, row: row.id })),
          ),
        { concurrency: 4, discard: true },
      )
      yield* Idle.backgroundDelay(TICK, () => pending.length > 0)
    })

    const watchdog = Effect.fn("SessionSleepScheduler.watchdog")(function* () {
      const idleMs = Date.now() - lastProgressAt
      if (idleMs < STALL_AFTER_MS) return
      yield* Effect.logWarning("sleep scheduler made no progress; forcing a drain", { idleMs })
      yield* tick()
    })

    // Both loops run under supervision: `Effect.repeat` stops at its first
    // uncaught failure and a forked fiber dies silently with its scope, and
    // either death used to strand armed triggers in limbo with no timeout
    // escape (observed in production). The supervisor restarts them forever;
    // shutdown interrupts the supervisor itself.
    yield* Effect.forkScoped(
      SupervisedLoop.supervise(
        "sleep scheduler",
        tick().pipe(
          Effect.catchCause((cause) => Effect.logError("sleep scheduler tick failed", { cause })),
          Effect.delay(Duration.seconds(3)),
          Effect.repeat(Schedule.spaced(TICK)),
          Effect.ignore,
        ),
      ),
    )
    yield* Effect.forkScoped(
      SupervisedLoop.supervise(
        "sleep scheduler watchdog",
        watchdog().pipe(
          Effect.catchCause((cause) => Effect.logError("sleep scheduler watchdog failed", { cause })),
          Effect.delay(Duration.seconds(30)),
          Effect.repeat(Schedule.spaced(WATCHDOG)),
          Effect.ignore,
        ),
      ),
    )

    return Service.of({
      arm: (input) =>
        SessionSleep.arm(db, {
          id: SessionSleep.ID.ascending(),
          sessionID: input.sessionID,
          ...(input.condition === undefined ? {} : { condition: input.condition }),
          ...(input.observe === undefined ? {} : { observe: input.observe }),
          ...(input.predicate === undefined ? {} : { predicate: input.predicate }),
          ...(input.metExample === undefined ? {} : { metExample: input.metExample }),
          ...(input.variant === undefined ? {} : { variant: input.variant }),
          description: input.description,
          intervalMs: input.intervalMs,
          checkTimeoutMs: input.checkTimeoutMs,
          deadline: Date.now() + input.timeoutMs,
          cwd: input.cwd,
          ...(input.shell === undefined ? {} : { shell: input.shell }),
          ...(input.loopForever === undefined ? {} : { loopForever: input.loopForever }),
          nextCheckAt: Date.now(),
        }),
      cancel: (sessionID) => SessionSleep.cancel(db, sessionID),
      get: (sessionID) => SessionSleep.get(db, sessionID),
      rearmLoop: (input) =>
        Effect.gen(function* () {
          const latest = yield* SessionSleep.get(db, input.sessionID)
          if (!latest) return undefined
          // Only a delivered fired/timed_out wake qualifies: the agent has seen
          // it, and finished its turn without arming a new sleep_until. Failed
          // (broken-check) triggers need the check fixed first — never re-armed.
          if (latest.status !== "fired" && latest.status !== "timed_out") return undefined
          if (!latest.loopForever) return undefined
          if (latest.deliveredAt === undefined) return undefined
          // A staged revert discarded the branch this watcher works on; the
          // user's next prompt clears the revert and can restart the watch.
          if (yield* SessionSleep.reverted(db, input.sessionID)) return undefined
          // Cost guard, loop semantics: a timeout is a normal cycle for a
          // looping watch (each wake announces it and can stop the loop), so
          // only a BROKEN check counts here — a check that keeps failing must
          // not loop billed wake turns forever. The compiled check identifies
          // the wait.
          const recent = yield* SessionSleep.history(db, input.sessionID)
          let repeatedFailures = 0
          for (const row of recent) {
            if (row.status === "refused") continue
            if (row.status !== "failed") break
            if (row.observe === latest.observe && row.predicate === latest.predicate) repeatedFailures += 1
          }
          if (repeatedFailures >= input.maxConsecutiveFailures) {
            yield* Effect.logWarning("loop_forever re-arm refused: the same check keeps failing", {
              "session.id": input.sessionID,
              trigger: latest.id,
              repeatedFailures,
              limit: input.maxConsecutiveFailures,
            })
            return undefined
          }
          // Timeout cap: a looping watch that has timed out this many times in
          // a row stops here. Clearing loop_forever (like stopLoop) makes the
          // stop durable; the wake already told the agent the loop stopped.
          const progress = yield* SessionSleep.watchProgress(db, latest)
          if (latest.status === "timed_out" && progress.consecutiveTimeouts >= input.maxConsecutiveFailures) {
            yield* SessionSleep.stopLoop(db, input.sessionID)
            yield* Effect.logWarning("loop_forever stopped: consecutive timeouts reached the limit", {
              "session.id": input.sessionID,
              trigger: latest.id,
              consecutiveTimeouts: progress.consecutiveTimeouts,
              limit: input.maxConsecutiveFailures,
            })
            return undefined
          }
          // Preserve the armed timeout budget, and wait one full interval
          // before the first re-check so a still-met condition cannot refire
          // seconds after the turn ended.
          const now = Date.now()
          const trigger = yield* SessionSleep.arm(db, {
            id: SessionSleep.ID.ascending(),
            sessionID: input.sessionID,
            ...(SessionSleep.isStateTrigger(latest)
              ? { observe: latest.observe, predicate: latest.predicate, metExample: latest.metExample }
              : { condition: latest.condition }),
            ...(latest.variant === undefined ? {} : { variant: latest.variant }),
            description: latest.description,
            intervalMs: latest.intervalMs,
            checkTimeoutMs: latest.checkTimeoutMs,
            deadline: now + Math.max(latest.deadline - latest.timeCreated, 60_000),
            cwd: latest.cwd,
            ...(latest.shell === undefined ? {} : { shell: latest.shell }),
            loopForever: true,
            nextCheckAt: now + latest.intervalMs,
          })
          yield* Effect.logInfo("loop_forever re-armed the sleep trigger", {
            "session.id": input.sessionID,
            trigger: trigger.id,
            previous: latest.id,
            previous_status: latest.status,
          })
          return trigger
        }),
      stopLoop: (sessionID) => SessionSleep.stopLoop(db, sessionID),
      probe,
      observeCheck,
      judgeCheck,
      flush: tick,
    })
  }),
)

export { layer }

/** The loop_forever re-arm cost-guard limit, from config (default 3). */
export const sleepLimits = Effect.fn("SessionSleepScheduler.sleepLimits")(function* (config: Config.Interface) {
  const sleep = (yield* config.get()).sleep
  return { maxConsecutiveFailures: sleep?.max_consecutive_timeouts ?? 3 }
})

/**
 * The idle transition must not clobber an armed trigger: when a session stops
 * while a sleep_until trigger is pending, re-seed the sleeping status from the
 * durable row instead of going idle. With a loop_forever trigger whose wake
 * was already delivered and handled, the same watcher re-arms so the loop
 * survives an agent that ends its turn without arming a new sleep_until.
 * Callers (run-state, processor) use this wherever they would have published a
 * plain idle status.
 */
export const settleIdle = Effect.fn("SessionSleepScheduler.settleIdle")(function* (
  scheduler: Interface,
  status: { set: (sessionID: SessionSchema.ID, status: SessionStatus.Info) => Effect.Effect<void> },
  sessionID: SessionSchema.ID,
  limits: { maxConsecutiveFailures: number },
) {
  const seedSleeping = (trigger: SessionSleep.Trigger) =>
    status.set(sessionID, {
      type: "sleeping",
      description: trigger.description,
      wake_at: trigger.deadline,
      next_check_at: trigger.nextCheckAt,
      interval_ms: trigger.intervalMs,
      loop_forever: trigger.loopForever,
      broken_checks: trigger.consecutiveFailures,
      broken_check_limit: MAX_BROKEN_CHECKS,
      check_kind: SleepCheck.checkKind(trigger.variant),
    })
  const latest = yield* scheduler.get(sessionID)
  if (latest?.status === "pending") return yield* seedSleeping(latest)
  if (
    latest &&
    (latest.status === "fired" || latest.status === "timed_out") &&
    latest.loopForever &&
    latest.deliveredAt !== undefined
  ) {
    const rearmed = yield* scheduler.rearmLoop({
      sessionID,
      maxConsecutiveFailures: limits.maxConsecutiveFailures,
    })
    if (rearmed) return yield* seedSleeping(rearmed)
  }
  yield* status.set(sessionID, { type: "idle" })
})

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [DatabaseNode.node, SessionStore.node, AppProcess.node],
})

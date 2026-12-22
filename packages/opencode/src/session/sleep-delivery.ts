export * as SessionSleepDelivery from "./sleep-delivery"

import { Context, Duration, Effect, Layer, Schedule } from "effect"
import { Database, Database as DatabaseNode } from "@opencode-ai/core/database/database"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { Idle } from "@opencode-ai/core/idle"
import { SessionStore } from "@opencode-ai/core/session/store"
import { SessionSleep, MAX_BROKEN_CHECKS, MAX_DELIVER_ATTEMPTS as MAX_WAKE_ATTEMPTS } from "@opencode-ai/core/session/sleep"
import { SupervisedLoop } from "@/effect/supervised"
import { InstanceStore } from "@/project/instance-store"
import { Config } from "@/config/config"
import { SleepCheck } from "@/tool/sleep-check"
import { sleepLimits } from "./sleep-scheduler"
import { SessionPrompt } from "./prompt"
import { SessionStatus } from "./status"

/** How often undelivered wakes are rescanned; also the repair cadence after crashes. */
const TICK = "5 seconds"

const MAX_WAKE_OUTPUT_CHARS = 4 * 1024

const tail = (output: string) =>
  output.length <= MAX_WAKE_OUTPUT_CHARS ? output : `…${output.slice(-MAX_WAKE_OUTPUT_CHARS)}`

export interface WakeProgress {
  readonly consecutiveTimeouts: number
  readonly timeoutLimit: number
}

export const wakeText = (row: SessionSleep.Trigger, output: string, progress?: Partial<WakeProgress>) => {
  const consecutiveTimeouts = progress?.consecutiveTimeouts ?? (row.status === "timed_out" ? 1 : 0)
  const timeoutLimit = progress?.timeoutLimit ?? 3
  const timeoutCap = row.status === "timed_out" && row.loopForever && consecutiveTimeouts >= timeoutLimit
  const state = SessionSleep.isStateTrigger(row)
  // Typed or state rows carry a describable check; legacy condition rows keep
  // their original wake shape.
  const check = state || row.variant !== undefined ? `Check: ${SleepCheck.describeTrigger(row)}` : undefined
  const detail = output.trim().length > 0 ? `\n\nLast check output:\n${tail(output)}` : ""
  // loop_forever wakes must not read like manual-wait guidance: the loop IS
  // the continuation, so the only real content is "it continues by itself"
  // and the way out (sleep_cancel).
  const loop = row.loopForever
    ? row.status === "failed"
      ? "loop_forever never re-arms a failed (broken-check) trigger — fix the check and re-arm manually if you want to keep watching."
      : "loop_forever: this watcher re-arms itself automatically when your turn ends — nothing to do. Call sleep_cancel to stop the loop."
    : undefined
  // On a timeout the loop IS the continuation: no manual re-arm guidance.
  const timedOutGuidance = timeoutCap
    ? `The loop stopped after ${consecutiveTimeouts} consecutive timeouts — condition may be unreachable; change the approach or re-arm deliberately.`
    : row.loopForever
      ? "The trigger timed out, but the loop continues: this watcher re-arms itself automatically when your turn ends. Call sleep_cancel to stop the loop."
      : "The trigger is disarmed. Re-arm it, adjust the condition, or move on."
  if (row.status === "fired")
    return [
      `⏰ Sleep trigger fired: ${row.description}`,
      "",
      check,
      (state
        ? "The predicate judged the observed state met (exit 0)."
        : "The condition check you armed with the sleep_until tool exited 0.") + detail,
      "",
      "The trigger is disarmed. Continue working on this now.",
      "The marker is a routing signal, not proof — re-read the underlying evidence.",
      loop,
    ]
      .filter(Boolean)
      .join("\n")
  if (row.status === "timed_out")
    return [
      `⏰ Sleep trigger timed out: ${row.description}`,
      "",
      check,
      (state
        ? "The predicate never judged the state document met within the timeout. Last check output shows how far the state got."
        : "The condition never became true within the timeout.") + detail,
      "",
      `Watcher progress: consecutive timeouts: ${consecutiveTimeouts} (limit ${timeoutLimit}).`,
      timedOutGuidance,
    ]
      .filter(Boolean)
      .join("\n")
  return [
    `⏰ Sleep trigger failed: ${row.description}`,
    "",
    check,
    `The check was broken ${MAX_BROKEN_CHECKS} times since arming (bad exit code, command not found, timeout, or exit 1 with no output), so the trigger disarmed itself instead of spinning forever.` +
      detail,
    "",
    state
      ? "Inspect the last check output, fix the observe or predicate, and re-arm with sleep_until if needed."
      : "Inspect the condition, fix it, and re-arm with sleep_until if needed.",
    loop,
  ]
    .filter(Boolean)
    .join("\n")
}

export interface Interface {
  /** Delivers any pending wake rows now. Exposed for tests and immediate delivery. */
  readonly flush: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionSleepDelivery") {}

/**
 * Global wake-delivery service. Watches terminal `session_sleep` rows and
 * admits their wake message through the normal user-prompt entry (the same
 * path as the prompt HTTP endpoint), booting the session's instance on
 * demand — so a wake lands even when no client is connected. Delivery claims
 * are row-level, making multiple concurrent instances of this service safe.
 */
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = yield* Database.Service
    const db = database.db
    const store = yield* SessionStore.Service
    const instances = yield* InstanceStore.Service
    const prompt = yield* SessionPrompt.Service
    const status = yield* SessionStatus.Service
    const config = yield* Config.Service

    const deliver = Effect.fn("SessionSleepDelivery.deliver")(function* (row: SessionSleep.Trigger) {
      // A staged revert pauses deliveries; skip without claiming an attempt so
      // the wake stays pending until the next user prompt clears the revert.
      if (yield* SessionSleep.reverted(db, row.sessionID)) return
      const attempts = yield* SessionSleep.claimDelivery(db, row.id)
      if (attempts === undefined) return
      let confirmed = false
      const confirm = Effect.gen(function* () {
        yield* SessionSleep.confirmDelivery(db, row.id)
        confirmed = true
      })
      yield* Effect.gen(function* () {
        const session = yield* store.get(row.sessionID)
        if (!session) {
          yield* confirm
          return
        }
        // Config is instance-scoped: read the limits inside the instance
        // context, because the global delivery loop runs outside any instance.
        const outcome = yield* instances.provide(
          { directory: session.location.directory },
          Effect.gen(function* () {
            const limits = yield* sleepLimits(config)
            const progress = yield* SessionSleep.watchProgress(db, row)
            if (
              row.status === "timed_out" &&
              row.loopForever &&
              progress.consecutiveTimeouts >= limits.maxConsecutiveFailures
            )
              yield* SessionSleep.stopLoop(db, row.sessionID)
            const text = wakeText(row, row.lastOutput ?? "", {
              consecutiveTimeouts: progress.consecutiveTimeouts,
              timeoutLimit: limits.maxConsecutiveFailures,
            })
            return yield* prompt.prompt({ sessionID: row.sessionID, parts: [{ type: "text", text }] }).pipe(
              Effect.as(true),
              Effect.catch((error) => Effect.succeed(error)),
            )
          }),
        )
        if (outcome === true) {
          yield* confirm
          yield* Effect.logInfo("sleep trigger delivered", {
            "session.id": row.sessionID,
            trigger: row.id,
            status: row.status,
          })
          return
        }
        // The prompt failed; clear the stale sleeping badge so the wake can retry.
        yield* instances
          .provide({ directory: session.location.directory }, status.set(row.sessionID, { type: "idle" }))
          .pipe(Effect.ignore)
        if (attempts >= MAX_WAKE_ATTEMPTS) {
          yield* confirm
          yield* Effect.logError("sleep trigger delivery abandoned", {
            "session.id": row.sessionID,
            trigger: row.id,
            attempts,
            cause: String(outcome),
          })
          return
        }
        yield* Effect.logError("sleep trigger delivery failed", {
          "session.id": row.sessionID,
          trigger: row.id,
          attempts,
          cause: String(outcome),
        })
      }).pipe(
        // Any exit without a confirm (including a defect) must free the claim,
        // or delivered_at stays set and the wake is never retried.
        Effect.ensuring(
          Effect.suspend(() =>
            confirmed ? Effect.void : SessionSleep.releaseDelivery(db, row.id).pipe(Effect.ignore),
          ),
        ),
      )
    })

    const flush: Interface["flush"] = Effect.fn("SessionSleepDelivery.flush")(function* () {
      // Finalize overdue triggers before scanning: if the scheduler loop is
      // wedged, this service is the second line of defense that still converts
      // an expired trigger into a bounded timeout wake on every tick.
      yield* SessionSleep.sweepOverdue(db, Date.now()).pipe(
        Effect.catchCause((cause) => Effect.logWarning("sleep deadline sweep failed", { cause })),
      )
      const undelivered = yield* SessionSleep.deliverable(db)
      // Each row is caught on its own so one defecting row cannot take the
      // whole delivery batch down.
      yield* Effect.forEach(
        undelivered,
        (row) =>
          deliver(row).pipe(
            Effect.catchCause((cause) => Effect.logWarning("sleep wake delivery failed", { cause, row: row.id })),
          ),
        { concurrency: 3, discard: true },
      )
      // Fired-but-undelivered wakes keep the fast tick even while idle.
      yield* Idle.backgroundDelay(TICK, () => undelivered.length > 0)
    })

    // The catch sits inside the repeated effect on purpose: `Effect.repeat`
    // stops at the first failure or defect, so an outer catch would let one
    // bad tick (e.g. a transient sqlite error) kill delivery forever and leave
    // fired triggers undelivered. Caught per iteration, the loop outlives it.
    // Supervised on top: even a total loop death restarts instead of silently
    // stranding terminal triggers with undelivered wakes.
    yield* Effect.forkScoped(
      SupervisedLoop.supervise(
        "sleep delivery",
        flush().pipe(
          Effect.catchCause((cause) => Effect.logError("sleep delivery tick failed", { cause })),
          Effect.delay(Duration.seconds(3)),
          Effect.repeat(Schedule.spaced(TICK)),
          Effect.ignore,
        ),
      ),
    )

    return Service.of({ flush })
  }),
)

export { layer }

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [DatabaseNode.node, SessionStore.node, InstanceStore.node, SessionPrompt.node, SessionStatus.node, Config.node],
})

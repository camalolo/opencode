export * as TaskScheduler from "./scheduler"

import { Cause, Context, Duration, Effect, FiberSet, Layer, Schedule, Semaphore } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { Idle } from "@opencode-ai/core/idle"
import { ScheduledTask } from "@opencode-ai/core/task/task"
import { Task } from "@opencode-ai/schema/task"
import { SupervisedLoop } from "@/effect/supervised"
import { InstanceStore } from "@/project/instance-store"
import { SessionPrompt } from "@/session/prompt"
import { MessageID } from "@/session/schema"
import { Session } from "@/session/session"

/** How often the scheduler scans for due tasks and pending runs. */
const TICK = "10 seconds"

/** Delivery concurrency cap: running sessions are expensive. */
const DELIVERY_CONCURRENCY = 4

/** Run-history pruning cadence. */
const PRUNE_EVERY_MS = 60 * 60 * 1000

const errorText = (cause: Cause.Cause<unknown>) => {
  const squashed = Cause.squash(cause)
  return squashed instanceof Error ? squashed.message : String(squashed)
}

const sessionTitle = (task: ScheduledTask.Info, run: ScheduledTask.Run) =>
  `${task.name} - ${new Date(run.scheduledAt).toISOString()}`

type Outcome = {
  readonly status: "completed" | "cancelled" | "failed"
  readonly error?: string
  readonly reason?: Task.RunReason
}

export interface Interface {
  /** Drains due tasks and pending runs now instead of waiting for the next tick. */
  readonly flush: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/TaskScheduler") {}

/**
 * Global scheduler for durable scheduled tasks. Every mutation is a row-level
 * claim in sqlite (`session_sleep` convention), so several concurrent
 * schedulers are safe: whichever process wins a slot or a pending run delivers
 * it, and the others skip. Delivery creates a fresh unattended v1 session per
 * run and awaits the prompt turn, whose assistant outcome decides the verdict.
 */
const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const events = yield* EventV2.Service
    const instances = yield* InstanceStore.Service
    const sessions = yield* Session.Service
    const prompt = yield* SessionPrompt.Service

    const publish = Effect.fn("TaskScheduler.publish")(function* (task: ScheduledTask.Info, run: ScheduledTask.Run) {
      yield* events.publish(Task.Event.RunUpdated, { run }, { location: { directory: task.directory } }).pipe(
        Effect.catchCause((cause) => Effect.logWarning("task run event publish failed", { cause, run: run.id })),
      )
    })

    const finalize = Effect.fn("TaskScheduler.finalize")(function* (
      task: ScheduledTask.Info,
      run: ScheduledTask.Run,
      status: Exclude<Task.RunStatus, "pending" | "running">,
      error?: string,
      reason?: Task.RunReason,
    ) {
      const finished = yield* ScheduledTask.finishRun(db, run.id, status, error, reason)
      if (!finished) return
      yield* publish(task, finished)
    })

    /** One run: create session, admit prompt, await the turn. */
    const runTask = Effect.fn("TaskScheduler.runTask")(function* (task: ScheduledTask.Info, run: ScheduledTask.Run) {
      return yield* instances.provide(
        { directory: task.directory },
        Effect.gen(function* () {
          const info = yield* sessions.create({
            ...(task.agent === undefined ? {} : { agent: task.agent }),
            ...(task.model === undefined ? {} : { model: task.model }),
            title: sessionTitle(task, run),
            unattended: true,
          })
          yield* ScheduledTask.attachSession(db, run.id, info.id)
          return yield* prompt.prompt({
            sessionID: info.id,
            messageID: MessageID.make(`msg_task_${run.id}`),
            ...(task.agent === undefined ? {} : { agent: task.agent }),
            ...(task.model === undefined
              ? {}
              : { model: { providerID: task.model.providerID, modelID: task.model.id } }),
            ...(task.model?.variant === undefined ? {} : { variant: task.model.variant }),
            parts: [{ type: "text", text: task.prompt }],
          })
        }),
      )
    })

    const deliver = Effect.fn("TaskScheduler.deliver")(function* (task: ScheduledTask.Info, run: ScheduledTask.Run) {
      if (!(yield* ScheduledTask.startRun(db, run.id))) return
      yield* publish(task, { ...run, status: "running", timeStarted: Date.now() })
      const outcome = yield* runTask(task, run).pipe(
        Effect.matchCauseEffect({
          onSuccess: (result): Effect.Effect<Outcome> =>
            Effect.succeed(
              result.info.role !== "assistant" || result.info.error?.name === "MessageAbortedError"
                ? { status: "cancelled" as const, reason: "cancelled" as const }
                : { status: "completed" as const },
            ),
          onFailure: (cause): Effect.Effect<Outcome> =>
            Effect.succeed(
              Cause.hasInterruptsOnly(cause)
                ? { status: "cancelled" as const, reason: "cancelled" as const }
                : { status: "failed" as const, error: errorText(cause), reason: "error" as const },
            ),
        }),
      )
      yield* finalize(task, run, outcome.status, outcome.error, outcome.reason)
    })

    let lastPruneAt = 0
    const deliveries = yield* FiberSet.make<void>()
    const deliverySlots = Semaphore.makeUnsafe(DELIVERY_CONCURRENCY)
    // Runs already dispatched this epoch: pending rows stay visible until a
    // delivery claims them, so the set prevents re-forking the same run every
    // tick. Entries clear on fiber exit, letting pre-claim failures retry.
    const dispatched = new Set<Task.RunID>()

    const tick = Effect.fn("TaskScheduler.tick")(function* () {
      const now = Date.now()

      const claimed = yield* ScheduledTask.claimDue(db, now)
      for (const entry of claimed) yield* publish(entry.task, entry.run)

      // Pending rows include this tick's claims, manual triggers, and runs
      // whose earlier delivery attempt failed before claiming. Deliveries fork
      // into the background: a wedged run must not starve the watchdog below
      // or hold later deliveries hostage.
      const pending = yield* ScheduledTask.pendingRuns(db)
      for (const entry of pending) {
        if (dispatched.has(entry.run.id)) continue
        dispatched.add(entry.run.id)
        yield* FiberSet.run(
          deliveries,
          deliverySlots.withPermit(
            deliver(entry.task, entry.run).pipe(
              Effect.catchCause((cause) =>
                Effect.logError("task delivery failed", { cause, run: entry.run.id, task: entry.task.id }),
              ),
              Effect.ensuring(Effect.sync(() => dispatched.delete(entry.run.id))),
            ),
          ),
        )
      }

      // Timeout watchdog: terminal verdict first (the delivery fiber cannot
      // overwrite it), then interrupt the drain that is still running.
      const overdue = yield* ScheduledTask.overdueRuns(db, Date.now())
      for (const entry of overdue) {
        const timeout = entry.task.runTimeoutMs
        yield* finalize(
          entry.task,
          entry.run,
          "failed",
          timeout === undefined ? "run timed out" : `run exceeded its ${timeout}ms timeout`,
          "timeout",
        )
        if (entry.run.sessionID !== undefined)
          yield* instances.provide({ directory: entry.task.directory }, prompt.cancel(entry.run.sessionID))
      }

      // Claims, pending runs, and overdue runs keep the fast tick even while
      // idle; scheduled future runs may stretch by one idle pace.
      yield* Idle.backgroundDelay(TICK, () => claimed.length + pending.length + overdue.length > 0)

      if (now - lastPruneAt >= PRUNE_EVERY_MS) {
        lastPruneAt = now
        const tasks = yield* ScheduledTask.all(db)
        for (const task of tasks) yield* ScheduledTask.pruneRuns(db, task.id, task.retainRuns ?? 20)
      }
    })

    // Runs owned by a dead process cannot finish on their own; fail them so
    // history stays truthful and the skip policy cannot wedge on a ghost.
    const abandoned = yield* ScheduledTask.failRunning(db, "interrupted: scheduler process exited before the run finished")
    if (abandoned.length > 0)
      yield* Effect.logWarning("failed scheduled task runs left by a previous process", {
        runs: abandoned.length,
      })

    yield* Effect.forkScoped(
      SupervisedLoop.supervise(
        "task scheduler",
        tick().pipe(
          Effect.catchCause((cause) => Effect.logError("task scheduler tick failed", { cause })),
          Effect.delay(Duration.seconds(3)),
          Effect.repeat(Schedule.spaced(TICK)),
          Effect.ignore,
        ),
      ),
    )

    return Service.of({ flush: tick })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, EventV2.node, InstanceStore.node, Session.node, SessionPrompt.node],
})

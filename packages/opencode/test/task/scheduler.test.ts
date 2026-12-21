import { Database } from "@opencode-ai/core/database/database"
import { EventV2 } from "@opencode-ai/core/event"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ModelV2 } from "@opencode-ai/core/model"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ScheduledTask } from "@opencode-ai/core/task/task"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { Agent } from "@opencode-ai/schema/agent"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { InstanceStore } from "@/project/instance-store"
import { SessionPrompt } from "@/session/prompt"
import { MessageID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { TaskScheduler } from "@/task/scheduler"
import { pollWithTimeout, testEffect } from "../lib/effect"

const providerID = ProviderV2.ID.make("test")
const modelID = ModelV2.ID.make("test-model")
const directory = "/tmp/test"

const assistant = (sessionID: SessionID, aborted = false): SessionV1.WithParts => ({
  info: {
    id: MessageID.make("msg_task_reply"),
    sessionID,
    role: "assistant",
    parentID: MessageID.make("msg_parent"),
    mode: "build",
    agent: "build",
    path: { cwd: directory, root: directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    modelID,
    providerID,
    time: { created: 1, completed: 2 },
    finish: "stop",
    ...(aborted
      ? {
          error: {
            name: "MessageAbortedError",
            data: { message: "Aborted" },
          } as NonNullable<SessionV1.Assistant["error"]>,
        }
      : {}),
  },
  parts: [],
})

const makeHarness = (options?: {
  respond?: (input: SessionPrompt.PromptInput) => Effect.Effect<SessionV1.WithParts>
}) => {
  const creates: Array<Parameters<Session.Interface["create"]>[0]> = []
  const prompts: SessionPrompt.PromptInput[] = []
  const cancels: SessionID[] = []
  const provides: InstanceStore.LoadInput[] = []
  let sequence = 0

  const sessions = Layer.mock(Session.Service, {
    create: (input) =>
      Effect.sync(() => {
        creates.push(input)
        sequence += 1
        return {
          id: SessionID.make(`ses_task_${sequence}`),
          slug: `task-${sequence}`,
          projectID: ProjectV2.ID.make("prj_task"),
          directory,
          title: input?.title ?? "task",
          version: "test",
          agent: input?.agent,
          model: input?.model,
          unattended: input?.unattended,
          time: { created: 1, updated: 1 },
        } satisfies Session.Info
      }),
  })
  const prompt = Layer.mock(SessionPrompt.Service, {
    prompt: (input) =>
      Effect.gen(function* () {
        prompts.push(input)
        return yield* (options?.respond ? options.respond(input) : Effect.succeed(assistant(input.sessionID)))
      }),
    cancel: (sessionID) =>
      Effect.sync(() => {
        cancels.push(sessionID)
      }),
  })
  const instances = Layer.mock(InstanceStore.Service, {
    provide: <A, E, R>(input: InstanceStore.LoadInput, effect: Effect.Effect<A, E, R>) =>
      Effect.gen(function* () {
        provides.push(input)
        return yield* effect
      }),
  })

  const it = testEffect(
    LayerNode.compile(
      LayerNode.group([TaskScheduler.node, Database.node, EventV2.node]),
      [
        [InstanceStore.node, instances],
        [Session.node, sessions],
        [SessionPrompt.node, prompt],
      ] as const,
    ),
  )
  return { it, creates, prompts, cancels, provides }
}

const createTask = (
  db: Database.Interface["db"],
  overrides: Partial<Parameters<typeof ScheduledTask.insert>[1]> = {},
) =>
  ScheduledTask.insert(db, {
    directory,
    name: "nightly",
    cron: "0 3 * * *",
    prompt: "summarize the inbox",
    enabled: false,
    agent: Agent.ID.make("build"),
    model: { id: modelID, providerID },
    ...overrides,
  })

const harness = makeHarness()

harness.it.live(
  "delivers a pending run through an unattended v1 session and prompt",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const variant = ModelV2.VariantID.make("high")
      const task = yield* createTask(db, { model: { id: modelID, providerID, variant } })
      const scheduledAt = 1_700_000_000_000
      const run = yield* ScheduledTask.insertRun(db, { task, scheduledAt })
      const scheduler = yield* TaskScheduler.Service

      yield* scheduler.flush()
      const finished = yield* pollWithTimeout(
        Effect.gen(function* () {
          const rows = yield* ScheduledTask.runsForTask(db, task.id)
          const current = rows.find((row) => row.id === run.id)
          return current?.status === "completed" ? current : undefined
        }),
        "scheduled run never completed",
      )

      expect(finished.reason).toBeUndefined()
      expect(finished.timeCompleted).toBeDefined()
      expect(finished.sessionID).toBe(SessionID.make("ses_task_1"))
      expect(harness.creates).toHaveLength(1)
      expect(harness.creates[0]).toMatchObject({
        title: `nightly - ${new Date(scheduledAt).toISOString()}`,
        agent: "build",
        model: { id: modelID, providerID, variant },
        unattended: true,
      })
      expect(harness.prompts).toHaveLength(1)
      expect(harness.prompts[0]).toMatchObject({
        sessionID: SessionID.make("ses_task_1"),
        messageID: MessageID.make(`msg_task_${run.id}`),
        agent: "build",
        model: { providerID, modelID },
        variant,
        parts: [{ type: "text", text: "summarize the inbox" }],
      })
      expect(harness.provides).toEqual([{ directory }])
    }),
  30_000,
)

const aborted = makeHarness({ respond: (input) => Effect.succeed(assistant(input.sessionID, true)) })

aborted.it.live(
  "marks an aborted assistant turn as cancelled",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const task = yield* createTask(db, { name: "cancelled" })
      const run = yield* ScheduledTask.insertRun(db, { task, scheduledAt: Date.now() })
      const scheduler = yield* TaskScheduler.Service

      yield* scheduler.flush()
      const finished = yield* pollWithTimeout(
        Effect.gen(function* () {
          const rows = yield* ScheduledTask.runsForTask(db, task.id)
          const current = rows.find((row) => row.id === run.id)
          return current?.status === "cancelled" ? current : undefined
        }),
        "scheduled run never became cancelled",
      )

      expect(finished.reason).toBe("cancelled")
      expect(aborted.cancels).toEqual([])
    }),
  30_000,
)

const overdue = makeHarness()

overdue.it.live(
  "fails an overdue run and cancels its session through the instance",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const task = yield* createTask(db, { name: "timeout", runTimeoutMs: 0 })
      const run = yield* ScheduledTask.insertRun(db, { task, scheduledAt: Date.now() })
      const sessionID = SessionID.make("ses_timeout")
      yield* ScheduledTask.startRun(db, run.id)
      yield* ScheduledTask.attachSession(db, run.id, sessionID)
      yield* Effect.sleep("5 millis")

      const scheduler = yield* TaskScheduler.Service
      yield* scheduler.flush()
      const finished = yield* pollWithTimeout(
        Effect.gen(function* () {
          const rows = yield* ScheduledTask.runsForTask(db, task.id)
          const current = rows.find((row) => row.id === run.id)
          return current?.status === "failed" ? current : undefined
        }),
        "overdue run never failed",
      )

      expect(finished.reason).toBe("timeout")
      expect(finished.error).toContain("timeout")
      expect(overdue.cancels).toEqual([sessionID])
      expect(overdue.provides).toEqual([{ directory }])
    }),
  30_000,
)

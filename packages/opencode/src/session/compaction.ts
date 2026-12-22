import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { AbortedError, SessionV1 } from "@opencode-ai/core/v1/session"
import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { Session } from "./session"
import { SessionID, MessageID, PartID } from "./schema"
import { Provider } from "@/provider/provider"
import { MessageV2 } from "./message-v2"
import { Token } from "@/util/token"
import { SessionProcessor } from "./processor"
import { Agent } from "@/agent/agent"
import { Plugin } from "@/plugin"
import { Config } from "@/config/config"
import { NotFoundError } from "@/util/error"
import { Database } from "@opencode-ai/core/database/database"

import { Effect, Layer, Context, Stream } from "effect"
import { InstanceState } from "@/effect/instance-state"
import { isOverflow as overflow, usable } from "./overflow"
import { serviceUse } from "@opencode-ai/core/effect/service-use"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { buildPrompt, SUMMARY_SYSTEM } from "@opencode-ai/core/session/compaction"
import { SessionCompactionEvent } from "@opencode-ai/schema/session-compaction-event"
import { LLMEvent } from "@opencode-ai/llm"
import { LLM } from "@/session/llm"
import { ProviderTransform } from "@/provider/transform"

export const Event = SessionCompactionEvent

export const PRUNE_MINIMUM = 20_000
export const PRUNE_PROTECT = 40_000
const TOOL_OUTPUT_MAX_CHARS = 2_000
const PRUNE_PROTECTED_TOOLS = ["skill"]
const MIN_PRESERVE_RECENT_TOKENS = 2_000
const MAX_PRESERVE_RECENT_TOKENS = 15_000
const SUMMARY_OUTPUT_TOKENS = 4_096
const SUMMARY_NUDGE = `Your previous reply did not follow the summary format. Respond again with only the summary Markdown, starting with "## Objective". Do not continue the conversation and do not reproduce its transcript markers such as "[User]:", "[Assistant tool call]:" or "[Tool result]:".`
const SUMMARY_STATE_NUDGE = `Your previous summary reported unresolved work under "### Active" or "### Blocked" but proposed no "## Next Move". Respond again with only the summary Markdown in the same template: address every unresolved item in Next Move, or state there why it cannot proceed.`
type Turn = {
  start: number
  end: number
  id: MessageID
}

type Tail = {
  start: number
  id: MessageID
}

type CompletedCompaction = {
  userIndex: number
  assistantIndex: number
  summary: string | undefined
}

const truncate = (value: string) =>
  value.length <= TOOL_OUTPUT_MAX_CHARS ? value : `${value.slice(0, TOOL_OUTPUT_MAX_CHARS)}\n[truncated]`

// Routing proxies prepend machine-generated failover notices ("⚠️ [routed: a
// (429) → b (200)]") to assistant content. The notice is not model output and
// llm-proxy strips it again when replaying history, so the summary template
// must judge the text underneath it. Format mirrors llm-proxy's BANNER_RE.
const LEADING_BANNER = /^(?:(?:⚠️ \[routed:|ℹ️ \[auto)[^\]]*\]\n\n)+/

const serialize = (message: SessionV1.WithParts) => {
  if (message.info.role === "user") {
    const text = message.parts
      .filter((part): part is SessionV1.TextPart => part.type === "text" && !part.ignored)
      .map((part) => part.text)
      .filter(Boolean)
      .join("\n")
    const files = message.parts.flatMap((part) =>
      part.type === "file" ? [`[Attached ${part.mime}: ${part.filename ?? "file"}]`] : [],
    )
    return [...(text ? [`[User]: ${text}`] : []), ...files].join("\n")
  }
  return message.parts
    .flatMap((part) => {
      if (part.type === "text") return part.text ? [`[Assistant]: ${part.text}`] : []
      // Reasoning is the bulk of a working session and reads like a plan to
      // continue; the summary is built from user turns, replies, and tools.
      if (part.type === "reasoning") return []
      if (part.type !== "tool") return []
      const call = `[Assistant tool call]: ${part.tool}(${JSON.stringify(part.state.input)})`
      if (part.state.status === "completed") {
        const attachments = (part.state.attachments ?? []).map(
          (item) => `[Attached ${item.mime}: ${item.filename ?? "file"}]`,
        )
        const output = part.state.time.compacted
          ? "[Old tool result content cleared]"
          : truncate([part.state.output, ...attachments].join("\n"))
        return [call, `[Tool result]: ${output}`]
      }
      if (part.state.status === "error") return [call, `[Tool error]: ${part.state.error}`]
      return [call]
    })
    .join("\n")
}

function summaryText(message: SessionV1.WithParts) {
  const text = message.parts
    .filter((part): part is SessionV1.TextPart => part.type === "text")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n\n")
    .trim()
  return text.replace(LEADING_BANNER, "").trim() || undefined
}

function summarySection(text: string, heading: string) {
  const lines = text.split("\n")
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start === -1) return ""
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (/^#{2,3}\s/.test(line)) break
    body.push(line)
  }
  return body.join("\n")
}

function summarySectionEmpty(text: string, heading: string) {
  return summarySection(text, heading)
    .split("\n")
    .every((line) => {
      const entry = line.replace(/^\s*(?:[-*]|\d+\.)\s*/, "").trim()
      return entry === "" || entry === "(none)"
    })
}

function completedCompactions(messages: SessionV1.WithParts[]) {
  const users = new Map<MessageID, number>()
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (!msg.parts.some((part) => part.type === "compaction")) continue
    users.set(msg.info.id, i)
  }

  return messages.flatMap((msg, assistantIndex): CompletedCompaction[] => {
    if (msg.info.role !== "assistant") return []
    if (!msg.info.summary || !msg.info.finish || msg.info.error) return []
    const userIndex = users.get(msg.info.parentID)
    if (userIndex === undefined) return []
    return [{ userIndex, assistantIndex, summary: summaryText(msg) }]
  })
}

function preserveRecentBudget(input: { cfg: ConfigV1.Info; model: Provider.Model }) {
  return (
    input.cfg.compaction?.preserve_recent_tokens ??
    Math.min(MAX_PRESERVE_RECENT_TOKENS, Math.max(MIN_PRESERVE_RECENT_TOKENS, Math.floor(usable(input) * 0.25)))
  )
}

function turns(messages: SessionV1.WithParts[]) {
  const result: Turn[] = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.info.role !== "user") continue
    if (msg.parts.some((part) => part.type === "compaction")) continue
    result.push({
      start: i,
      end: messages.length,
      id: msg.info.id,
    })
  }
  for (let i = 0; i < result.length - 1; i++) {
    result[i].end = result[i + 1].start
  }
  return result
}

function splitTurn(input: {
  messages: SessionV1.WithParts[]
  turn: Turn
  model: Provider.Model
  budget: number
  estimate: (input: { messages: SessionV1.WithParts[]; model: Provider.Model }) => Effect.Effect<number>
}) {
  return Effect.gen(function* () {
    if (input.budget <= 0) return undefined
    if (input.turn.end - input.turn.start <= 1) return undefined
    for (let start = input.turn.start + 1; start < input.turn.end; start++) {
      const size = yield* input.estimate({
        messages: input.messages.slice(start, input.turn.end),
        model: input.model,
      })
      if (size > input.budget) continue
      return {
        start,
        id: input.messages[start]!.info.id,
      } satisfies Tail
    }
    return undefined
  })
}

export interface Interface {
  readonly isOverflow: (input: {
    tokens: SessionV1.Assistant["tokens"]
    model: Provider.Model
    session?: Session.Info
  }) => Effect.Effect<boolean>
  readonly prune: (input: { sessionID: SessionID }) => Effect.Effect<void>
  readonly process: (input: {
    parentID: MessageID
    messages: SessionV1.WithParts[]
    sessionID: SessionID
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<"continue" | "stop">
  readonly create: (input: {
    sessionID: SessionID
    agent: string
    model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
    auto: boolean
    overflow?: boolean
  }) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionCompaction") {}

export const use = serviceUse(Service)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const session = yield* Session.Service
    const agents = yield* Agent.Service
    const plugin = yield* Plugin.Service
    const processors = yield* SessionProcessor.Service
    const provider = yield* Provider.Service
    const events = yield* EventV2Bridge.Service
    const flags = yield* RuntimeFlags.Service
    const llm = yield* LLM.Service
    const database = yield* Database.Service

    const isOverflow = Effect.fn("SessionCompaction.isOverflow")(function* (input: {
      tokens: SessionV1.Assistant["tokens"]
      model: Provider.Model
      session?: Session.Info
    }) {
      return overflow({
        cfg: yield* config.get(),
        tokens: input.tokens,
        model: input.model,
        session: input.session,
        outputTokenMax: flags.outputTokenMax,
      })
    })

    const estimate = Effect.fn("SessionCompaction.estimate")(function* (input: {
      messages: SessionV1.WithParts[]
      model: Provider.Model
    }) {
      const msgs = yield* MessageV2.toModelMessagesEffect(input.messages, input.model)
      return Token.estimate(JSON.stringify(msgs))
    })

    const select = Effect.fn("SessionCompaction.select")(function* (input: {
      messages: SessionV1.WithParts[]
      cfg: ConfigV1.Info
      model: Provider.Model
    }) {
      const limit = input.cfg.compaction?.tail_turns
      if (limit !== undefined && limit <= 0) return { head: input.messages, tail_start_id: undefined }
      const budget = preserveRecentBudget({ cfg: input.cfg, model: input.model })
      const all = turns(input.messages)
      if (!all.length) return { head: input.messages, tail_start_id: undefined }
      const recent = limit === undefined ? all : all.slice(-limit)

      let total = 0
      let keep: Tail | undefined
      for (let i = recent.length - 1; i >= 0; i--) {
        const turn = recent[i]!
        // estimate lazily so cost stays proportional to the retained tail, not the whole session
        const size = yield* estimate({
          messages: input.messages.slice(turn.start, turn.end),
          model: input.model,
        })
        if (total + size <= budget) {
          total += size
          keep = { start: turn.start, id: turn.id }
          continue
        }
        const remaining = budget - total
        const split = yield* splitTurn({
          messages: input.messages,
          turn,
          model: input.model,
          budget: remaining,
          estimate,
        })
        if (split) keep = split
        else if (!keep) {
          yield* Effect.logInfo("tail fallback", { budget, size, total })
        }
        break
      }

      if (!keep || keep.start === 0) return { head: input.messages, tail_start_id: undefined }
      return {
        head: input.messages.slice(0, keep.start),
        tail_start_id: keep.id,
      }
    })

    // goes backwards through parts until there are PRUNE_PROTECT tokens worth of tool
    // calls, then erases output of older tool calls to free context space
    const prune = Effect.fn("SessionCompaction.prune")(function* (input: { sessionID: SessionID }) {
      const cfg = yield* config.get()
      // Enabled by default; an explicit false opts out.
      if (cfg.compaction?.prune === false) return
      yield* Effect.logInfo("pruning")

      let total = 0
      let pruned = 0
      const toPrune: SessionV1.ToolPart[] = []
      let turns = 0
      let before: string | undefined

      // Page backwards and stop at the same boundary the whole-history walk
      // used (compacted part or summary), so a run after a prune that wrote
      // markers reads a tail page instead of the entire session.
      while (true) {
        const page = yield* MessageV2.page({ sessionID: input.sessionID, limit: 50, before }).pipe(
          Effect.provideService(Database.Service, database),
          Effect.catchIf(
            (error): error is NotFoundError => NotFoundError.isInstance(error),
            () => Effect.succeed(undefined),
          ),
        )
        if (!page) return
        if (page.items.length === 0) break

        let done = false
        for (let msgIndex = page.items.length - 1; msgIndex >= 0; msgIndex--) {
          const msg = page.items[msgIndex]
          if (!msg) continue
          if (msg.info.role === "user") turns++
          if (turns < 2) continue
          if (msg.info.role === "assistant" && msg.info.summary) {
            done = true
            break
          }
          for (let partIndex = msg.parts.length - 1; partIndex >= 0; partIndex--) {
            const part = msg.parts[partIndex]
            if (!part) continue
            if (part.type !== "tool") continue
            if (part.state.status !== "completed") continue
            if (PRUNE_PROTECTED_TOOLS.includes(part.tool)) continue
            if (part.state.time.compacted) {
              done = true
              break
            }
            const estimate = Token.estimate(part.state.output)
            total += estimate
            if (total <= PRUNE_PROTECT) continue
            pruned += estimate
            toPrune.push(part)
          }
          if (done) break
        }
        if (done) break
        if (!page.more || !page.cursor) break
        before = page.cursor
      }

      yield* Effect.logInfo("found", { pruned, total })
      if (pruned > PRUNE_MINIMUM) {
        for (const part of toPrune) {
          if (part.state.status === "completed") {
            part.state.time.compacted = Date.now()
            yield* session.updatePart(part)
          }
        }
        yield* Effect.logInfo("pruned", { count: toPrune.length })
      }
    })

    const processCompaction = Effect.fn("SessionCompaction.process")(function* (input: {
      parentID: MessageID
      messages: SessionV1.WithParts[]
      sessionID: SessionID
      auto: boolean
      overflow?: boolean
    }) {
      const parent = input.messages.findLast((m) => m.info.id === input.parentID)
      if (!parent || parent.info.role !== "user") {
        throw new Error(`Compaction parent must be a user message: ${input.parentID}`)
      }
      const userMessage = parent.info
      // Summarization is mechanical: never inherit the session's reasoning
      // variant. Auto-compaction used to carry it while manual compaction did
      // not, and the higher effort made the summarizer role-play the
      // transcript instead of writing the summary.
      const user: SessionV1.User = {
        ...userMessage,
        model: { providerID: userMessage.model.providerID, modelID: userMessage.model.modelID },
      }
      const compactionPart = parent.parts.find((part): part is SessionV1.CompactionPart => part.type === "compaction")
      if (!compactionPart) {
        throw new Error(`Compaction parent must own a compaction part: ${input.parentID}`)
      }

      let messages = input.messages
      let replay:
        | {
            info: SessionV1.User
            parts: SessionV1.Part[]
          }
        | undefined
      const newest = input.messages.at(-1)?.info.id === input.parentID ? input.messages.at(-2) : undefined
      // A request-boundary compaction runs after the next user prompt was
      // admitted but before it was answered; an overflow compaction runs before
      // any assistant output exists. In both cases the newest user turn is
      // replayed verbatim after the summary so the next provider turn answers
      // it. An assistant message means the turn is already in progress: the
      // retained tail carries that state forward instead.
      const pendingPrompt =
        input.auto && newest?.info.role === "user" && !newest.parts.some((part) => part.type === "compaction")
      if (pendingPrompt || input.overflow) {
        const idx = input.messages.findIndex((m) => m.info.id === input.parentID)
        for (let i = idx - 1; i >= 0; i--) {
          const msg = input.messages[i]
          if (msg.info.role === "user" && !msg.parts.some((p) => p.type === "compaction")) {
            replay = { info: msg.info, parts: msg.parts }
            messages = input.messages.slice(0, i)
            break
          }
        }
        const hasContent =
          replay && messages.some((m) => m.info.role === "user" && !m.parts.some((p) => p.type === "compaction"))
        if (!hasContent) {
          replay = undefined
          messages = input.messages
        }
      }

      const agent = yield* agents.get("compaction")
      const model = agent.model
        ? yield* provider.getModel(agent.model.providerID, agent.model.modelID).pipe(Effect.orDie)
        : yield* provider.getModel(userMessage.model.providerID, userMessage.model.modelID).pipe(Effect.orDie)
      const cfg = yield* config.get()
      const history = messages.at(-1)?.info.id === input.parentID ? messages.slice(0, -1) : messages
      const prior = completedCompactions(history)
      const hidden = new Set(prior.flatMap((item) => [item.userIndex, item.assistantIndex]))
      const previousSummary = prior.at(-1)?.summary
      const selected = yield* select({
        messages: history.filter((_, index) => !hidden.has(index)),
        cfg,
        model,
      })
      // Allow plugins to inject context or replace compaction prompt.
      const compacting = yield* plugin.trigger(
        "experimental.session.compacting",
        { sessionID: input.sessionID },
        { context: [], prompt: undefined },
      )
      const msgs = structuredClone(selected.head)
      yield* plugin.trigger("experimental.chat.messages.transform", {}, { messages: msgs })
      const conversationParts = msgs.map(serialize).filter(Boolean)
      const conversation = conversationParts.join("\n\n")
      const recent = (() => {
        if (!selected.tail_start_id) return undefined
        const index = history.findIndex((message) => message.info.id === selected.tail_start_id)
        if (index < 0) return undefined
        return history
          .slice(index)
          .map(serialize)
          .filter(Boolean)
          .join("\n\n")
      })()
      const window = usable({ cfg, model, outputTokenMax: flags.outputTokenMax })

      // When the serialized history itself exceeds the summarizer's window,
      // fold it forward in chunks (oldest first): each fold combines the
      // running summary with the next chunk, and the final processor call
      // folds the last chunk and reconciles against the retained tail.
      const foldPlan = (() => {
        if (compacting.prompt) return undefined
        const overhead = Token.estimate(buildPrompt({ previousSummary: "", context: [], recent }))
        const reserve =
          Math.min(ProviderTransform.maxOutputTokens(model, flags.outputTokenMax), SUMMARY_OUTPUT_TOKENS) +
          SUMMARY_OUTPUT_TOKENS
        const budget = window - overhead - reserve
        if (budget <= 0) return undefined
        const chunks: string[][] = []
        let current: string[] = []
        let total = 0
        for (const part of conversationParts) {
          const size = Token.estimate(part)
          if (current.length > 0 && total + size > budget) {
            chunks.push(current)
            current = []
            total = 0
          }
          current.push(part)
          total += size
        }
        if (current.length > 0) chunks.push(current)
        return chunks.length >= 2 ? chunks : undefined
      })()

      const foldStep = Effect.fn("SessionCompaction.foldStep")(function* (input: {
        sessionID: SessionID
        prompt: string
        user: SessionV1.User
        agent: Agent.Info
        model: Provider.Model
      }) {
        const chunks: string[] = []
        let failed = false
        const stream = llm.stream({
          user: input.user,
          sessionID: input.sessionID,
          model: input.model,
          agent: input.agent,
          system: [SUMMARY_SYSTEM],
          messages: [{ role: "user", content: input.prompt }],
          tools: {},
        })
        yield* Stream.runForEach(stream, (event) => {
          if (LLMEvent.is.providerError(event)) failed = true
          if (LLMEvent.is.textDelta(event)) chunks.push(event.text)
          return Effect.void
        }).pipe(Effect.catch(() => Effect.void))
        const text = chunks.join("")
        return !failed && text.trim() ? text : undefined
      })

      let foldedSummary: string | undefined
      if (foldPlan) {
        yield* Effect.logInfo("compaction folding oversized history", {
          "session.id": input.sessionID,
          chunks: foldPlan.length,
          window,
        })
        let running = previousSummary
        for (const chunk of foldPlan.slice(0, -1)) {
          running = yield* foldStep({
            sessionID: input.sessionID,
            prompt: buildPrompt({ previousSummary: running, context: [chunk.join("\n\n")] }),
            user,
            agent,
            model,
          })
          if (!running) break
        }
        if (!running) {
          yield* Effect.logInfo("compaction fold failed", { "session.id": input.sessionID })
        } else {
          foldedSummary = running
        }
      }

      const nextPrompt =
        compacting.prompt ??
        [
          foldedSummary
            ? buildPrompt({
                previousSummary: foldedSummary,
                context: [foldPlan!.at(-1)!.join("\n\n")],
                recent,
              })
            : buildPrompt({
                previousSummary,
                context: [conversation],
                recent,
              }),
          ...compacting.context,
        ]
          .filter(Boolean)
          .join("\n\n")
      const ctx = yield* InstanceState.context
      // A summary that does not open with a template section is not usable as
      // the compacted history: models sometimes continue the serialized
      // conversation ("Continuing the wiring — ..." plus replayed tool calls)
      // instead of answering the prompt.
      const summaryIssue = (message: SessionV1.Assistant) =>
        Effect.gen(function* () {
          const parts = yield* MessageV2.parts(message.id).pipe(Effect.provideService(Database.Service, database))
          const text = summaryText({ info: message, parts }) ?? ""
          const first = text.split("\n").find((line) => line.trim())
          if (!first?.trim().startsWith("## ")) return SUMMARY_NUDGE
          const unresolved = !summarySectionEmpty(text, "### Active") || !summarySectionEmpty(text, "### Blocked")
          if (unresolved && summarySectionEmpty(text, "## Next Move")) return SUMMARY_STATE_NUDGE
          return undefined
        })
      const attempt = Effect.fn("SessionCompaction.summary")(function* (nudge?: string) {
        const msg: SessionV1.Assistant = {
          id: MessageID.ascending(),
          role: "assistant",
          parentID: input.parentID,
          sessionID: input.sessionID,
          mode: "compaction",
          agent: "compaction",
          summary: true,
          path: {
            cwd: ctx.directory,
            root: ctx.worktree,
          },
          cost: 0,
          tokens: {
            output: 0,
            input: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          modelID: model.id,
          providerID: model.providerID,
          time: {
            created: Date.now(),
          },
        }
        yield* session.updateMessage(msg)
        const processor = yield* processors.create({
          assistantMessage: msg,
          sessionID: input.sessionID,
          model,
        })
        const result = yield* processor.process({
          user,
          agent,
          sessionID: input.sessionID,
          tools: {},
          system: [SUMMARY_SYSTEM],
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: [
                    nextPrompt,
                    ...(nudge ? [nudge] : []),
                    ...(compacting.prompt ? ["The following is the conversation history:", conversation] : []),
                  ]
                    .filter(Boolean)
                    .join("\n\n"),
                },
              ],
            },
          ],
          model,
        })
        return { message: processor.message, result }
      })

      let summary = yield* attempt()
      // A plugin-provided prompt owns its own output format; only the built-in
      // template can be checked.
      const issue =
        !compacting.prompt && !summary.message.error && summary.result !== "compact"
          ? yield* summaryIssue(summary.message)
          : undefined
      if (issue) {
        yield* Effect.logInfo("compaction summary did not satisfy the summary contract; retrying", {
          "session.id": input.sessionID,
          reason: issue === SUMMARY_NUDGE ? "template" : "work-state",
        })
        // Replace the reply instead of keeping it: a transcript replay must not
        // become the history other messages (and future compactions) anchor on.
        yield* session.removeMessage({ sessionID: input.sessionID, messageID: summary.message.id })
        summary = yield* attempt(issue)
        if (
          !summary.message.error &&
          summary.result !== "compact" &&
          (yield* summaryIssue(summary.message))
        ) {
          summary.message.error = new SessionV1.APIError({
            message: "Compaction summary did not match the required template",
            isRetryable: false,
          }).toObject()
          summary.message.finish = "error"
          yield* session.updateMessage(summary.message)
          return "stop"
        }
      }
      const assistantMessage = summary.message
      const result = summary.result

      if (result === "compact") {
        assistantMessage.error = new SessionV1.ContextOverflowError({
          message: replay
            ? "Conversation history too large to compact - exceeds model context limit"
            : "Session too large to compact - context exceeds model limit even after stripping media",
        }).toObject()
        assistantMessage.finish = "error"
        yield* session.updateMessage(assistantMessage)
        return "stop"
      }

      if (compactionPart && selected.tail_start_id && compactionPart.tail_start_id !== selected.tail_start_id) {
        yield* session.updatePart({
          ...compactionPart,
          tail_start_id: selected.tail_start_id,
        })
      }

      // Auto-compaction only resumes a turn that still has work in flight. A
      // completed answer must stay completed, and a pending user prompt is
      // replayed above instead of being replaced by a synthetic continuation.
      const inProgress =
        newest?.info.role === "assistant" &&
        (!newest.info.finish ||
          ["tool-calls", "unknown", "repetition"].includes(newest.info.finish) ||
          newest.parts.some(
            (part) =>
              part.type === "tool" && !part.metadata?.providerExecuted && !MessageV2.isOrphanedInterruptedTool(part),
          ))

      if (result === "continue" && input.auto) {
        if (replay) {
          const original = replay.info
          const replayMsg = yield* session.updateMessage({
            id: MessageID.ascending(),
            role: "user",
            sessionID: input.sessionID,
            time: { created: Date.now() },
            agent: original.agent,
            model: original.model,
            format: original.format,
            tools: original.tools,
            system: original.system,
          })
          for (const part of replay.parts) {
            if (part.type === "compaction") continue
            // Media is only stripped for overflow recovery; a pending prompt is
            // replayed intact so the next turn still sees its attachments.
            const replayPart =
              input.overflow && part.type === "file" && MessageV2.isMedia(part.mime)
                ? { type: "text" as const, text: `[Attached ${part.mime}: ${part.filename ?? "file"}]` }
                : part
            yield* session.updatePart({
              ...replayPart,
              id: PartID.ascending(),
              messageID: replayMsg.id,
              sessionID: input.sessionID,
            })
          }
          // The replay copy supersedes an unanswered prompt: delete the original
          // so it moves after the summary instead of appearing twice. A prompt
          // kept for overflow recovery can already own assistant messages, so
          // only the request-boundary case removes it.
          if (pendingPrompt) {
            yield* session.removeMessage({ sessionID: input.sessionID, messageID: original.id })
          }
        }

        if (!replay && (input.overflow || inProgress)) {
          const info = yield* provider.getProvider(userMessage.model.providerID)
          if (
            (yield* plugin.trigger(
              "experimental.compaction.autocontinue",
              {
                sessionID: input.sessionID,
                agent: userMessage.agent,
                model: yield* provider
                  .getModel(userMessage.model.providerID, userMessage.model.modelID)
                  .pipe(Effect.orDie),
                provider: {
                  source: info.source,
                  info,
                  options: info.options,
                },
                message: userMessage,
                overflow: input.overflow === true,
              },
              { enabled: true },
            )).enabled
          ) {
            const continueMsg = yield* session.updateMessage({
              id: MessageID.ascending(),
              role: "user",
              sessionID: input.sessionID,
              time: { created: Date.now() },
              agent: userMessage.agent,
              model: userMessage.model,
            })
            const text =
              (input.overflow
                ? "The previous request exceeded the provider's size limit due to large media attachments. The conversation was compacted and media files were removed from context. If the user was asking about attached images or files, explain that the attachments were too large to process and suggest they try again with smaller or fewer files.\n\n"
                : "") +
              "The conversation was compacted and the summary above captures the objective, work state, and next steps. Continue the task now: take the next concrete step from the summary's Next Move using tools — do not repeat or rewrite the summary. Its Work State is the source of truth: do not repeat reads, searches, or tests it records as Completed. Only stop to ask the user if you are genuinely blocked."
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: continueMsg.id,
              sessionID: input.sessionID,
              type: "text",
              // Internal marker for auto-compaction followups so provider plugins
              // can distinguish them from manual post-compaction user prompts.
              // This is not a stable plugin contract and may change or disappear.
              metadata: { compaction_continue: true },
              synthetic: true,
              text,
              time: {
                start: Date.now(),
                end: Date.now(),
              },
            })
          }
        }
      }

      if (assistantMessage.error) {
        if (AbortedError.isInstance(assistantMessage.error)) {
          yield* rollback(input.sessionID, input.parentID)
        }
        return "stop"
      }
      if (result === "continue") {
        yield* events.publish(Event.Compacted, { sessionID: input.sessionID })
      }
      return result
    })

    const create = Effect.fn("SessionCompaction.create")(function* (input: {
      sessionID: SessionID
      agent: string
      model: { providerID: ProviderV2.ID; modelID: ModelV2.ID }
      auto: boolean
      overflow?: boolean
    }) {
      const msg = yield* session.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        model: input.model,
        sessionID: input.sessionID,
        agent: input.agent,
        time: { created: Date.now() },
      })
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "compaction",
        auto: input.auto,
        overflow: input.overflow,
      })
    })

    // An aborted compaction must not leave its marker pending: the next drain
    // would re-run it against whichever user prompt arrives first, attaching the
    // summary to that prompt and swallowing it. Runs in the interrupt handler, so
    // it also covers aborts that land before or during the summary stream.
    const rollback = Effect.fn("SessionCompaction.rollback")(function* (sessionID: SessionID, parentID: MessageID) {
      const msgs = yield* session
        .messages({ sessionID })
        .pipe(
          Effect.catchIf(
            (error): error is NotFoundError => NotFoundError.isInstance(error),
            () => Effect.succeed(undefined),
          ),
        )
      if (!msgs) return
      for (const msg of msgs) {
        if (msg.info.role === "assistant" && msg.info.summary && msg.info.parentID === parentID) {
          yield* session.removeMessage({ sessionID, messageID: msg.info.id })
        }
      }
      yield* session.removeMessage({ sessionID, messageID: parentID })
    })

    return Service.of({
      isOverflow,
      prune,
      process: (input) =>
        processCompaction(input).pipe(Effect.onInterrupt(() => rollback(input.sessionID, input.parentID))),
      create,
    })
  }),
)

export const node = LayerNode.make({
  service: Service,
  layer: layer,
  deps: [
    Config.node,
    Session.node,
    Agent.node,
    Plugin.node,
    SessionProcessor.node,
    Provider.node,
    EventV2Bridge.node,
    RuntimeFlags.node,
    LLM.node,
    Database.node,
  ],
})

export * as SessionCompaction from "./compaction"

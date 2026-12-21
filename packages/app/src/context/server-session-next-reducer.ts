import type { V2SessionReduction } from "./server-session-v2-reducer"

type Json = Readonly<Record<string, unknown>>

export type NextSessionEventType = `session.next.${string}`

export type NextSessionEvent = {
  readonly id?: string
  readonly type: NextSessionEventType
  readonly created?: number
  readonly metadata?: Json
  readonly location?: { readonly directory?: string; readonly workspaceID?: string; readonly [key: string]: unknown }
  readonly data: Json
}

type Time = { created: number; completed?: number }

type TextContent = { type: "text"; id: string; text: string }

type ReasoningContent = {
  type: "reasoning"
  id: string
  text: string
  providerMetadata?: unknown
  time?: Time
}

type ToolState =
  | { status: "streaming"; input: string }
  | { status: "pending"; input: string }
  | { status: "running"; input: Json; structured: Json; content: unknown[] }
  | {
      status: "completed"
      input: Json
      content: unknown[]
      outputPaths?: string[]
      structured: Json
      result?: unknown
    }
  | {
      status: "error"
      input: Json
      content: unknown[]
      structured: Json
      error: { type: string; message: string }
      result?: unknown
    }

type ToolContent = {
  type: "tool"
  id: string
  name: string
  provider?: { executed: boolean; metadata?: unknown; resultMetadata?: unknown }
  state: ToolState
  time: { created: number; ran?: number; completed?: number }
}

type AssistantContent = TextContent | ReasoningContent | ToolContent

type AssistantMessage = {
  id: string
  type: "assistant"
  metadata?: Json
  agent: string
  model: unknown
  content: AssistantContent[]
  snapshot?: { start?: string; end?: string; files?: string[] }
  finish?: string
  cost?: number
  tokens?: unknown
  error?: { type: string; message: string }
  time: Time
}

type UserMessage = {
  id: string
  type: "user"
  metadata?: Json
  text: string
  files?: unknown[]
  agents?: unknown[]
  time: { created: number }
}

type SyntheticMessage = {
  id: string
  type: "synthetic"
  metadata?: Json
  sessionID: string
  text: string
  time: { created: number }
}

type SystemMessage = {
  id: string
  type: "system"
  metadata?: Json
  text: string
  time: { created: number }
}

type AgentSwitchedMessage = {
  id: string
  type: "agent-switched"
  metadata?: Json
  agent: string
  time: { created: number }
}

type ModelSwitchedMessage = {
  id: string
  type: "model-switched"
  metadata?: Json
  model: unknown
  time: { created: number }
}

type ShellMessage = {
  id: string
  type: "shell"
  metadata?: Json
  callID: string
  command: string
  output: string
  time: Time
}

type CompactionMessage = {
  id: string
  type: "compaction"
  metadata?: Json
  reason: "auto" | "manual"
  summary: string
  recent: string
  time: { created: number }
}

export type NextMessage =
  | AssistantMessage
  | UserMessage
  | SyntheticMessage
  | SystemMessage
  | AgentSwitchedMessage
  | ModelSwitchedMessage
  | ShellMessage
  | CompactionMessage

type ToolProvider = { executed: boolean; metadata?: unknown; resultMetadata?: unknown }

const str = (value: unknown) => (typeof value === "string" ? value : "")

const record = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {}

const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : [])

export function sessionEventTimestamp(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return Date.now()
}

function provider(value: unknown, previous?: ToolProvider): ToolProvider {
  const current = record(value)
  return {
    executed: current.executed === true || previous?.executed === true,
    metadata: previous?.metadata,
    resultMetadata: current.metadata,
  }
}

function error(value: unknown) {
  const current = record(value)
  return { type: str(current.type) || "unknown", message: str(current.message) }
}

export function createNextSessionReducer() {
  const reduce = (source: readonly NextMessage[], event: NextSessionEvent): V2SessionReduction | undefined => {
    const data = event.data
    if (typeof data.sessionID !== "string") return
    const sessionID = data.sessionID
    const created = event.created ?? sessionEventTimestamp(data.timestamp)
    const result = (messages: readonly NextMessage[], touched: string[] = []): V2SessionReduction => ({
      sessionID,
      messages: messages as unknown as V2SessionReduction["messages"],
      touched,
    })
    const metadata = event.metadata ? { metadata: event.metadata } : {}
    const append = (message: NextMessage) =>
      result(source.some((item) => item.id === message.id) ? source : [...source, message], [message.id])

    const updateAssistant = (id: string, recipe: (assistant: AssistantMessage) => AssistantMessage) => {
      const index = source.findIndex((message) => message.id === id && message.type === "assistant")
      if (index < 0) return result(source)
      const messages = [...source]
      messages[index] = recipe(messages[index] as AssistantMessage)
      return result(messages, [id])
    }

    const updateContent = (id: string, recipe: (content: AssistantContent[]) => AssistantContent[]) =>
      updateAssistant(id, (assistant) => ({ ...assistant, content: recipe(assistant.content) }))

    const updateText = (
      id: string,
      textID: string,
      recipe: (item: TextContent) => TextContent,
      fallback?: () => TextContent,
    ) =>
      updateContent(id, (content) => {
        const index = content.findLastIndex((item) => item.type === "text" && item.id === textID)
        if (index < 0) return fallback ? [...content, fallback()] : content
        const next = [...content]
        next[index] = recipe(content[index] as TextContent)
        return next
      })

    const updateReasoning = (
      id: string,
      reasoningID: string,
      recipe: (item: ReasoningContent) => ReasoningContent,
      fallback?: () => ReasoningContent,
    ) =>
      updateContent(id, (content) => {
        const index = content.findLastIndex((item) => item.type === "reasoning" && item.id === reasoningID)
        if (index < 0) return fallback ? [...content, fallback()] : content
        const next = [...content]
        next[index] = recipe(content[index] as ReasoningContent)
        return next
      })

    const updateTool = (id: string, callID: string, recipe: (tool: ToolContent) => ToolContent) =>
      updateContent(id, (content) =>
        content.map((item) => (item.type === "tool" && item.id === callID ? recipe(item) : item)),
      )

    switch (event.type) {
      case "session.next.agent.switched":
        return append({
          id: str(data.messageID),
          type: "agent-switched",
          ...metadata,
          agent: str(data.agent),
          time: { created },
        })
      case "session.next.model.switched":
        return append({
          id: str(data.messageID),
          type: "model-switched",
          ...metadata,
          model: data.model,
          time: { created },
        })
      case "session.next.prompted": {
        const prompt = record(data.prompt)
        return append({
          id: str(data.messageID),
          type: "user",
          ...metadata,
          text: str(prompt.text),
          ...(prompt.files === undefined ? {} : { files: list(prompt.files) }),
          ...(prompt.agents === undefined ? {} : { agents: list(prompt.agents) }),
          time: { created },
        })
      }
      case "session.next.context.updated":
        return append({
          id: str(data.messageID),
          type: "system",
          ...metadata,
          text: str(data.text),
          time: { created },
        })
      case "session.next.synthetic":
        return append({
          id: str(data.messageID),
          type: "synthetic",
          ...metadata,
          sessionID,
          text: str(data.text),
          time: { created },
        })
      case "session.next.shell.started":
        return append({
          id: str(data.messageID),
          type: "shell",
          ...metadata,
          callID: str(data.callID),
          command: str(data.command),
          output: "",
          time: { created },
        })
      case "session.next.shell.ended": {
        const index = source.findLastIndex(
          (message) => message.type === "shell" && message.callID === str(data.callID),
        )
        if (index < 0) return result(source)
        const messages = [...source]
        const shell = messages[index] as ShellMessage
        messages[index] = {
          ...shell,
          output: str(data.output),
          time: { ...shell.time, completed: created },
        }
        return result(messages, [shell.id])
      }
      case "session.next.step.started": {
        const assistantMessageID = str(data.assistantMessageID)
        const previous = source.findLast(
          (message): message is AssistantMessage => message.type === "assistant" && !message.time.completed,
        )
        const completed = previous && previous.id !== assistantMessageID ? previous.id : undefined
        const existing = source.find((message) => message.id === assistantMessageID)
        const snapshot = typeof data.snapshot === "string" ? data.snapshot : undefined
        const base = completed
          ? source.map((message) =>
              message.id === completed
                ? { ...(message as AssistantMessage), time: { ...(message as AssistantMessage).time, completed: created } }
                : message,
            )
          : [...source]
        if (existing?.type === "assistant") {
          const next = base.map((message) =>
            message.id === assistantMessageID
              ? {
                  ...(message as AssistantMessage),
                  agent: str(data.agent),
                  model: data.model,
                  snapshot: snapshot ? { ...(message as AssistantMessage).snapshot, start: snapshot } : (message as AssistantMessage).snapshot,
                  time: { ...(message as AssistantMessage).time, completed: undefined },
                }
              : message,
          )
          return result(next, completed ? [completed, assistantMessageID] : [assistantMessageID])
        }
        const assistant: AssistantMessage = {
          id: assistantMessageID,
          type: "assistant",
          ...metadata,
          agent: str(data.agent),
          model: data.model,
          content: [],
          ...(snapshot ? { snapshot: { start: snapshot } } : {}),
          time: { created },
        }
        return result([...base, assistant], completed ? [completed, assistantMessageID] : [assistantMessageID])
      }
      case "session.next.step.ended": {
        const snapshot = typeof data.snapshot === "string" ? data.snapshot : undefined
        const files = Array.isArray(data.files) ? list<string>(data.files) : undefined
        return updateAssistant(str(data.assistantMessageID), (assistant) => ({
          ...assistant,
          finish: str(data.finish),
          cost: typeof data.cost === "number" ? data.cost : assistant.cost,
          tokens: data.tokens ?? assistant.tokens,
          snapshot:
            snapshot || files
              ? { ...assistant.snapshot, end: snapshot, files }
              : assistant.snapshot,
          time: { ...assistant.time, completed: created },
        }))
      }
      case "session.next.step.failed":
        return updateAssistant(str(data.assistantMessageID), (assistant) => ({
          ...assistant,
          finish: "error",
          error: error(data.error),
          time: { ...assistant.time, completed: created },
        }))
      case "session.next.text.started":
        return updateContent(str(data.assistantMessageID), (content) => {
          const textID = str(data.textID)
          if (content.some((item) => item.type === "text" && item.id === textID)) return content
          return [...content, { type: "text", id: textID, text: "" }]
        })
      case "session.next.text.delta":
        return updateText(
          str(data.assistantMessageID),
          str(data.textID),
          (item) => ({ ...item, text: item.text + str(data.delta) }),
          () => ({ type: "text", id: str(data.textID), text: str(data.delta) }),
        )
      case "session.next.text.ended":
        return updateText(
          str(data.assistantMessageID),
          str(data.textID),
          (item) => ({ ...item, text: str(data.text) }),
          () => ({ type: "text", id: str(data.textID), text: str(data.text) }),
        )
      case "session.next.reasoning.started":
        return updateContent(str(data.assistantMessageID), (content) => {
          const reasoningID = str(data.reasoningID)
          if (content.some((item) => item.type === "reasoning" && item.id === reasoningID)) return content
          return [
            ...content,
            {
              type: "reasoning",
              id: reasoningID,
              text: "",
              ...(data.providerMetadata === undefined ? {} : { providerMetadata: data.providerMetadata }),
              time: { created },
            },
          ]
        })
      case "session.next.reasoning.delta":
        return updateReasoning(
          str(data.assistantMessageID),
          str(data.reasoningID),
          (item) => ({ ...item, text: item.text + str(data.delta) }),
          () => ({
            type: "reasoning",
            id: str(data.reasoningID),
            text: str(data.delta),
            time: { created },
          }),
        )
      case "session.next.reasoning.ended":
        return updateReasoning(
          str(data.assistantMessageID),
          str(data.reasoningID),
          (item) => ({
            ...item,
            text: str(data.text),
            ...(data.providerMetadata === undefined ? {} : { providerMetadata: data.providerMetadata }),
            time: { created: item.time?.created ?? created, completed: created },
          }),
          () => ({
            type: "reasoning",
            id: str(data.reasoningID),
            text: str(data.text),
            ...(data.providerMetadata === undefined ? {} : { providerMetadata: data.providerMetadata }),
            time: { created, completed: created },
          }),
        )
      case "session.next.tool.input.started":
        return updateContent(str(data.assistantMessageID), (content) => {
          const callID = str(data.callID)
          if (content.some((item) => item.type === "tool" && item.id === callID)) return content
          return [
            ...content,
            {
              type: "tool",
              id: callID,
              name: str(data.name),
              state: { status: "streaming", input: "" },
              time: { created },
            },
          ]
        })
      case "session.next.tool.input.delta":
        return updateTool(str(data.assistantMessageID), str(data.callID), (tool) =>
          tool.state.status === "streaming" || tool.state.status === "pending"
            ? { ...tool, state: { ...tool.state, input: tool.state.input + str(data.delta) } }
            : tool,
        )
      case "session.next.tool.input.ended":
        return updateTool(str(data.assistantMessageID), str(data.callID), (tool) =>
          tool.state.status === "streaming" || tool.state.status === "pending"
            ? { ...tool, state: { ...tool.state, input: str(data.text) } }
            : tool,
        )
      case "session.next.tool.called":
        return updateTool(str(data.assistantMessageID), str(data.callID), (tool) => ({
          ...tool,
          provider: provider(data.provider),
          time: { ...tool.time, ran: created },
          state: { status: "running", input: record(data.input), structured: {}, content: [] },
        }))
      case "session.next.tool.progress":
        return updateTool(str(data.assistantMessageID), str(data.callID), (tool) =>
          tool.state.status === "running"
            ? {
                ...tool,
                state: {
                  ...tool.state,
                  structured: record(data.structured),
                  content: list(data.content),
                },
              }
            : tool,
        )
      case "session.next.tool.success":
        return updateTool(str(data.assistantMessageID), str(data.callID), (tool) => {
          if (tool.state.status !== "running") return tool
          return {
            ...tool,
            provider: provider(data.provider, tool.provider),
            state: {
              status: "completed",
              input: tool.state.input,
              structured: record(data.structured),
              content: list(data.content),
              ...(Array.isArray(data.outputPaths) ? { outputPaths: list<string>(data.outputPaths) } : {}),
              result: data.result,
            },
            time: { ...tool.time, completed: created },
          }
        })
      case "session.next.tool.failed":
        return updateTool(str(data.assistantMessageID), str(data.callID), (tool) => {
          if (tool.state.status !== "running" && tool.state.status !== "streaming" && tool.state.status !== "pending")
            return tool
          return {
            ...tool,
            provider: provider(data.provider, tool.provider),
            state: {
              status: "error",
              error: error(data.error),
              input: typeof tool.state.input === "string" ? {} : tool.state.input,
              structured: tool.state.status === "running" ? tool.state.structured : {},
              content: tool.state.status === "running" ? tool.state.content : [],
              result: data.result,
            },
            time: { ...tool.time, completed: created },
          }
        })
      case "session.next.compaction.ended":
        return append({
          id: str(data.messageID),
          type: "compaction",
          ...metadata,
          reason: data.reason === "manual" ? "manual" : "auto",
          summary: str(data.text),
          recent: str(data.recent),
          time: { created },
        })
      default:
        return
    }
  }

  return { reduce }
}

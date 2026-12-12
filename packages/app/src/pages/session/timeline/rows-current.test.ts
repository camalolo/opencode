import { describe, expect, mock, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode-ai/client/promise"
import type { UserMessage } from "@opencode-ai/sdk/v2"
import { normalizeSessionMessages } from "@/utils/session-message"

mock.module("@opencode-ai/session-ui/message-part", () => ({
  renderable: () => true,
  groupParts: (refs: Array<{ messageID: string; part: { id: string } }>) =>
    refs.map((ref) => ({
      type: "part" as const,
      key: ref.part.id,
      ref: { messageID: ref.messageID, partID: ref.part.id },
    })),
}))

const { Timeline, TimelineRow } = await import("./rows")

describe("current session timeline rows", () => {
  test("derives turns and tagged rows from chronological current messages", () => {
    const source = [
      { id: "msg_1", type: "user", text: "first", time: { created: 1 } },
      {
        id: "msg_2",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "answer" }],
        time: { created: 2, completed: 3 },
      },
      { id: "msg_3", type: "user", text: "second", time: { created: 4 } },
      {
        id: "msg_4",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "reasoning", text: "working" }],
        time: { created: 5 },
      },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const messages = new Map(normalized.messages.map((message) => [message.id, message]))

    const result = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "busy",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )

    expect(result.activeMessageID).toBe("msg_3")
    expect(result.rows.map(TimelineRow.key)).toEqual([
      "user-message:msg_1",
      "assistant-part:msg_1:msg_2:text:0",
      "turn-gap:msg_3",
      "user-message:msg_3",
      "assistant-part:msg_3:msg_4:reasoning:0",
      "thinking:msg_3",
    ])
    const thinking = result.rows.find((row) => row._tag === "Thinking")
    if (thinking?._tag !== "Thinking") throw new Error("expected a thinking row")
    expect(thinking.phase).toBeUndefined()
  })

  test("keeps the thinking shim while the active turn's own output streams", () => {
    const source = [
      { id: "msg_user", type: "user", text: "go", time: { created: 1 } },
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "partial answer streaming" }],
        time: { created: 2 },
      },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const messages = new Map(normalized.messages.map((message) => [message.id, message]))

    const result = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "busy",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )

    expect(result.activeMessageID).toBe("msg_user")
    const thinking = result.rows.find((row) => row._tag === "Thinking")
    if (thinking?._tag !== "Thinking") throw new Error("expected a thinking row")
    expect(thinking.phase).toBeUndefined()
  })

  test("renders a current shell message as a standalone turn", () => {
    const source = [
      {
        id: "msg_shell",
        type: "shell",
        shellID: "shell_1",
        command: "pwd",
        status: "exited",
        exit: 0,
        output: { output: "/repo", cursor: 5, size: 5, truncated: false },
        time: { created: 1, completed: 2 },
      },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const messages = new Map(normalized.messages.map((message) => [message.id, message]))

    const result = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "idle",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )

    expect(result.activeMessageID).toBe("msg_shell")
    expect(result.rows.map(TimelineRow.key)).toEqual([
      "user-message:msg_shell",
      "assistant-part:msg_shell:msg_shell:tool",
    ])
  })

  test("keeps a projected parent missing from the source page before newer turns", () => {
    const source = [
      { id: "msg_user_1", type: "user", text: "first question", time: { created: 1 } },
      {
        id: "msg_assistant_1",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "first answer" }],
        time: { created: 2, completed: 3 },
      },
      { id: "msg_user_2", type: "user", text: "second question", time: { created: 4 } },
      {
        id: "msg_assistant_2",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "second answer" }],
        time: { created: 5, completed: 6 },
      },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const messages = new Map(normalized.messages.map((message) => [message.id, message]))

    const result = Timeline.constructSessionMessageRows(
      source.slice(1),
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "idle",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )

    expect(result.rows.map(TimelineRow.key)).toEqual([
      "user-message:msg_user_1",
      "assistant-part:msg_user_1:msg_assistant_1:text:0",
      "turn-gap:msg_user_2",
      "user-message:msg_user_2",
      "assistant-part:msg_user_2:msg_assistant_2:text:0",
    ])
  })

  test("renders an optimistic user turn and thinking before the protocol message arrives", () => {
    const source = [
      { id: "msg_z", type: "user", text: "existing", time: { created: 1 } },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const optimistic = {
      id: "msg_a",
      sessionID: "ses_1",
      role: "user" as const,
      time: { created: 2 },
      agent: "build",
      model: { modelID: "model", providerID: "provider" },
    }
    const result = Timeline.constructSessionMessageRows(
      source,
      (messageID) =>
        messageID === optimistic.id ? optimistic : normalized.messages.find((message) => message.id === messageID),
      () => [],
      true,
      "busy",
      true,
      [...normalized.messages.filter((message) => message.role === "user"), optimistic],
    )

    expect(result.activeMessageID).toBe(optimistic.id)
    expect(result.rows.map(TimelineRow.key)).toEqual([
      "user-message:msg_z",
      "turn-gap:msg_a",
      "user-message:msg_a",
      "thinking:msg_a",
    ])
    const thinking = result.rows.find((row) => row._tag === "Thinking")
    if (thinking?._tag !== "Thinking") throw new Error("expected a thinking row")
    expect(thinking.phase).toBeUndefined()
  })

  test("labels the composing shim as waiting for a tool still running in an earlier turn", () => {
    const source = [
      { id: "msg_user_1", type: "user", text: "build it", time: { created: 1 } },
      {
        id: "msg_assistant_1",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [
          {
            type: "tool",
            id: "tool_1",
            name: "bash",
            state: { status: "running", input: { command: "cargo build --release" }, metadata: {} },
            time: { created: 2 },
          },
        ],
        // Still executing: a live tool call belongs to an unfinished message.
        time: { created: 2 },
      },
      { id: "msg_user_2", type: "user", text: "trigger fired", time: { created: 4 } },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const messages = new Map(normalized.messages.map((message) => [message.id, message]))

    const result = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "busy",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )

    expect(result.activeMessageID).toBe("msg_user_2")
    expect(result.rows.map(TimelineRow.key)).toEqual([
      "user-message:msg_user_1",
      "assistant-part:msg_user_1:tool_1",
      "turn-gap:msg_user_2",
      "user-message:msg_user_2",
      "thinking:msg_user_2",
    ])
    const thinking = result.rows.find((row) => row._tag === "Thinking")
    if (thinking?._tag !== "Thinking") throw new Error("expected a thinking row")
    expect(thinking.phase).toBe("tool")
    expect(thinking.tool).toBe("bash")
  })

  test("ignores a running tool part left inside a completed message", () => {
    const source = [
      { id: "msg_user_1", type: "user", text: "build it", time: { created: 1 } },
      {
        id: "msg_assistant_1",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [
          {
            type: "tool",
            id: "tool_1",
            name: "bash",
            state: { status: "running", input: { command: "cargo build --release" }, metadata: {} },
            time: { created: 2 },
          },
        ],
        // A settled turn: a running part here is a stale frame, never live work.
        time: { created: 2, completed: 3 },
      },
      { id: "msg_user_2", type: "user", text: "trigger fired", time: { created: 4 } },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const messages = new Map(normalized.messages.map((message) => [message.id, message]))

    const result = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "busy",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )

    expect(result.activeMessageID).toBe("msg_user_2")
    const thinking = result.rows.find((row) => row._tag === "Thinking")
    if (thinking?._tag !== "Thinking") throw new Error("expected a thinking row")
    expect(thinking.phase).not.toBe("tool")
    expect(thinking.tool).toBeUndefined()
  })

  test("labels the composing shim as queued while an earlier turn still streams", () => {
    const source = [
      { id: "msg_user_1", type: "user", text: "go", time: { created: 1 } },
      {
        id: "msg_assistant_1",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "working on it" }],
        time: { created: 2 },
      },
      { id: "msg_user_2", type: "user", text: "steer", time: { created: 4 } },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const messages = new Map(normalized.messages.map((message) => [message.id, message]))

    const result = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "busy",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )

    expect(result.activeMessageID).toBe("msg_user_2")
    const thinking = result.rows.find((row) => row._tag === "Thinking")
    if (thinking?._tag !== "Thinking") throw new Error("expected a thinking row")
    expect(thinking.phase).toBe("queued")
  })

  test("labels the composing shim as between steps when output is visible and nothing streams", () => {
    const source = [
      { id: "msg_user", type: "user", text: "go", time: { created: 1 } },
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "step one done" }],
        time: { created: 2, completed: 3 },
      },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const messages = new Map(normalized.messages.map((message) => [message.id, message]))

    const result = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "busy",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )

    expect(result.activeMessageID).toBe("msg_user")
    const thinking = result.rows.find((row) => row._tag === "Thinking")
    if (thinking?._tag !== "Thinking") throw new Error("expected a thinking row")
    expect(thinking.phase).toBe("between")
  })

  test("removes a failed assistant error when the turn continues streaming", () => {
    const source = [
      { id: "msg_user", type: "user", text: "recover", time: { created: 1 } },
      {
        id: "msg_failed",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [],
        error: { type: "ProviderError", message: "temporary failure" },
        time: { created: 2, completed: 3 },
      },
      {
        id: "msg_recovery",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "streaming again" }],
        time: { created: 4 },
      },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const messages = new Map(normalized.messages.map((message) => [message.id, message]))

    const result = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "busy",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )

    expect(result.rows.map((row) => row._tag)).toEqual(["UserMessage", "AssistantPart", "Thinking"])
  })

  test("shows the changed-files summary for the active turn once the session sleeps", () => {
    const source = [
      { id: "msg_user", type: "user", text: "edit the file", time: { created: 1 } },
      {
        id: "msg_assistant",
        type: "assistant",
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "done" }],
        time: { created: 2, completed: 3 },
      },
    ] satisfies SessionMessageInfo[]
    const normalized = normalizeSessionMessages("ses_1", source)
    const user: UserMessage = {
      ...(normalized.messages.find((message) => message.id === "msg_user") as UserMessage),
      summary: {
        diffs: [{ file: "app.txt", patch: "", additions: 1, deletions: 1, status: "modified" }],
      },
    }
    const messages = new Map(
      normalized.messages.map((message) => (message.id === "msg_user" ? user : message)).map((message) => [message.id, message]),
    )

    // An armed sleep_until trigger settles the session to "sleeping" instead of
    // "idle" when the turn ends; the turn itself is finished, so the diff
    // summary must render for the still-active turn, and the sleeping liveness
    // row ("Waiting for the next wake") stays at the end of the chat.
    const sleeping = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "sleeping",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )
    expect(sleeping.rows.map(TimelineRow.key)).toEqual([
      "user-message:msg_user",
      "assistant-part:msg_user:msg_assistant:text:0",
      "diff-summary:msg_user",
      "thinking:msg_user",
    ])
    const thinking = sleeping.rows.find((row) => row._tag === "Thinking")
    if (thinking?._tag !== "Thinking") throw new Error("expected a thinking row")
    expect(thinking.phase).toBe("sleeping")

    // While the turn is still working the summary stays hidden.
    const busy = Timeline.constructSessionMessageRows(
      source,
      (messageID) => messages.get(messageID),
      (messageID) => normalized.parts.get(messageID) ?? [],
      true,
      "busy",
      true,
      normalized.messages.filter((message) => message.role === "user"),
    )
    expect(busy.rows.map(TimelineRow.key)).toEqual([
      "user-message:msg_user",
      "assistant-part:msg_user:msg_assistant:text:0",
      "thinking:msg_user",
    ])
  })
})

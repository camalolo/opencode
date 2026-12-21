import { describe, expect, test } from "bun:test"
import { createNextSessionReducer, type NextMessage, type NextSessionEvent } from "./server-session-next-reducer"

const event = (type: string, data: Record<string, unknown>, created: number) =>
  ({ id: `evt_${created}`, type: `session.next.${type}`, created, data: { sessionID: "ses_1", timestamp: created, ...data } }) as NextSessionEvent

describe("next session reducer", () => {
  test("projects a streaming assistant turn into the current message shape", () => {
    const reducer = createNextSessionReducer()
    let messages: NextMessage[] = []
    const apply = (type: string, data: Record<string, unknown>, created: number) => {
      const result = reducer.reduce(messages, event(type, data, created))
      if (result) messages = result.messages as unknown as NextMessage[]
      return result
    }

    apply("prompted", { messageID: "msg_user", prompt: { text: "hello" } }, 1000)
    apply("step.started", { assistantMessageID: "msg_a1", agent: "god", model: { id: "m", providerID: "p" } }, 2000)
    apply("reasoning.started", { assistantMessageID: "msg_a1", reasoningID: "reasoning-0" }, 2100)
    apply("reasoning.delta", { assistantMessageID: "msg_a1", reasoningID: "reasoning-0", delta: "think " }, 2200)
    apply("reasoning.delta", { assistantMessageID: "msg_a1", reasoningID: "reasoning-0", delta: "more" }, 2300)
    apply("reasoning.ended", { assistantMessageID: "msg_a1", reasoningID: "reasoning-0", text: "think more" }, 2400)
    apply("tool.input.started", { assistantMessageID: "msg_a1", callID: "call_1", name: "bash" }, 2500)
    apply("tool.input.delta", { assistantMessageID: "msg_a1", callID: "call_1", delta: '{"command":' }, 2600)
    expect(messages[1]).toMatchObject({
      content: [
        { type: "reasoning", text: "think more" },
        { type: "tool", id: "call_1", state: { status: "streaming", input: '{"command":' } },
      ],
    })
    apply("tool.input.ended", { assistantMessageID: "msg_a1", callID: "call_1", text: '{"command":"ls"}' }, 2700)
    apply(
      "tool.called",
      {
        assistantMessageID: "msg_a1",
        callID: "call_1",
        tool: "bash",
        input: { command: "ls" },
        provider: { executed: false },
      },
      2800,
    )
    apply(
      "tool.progress",
      { assistantMessageID: "msg_a1", callID: "call_1", structured: { exit: 0 }, content: [] },
      2900,
    )
    apply(
      "tool.success",
      {
        assistantMessageID: "msg_a1",
        callID: "call_1",
        structured: { exit: 0 },
        content: [{ type: "text", text: "out" }],
        provider: { executed: false },
      },
      3000,
    )
    apply("text.started", { assistantMessageID: "msg_a1", textID: "text-0" }, 3100)
    apply("text.delta", { assistantMessageID: "msg_a1", textID: "text-0", delta: "hel" }, 3200)
    apply("text.ended", { assistantMessageID: "msg_a1", textID: "text-0", text: "hello" }, 3300)
    apply(
      "step.ended",
      {
        assistantMessageID: "msg_a1",
        finish: "stop",
        cost: 0.01,
        tokens: { input: 1, output: 2, reasoning: 3, cache: { read: 4, write: 5 } },
      },
      3400,
    )

    expect(messages[0]).toMatchObject({ id: "msg_user", type: "user", text: "hello", time: { created: 1000 } })
    expect(messages[1]).toMatchObject({
      id: "msg_a1",
      type: "assistant",
      agent: "god",
      finish: "stop",
      cost: 0.01,
      time: { created: 2000, completed: 3400 },
      content: [
        { type: "reasoning", id: "reasoning-0", text: "think more", time: { created: 2100, completed: 2400 } },
        {
          type: "tool",
          id: "call_1",
          name: "bash",
          state: {
            status: "completed",
            input: { command: "ls" },
            structured: { exit: 0 },
            content: [{ type: "text", text: "out" }],
          },
          time: { created: 2500, ran: 2800, completed: 3000 },
        },
        { type: "text", id: "text-0", text: "hello" },
      ],
    })
  })

  test("recovers missing content starts and closes the previous assistant on a new step", () => {
    const reducer = createNextSessionReducer()
    let messages: NextMessage[] = []
    const apply = (type: string, data: Record<string, unknown>, created: number) => {
      const result = reducer.reduce(messages, event(type, data, created))
      if (result) messages = result.messages as unknown as NextMessage[]
    }

    apply("prompted", { messageID: "msg_user", prompt: { text: "hello" } }, 1000)
    apply("step.started", { assistantMessageID: "msg_a1", agent: "god", model: { id: "m", providerID: "p" } }, 2000)
    apply("text.delta", { assistantMessageID: "msg_a1", textID: "text-7", delta: "hi" }, 2100)
    apply("step.started", { assistantMessageID: "msg_a2", agent: "god", model: { id: "m", providerID: "p" } }, 3000)
    apply("step.failed", { assistantMessageID: "msg_a2", error: { type: "unknown", message: "boom" } }, 3500)
    apply(
      "compaction.ended",
      { messageID: "msg_c", reason: "auto", text: "summary", recent: "recent" },
      4000,
    )

    expect(messages[1]).toMatchObject({
      id: "msg_a1",
      time: { created: 2000, completed: 3000 },
      content: [{ type: "text", id: "text-7", text: "hi" }],
    })
    expect(messages[2]).toMatchObject({
      id: "msg_a2",
      finish: "error",
      error: { type: "unknown", message: "boom" },
      time: { created: 3000, completed: 3500 },
    })
    expect(messages[3]).toMatchObject({
      id: "msg_c",
      type: "compaction",
      reason: "auto",
      summary: "summary",
      recent: "recent",
      time: { created: 4000 },
    })
  })
})

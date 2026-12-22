import { describe, expect, test } from "bun:test"
import type { AssistantMessage } from "@opencode-ai/sdk/v2"
import { collectRoutingNotices, routingDetails, routingNotice, routingSegments } from "./routing-notice"

const SERVED_ONLY = { served: "zai/glm-5.3-flash", status: 200, attempt: 1 }
const REROUTED = {
  served: "opencode-go/deepseek-v4.1-flash",
  status: 200,
  attempt: 2,
  dropped: [{ candidate: "zai/glm-5.3-flash", status: 429, reason: "overloaded" }],
}
const SKIPPED = {
  served: "opencode-go/deepseek-v4.1-flash",
  status: 200,
  attempt: 1,
  skipped: ["zai/glm-5.3-flash (dead until 2026-12-22T18:04:00Z - 429 usage limit)"],
}
const CHAIN_FAILED = {
  attempt: 2,
  dropped: [
    { candidate: "zai/glm-5.3-flash", status: 429 },
    { candidate: "opencode-go/deepseek-v4.1-flash", status: 503 },
  ],
}

const assistant = (id: string, routing?: AssistantMessage["routing"]) =>
  ({ id, role: "assistant", routing }) as AssistantMessage

describe("routingNotice", () => {
  test("is undefined without routing", () => {
    expect(routingNotice(assistant("msg_1"))).toBeUndefined()
    expect(routingNotice(assistant("msg_1", SERVED_ONLY))).toBeUndefined()
  })

  test("exists for a reroute, including attempt 1 pre-flight skips", () => {
    expect(routingNotice(assistant("msg_1", REROUTED))).toEqual({
      served: { candidate: "opencode-go/deepseek-v4.1-flash", status: 200 },
      dropped: REROUTED.dropped,
      skipped: [],
    })
    expect(routingNotice(assistant("msg_1", SKIPPED))).toMatchObject({ skipped: SKIPPED.skipped })
  })
})

describe("routingSegments", () => {
  test("lists dropped candidates, then the server", () => {
    const notice = routingNotice(assistant("msg_1", REROUTED))!
    expect(routingSegments(notice, "failed")).toEqual([
      { label: "zai/glm-5.3-flash (429)" },
      { label: "opencode-go/deepseek-v4.1-flash (200)" },
    ])
  })

  test("orders skips between drops and the server", () => {
    const notice = routingNotice(assistant("msg_1", SKIPPED))!
    expect(routingSegments(notice, "failed")).toEqual([
      { label: "zai/glm-5.3-flash (dead until 2026-12-22T18:04:00Z - 429 usage limit)" },
      { label: "opencode-go/deepseek-v4.1-flash (200)" },
    ])
  })

  test("ends with the failed label on a whole-chain failure", () => {
    const notice = routingNotice(assistant("msg_1", CHAIN_FAILED))!
    expect(routingSegments(notice, "failed")).toEqual([
      { label: "zai/glm-5.3-flash (429)" },
      { label: "opencode-go/deepseek-v4.1-flash (503)" },
      { label: "failed", failed: true },
    ])
  })
})

describe("routingDetails", () => {
  test("expands drop reasons and skips", () => {
    const notice = routingNotice(
      assistant("msg_1", {
        ...REROUTED,
        skipped: SKIPPED.skipped,
      }),
    )!
    expect(routingDetails(notice)).toEqual([
      "zai/glm-5.3-flash (429) — overloaded",
      "zai/glm-5.3-flash (dead until 2026-12-22T18:04:00Z - 429 usage limit)",
    ])
  })
})

describe("collectRoutingNotices", () => {
  test("announces the first reroute only", () => {
    const notices = collectRoutingNotices([
      assistant("msg_1", REROUTED),
      assistant("msg_2", REROUTED),
    ])
    expect(notices.size).toBe(1)
    expect(notices.has("msg_1")).toBe(true)
  })

  test("announces again when the serving candidate changes", () => {
    const notices = collectRoutingNotices([
      assistant("msg_1", REROUTED),
      assistant("msg_2", REROUTED),
      assistant("msg_3", { ...REROUTED, served: "third/model", dropped: [{ candidate: "opencode-go/deepseek-v4.1-flash", status: 500 }] }),
    ])
    expect([...notices.keys()]).toEqual(["msg_1", "msg_3"])
  })

  test("compares against the previous message even across non-rerouted gaps", () => {
    // msg_2 was served directly by the fallback (no reroute), but it still
    // updates the reference value the next reroute is compared against.
    const notices = collectRoutingNotices([
      assistant("msg_1", REROUTED),
      assistant("msg_2", { served: REROUTED.served, status: 200, attempt: 1 }),
      assistant("msg_3", REROUTED),
    ])
    expect([...notices.keys()]).toEqual(["msg_1"])
  })

  test("announces a change that happens across a non-rerouted gap", () => {
    const notices = collectRoutingNotices([
      assistant("msg_1", REROUTED),
      assistant("msg_2", SERVED_ONLY),
      assistant("msg_3", REROUTED),
    ])
    expect([...notices.keys()]).toEqual(["msg_1", "msg_3"])
  })

  test("ignores messages without routing", () => {
    expect(collectRoutingNotices([assistant("msg_1"), assistant("msg_2", SERVED_ONLY)]).size).toBe(0)
  })
})

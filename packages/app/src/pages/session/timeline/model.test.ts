import { beforeEach, describe, expect, mock, test } from "bun:test"
import type { AssistantMessage, Message, UserMessage } from "@opencode-ai/sdk/v2"
import { createEffect, createRoot, createSignal } from "solid-js"
import {
  createTimelineModel,
  isTimelineReady,
  loadOlderTimeline,
  selectUserMessages,
  selectVisibleUserMessages,
} from "./model"

const user = (id: string) => ({ id, role: "user" }) as UserMessage
const assistant = (id: string) => ({ id, role: "assistant" }) as AssistantMessage

function withoutAnimationFrame(run: () => Promise<void> | void) {
  // A hidden document never receives an animation frame.
  const raf = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  return Promise.resolve()
    .then(run)
    .finally(() => {
      globalThis.requestAnimationFrame = raf
    })
}

describe("timeline model", () => {
  test("selects users and applies the revert boundary", () => {
    const messages: Message[] = [user("msg_z"), assistant("msg_a"), user("msg_b"), user("msg_c")]
    const users = selectUserMessages(messages)

    expect(users.map((message) => message.id)).toEqual(["msg_z", "msg_b", "msg_c"])
    expect(selectVisibleUserMessages(users, "msg_b").map((message) => message.id)).toEqual(["msg_z"])
    expect(selectVisibleUserMessages(users)).toBe(users)
  })

  test("waits for an assistant-only load to hydrate its user root", () => {
    expect(isTimelineReady([assistant("msg_2")], true)).toBe(false)
    expect(isTimelineReady([user("msg_1"), assistant("msg_2")], true)).toBe(true)
    expect(isTimelineReady([], false)).toBe(true)
  })

  test("loads exactly one opaque cursor page", async () => {
    let calls = 0
    const anchors: Array<string | boolean> = []

    await loadOlderTimeline({
      sessionID: () => "ses_test",
      more: () => true,
      loading: () => false,
      loadMore: async () => {
        calls += 1
      },
      before: () => anchors.push("before"),
      after: (done) => anchors.push("after", done),
    })

    expect(calls).toBe(1)
    expect(anchors).toEqual(["before", "after", true])
  })

  test("stops when a page adds no raw messages", async () => {
    let calls = 0
    await loadOlderTimeline({
      sessionID: () => "ses_test",
      more: () => true,
      loading: () => false,
      loadMore: async () => {
        calls += 1
      },
    })

    expect(calls).toBe(1)
  })

  test("does not restore an anchor after the session changes", async () => {
    let sessionID = "ses_old"
    let restore = 0

    await loadOlderTimeline({
      sessionID: () => sessionID,
      more: () => true,
      loading: () => false,
      loadMore: async () => {
        sessionID = "ses_new"
      },
      after: () => {
        restore += 1
      },
    })

    expect(restore).toBe(0)
  })

  test("releases the anchor when loading history fails", async () => {
    let restore = 0

    await expect(
      loadOlderTimeline({
        sessionID: () => "ses_test",
        more: () => true,
        loading: () => false,
        loadMore: async () => {
          throw new Error("history failed")
        },
        after: () => {
          restore += 1
        },
      }),
    ).rejects.toThrow("history failed")

    expect(restore).toBe(1)
  })
})

describe("timeline model resync", () => {
  const epoch = createSignal(0)
  const forced: string[] = []
  const frames: FrameRequestCallback[] = []
  let fresh = true

  mock.module("@/context/server-sync", () => ({
    useServerSync: () =>
      () => ({
        streamEpoch: epoch[0],
        session: { fresh: () => fresh, history: { loading: () => false, more: () => false } },
      }),
  }))
  mock.module("@/context/sync", () => ({
    useSync: () =>
      () => ({
        data: { message: { ses_gap: [user("msg_1")] } },
        session: {
          sync: async (id: string, options?: { force?: boolean }) => {
            if (options?.force) forced.push(id)
          },
          history: { loading: () => false, more: () => false, loadMore: async () => undefined },
        },
      }),
  }))

  const open = () =>
    createRoot((dispose) => {
      const timeline = createTimelineModel({ sessionID: () => "ses_gap", revertMessageID: () => undefined })
      createEffect(() => timeline.resource())
      return dispose
    })

  beforeEach(() => {
    forced.length = 0
    frames.length = 0
  })

  test("force-resyncs the open chat as soon as the stream epoch moves", () =>
    withoutAnimationFrame(() => {
      const dispose = open()
      expect(forced).toEqual([])
      epoch[1](1)
      expect(forced).toEqual(["ses_gap"])
      dispose()
    }))

  test("keeps deferring a stale-cache refresh to the next frame", async () => {
    const raf = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = (callback) => {
      frames.push(callback)
      return frames.length
    }
    try {
      fresh = false
      const dispose = open()
      expect(frames.length).toBe(1)
      expect(forced).toEqual([])
      frames[0](0)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(forced).toEqual(["ses_gap"])
      dispose()
    } finally {
      globalThis.requestAnimationFrame = raf
    }
  })
})


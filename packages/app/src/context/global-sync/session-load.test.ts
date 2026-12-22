import { describe, expect, test } from "bun:test"
import type { SessionApi, SessionInfo, SessionListInput } from "@opencode-ai/client/promise"
import { loadRootSessions } from "./session-load"

const sessionInfo = (id: string, input: { unattended?: boolean } = {}) =>
  ({
    id,
    projectID: "project-1",
    agent: "build",
    model: { id: "model-1", providerID: "provider-1" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1, updated: 1 },
    title: id,
    location: { directory: "dir" },
    ...(input.unattended === undefined ? {} : { unattended: input.unattended }),
  }) as SessionInfo

describe("loadRootSessions", () => {
  test("filters scheduled sessions and pages past them to fill the limit", async () => {
    const calls: SessionListInput[] = []
    const result = await loadRootSessions({
      api: {
        list: async (query = {}) => {
          calls.push(query)
          if (!query.cursor) {
            return {
              data: [sessionInfo("scheduled-1", { unattended: true }), sessionInfo("interactive-1")],
              cursor: { next: "page-2" },
            }
          }
          return {
            data: [sessionInfo("scheduled-2", { unattended: true }), sessionInfo("interactive-2")],
            cursor: {},
          }
        },
      } satisfies Pick<SessionApi, "list">,
      directory: "dir",
      limit: 2,
    })

    expect(result.data.map((item) => item.id)).toEqual(["interactive-1", "interactive-2"])
    expect(calls).toEqual([
      { directory: "dir", parentID: null, limit: 2, order: "desc" },
      { directory: "dir", parentID: null, limit: 2, order: "desc", cursor: "page-2" },
    ])
  })
})

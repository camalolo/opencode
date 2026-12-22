import { describe, expect, test } from "bun:test"
import type { Session } from "@opencode-ai/sdk/v2/client"
import { sortedRootSessions } from "./helpers"

const session = (input: Partial<Session> & Pick<Session, "id" | "directory">) =>
  ({
    title: input.id,
    version: "",
    messageCount: 0,
    permissions: { session: {}, share: {} },
    time: { created: 1, updated: 1 },
    ...input,
  }) as Session

describe("sortedRootSessions", () => {
  test("excludes unattended scheduled sessions", () => {
    const result = sortedRootSessions(
      {
        path: { directory: "/workspace" },
        session: [
          session({ id: "scheduled", directory: "/workspace", unattended: true }),
          session({ id: "interactive", directory: "/workspace" }),
        ],
      },
      3,
    )

    expect(result.map((item) => item.id)).toEqual(["interactive"])
  })
})

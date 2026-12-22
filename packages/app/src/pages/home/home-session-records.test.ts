import { describe, expect, test } from "bun:test"
import type { Session } from "@opencode-ai/sdk/v2/client"
import type { LocalProject } from "@/context/layout"
import { buildHomeSessionRecords } from "./home-session-records"

const session = (input: Partial<Session> & Pick<Session, "id" | "directory">) =>
  ({
    title: input.id,
    version: "",
    messageCount: 0,
    permissions: { session: {}, share: {} },
    time: { created: 1, updated: 1 },
    ...input,
  }) as Session

describe("buildHomeSessionRecords", () => {
  test("excludes scheduled sessions from project directories", () => {
    const project = { worktree: "/workspace", expanded: false } as LocalProject
    const records = buildHomeSessionRecords({
      sessions: () => [
        session({ id: "interactive", directory: "/workspace" }),
        session({ id: "scheduled", directory: "/workspace", unattended: true }),
      ],
      projectDirectories: () => ["/workspace"],
      projects: () => [project],
      projectByID: () => new Map(),
    })

    expect(records.map((record) => record.session.id)).toEqual(["interactive"])
  })
})

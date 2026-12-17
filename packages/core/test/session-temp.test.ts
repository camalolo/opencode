import { describe, expect, test } from "bun:test"
import path from "path"
import { SessionTmp } from "@opencode-ai/core/session-temp"

describe("SessionTmp", () => {
  test("places session directories under sessions/<sessionID>", () => {
    expect(SessionTmp.dir("/tmp/opencode", "ses_abc")).toBe(path.join("/tmp/opencode", "sessions", "ses_abc"))
    expect(SessionTmp.sessionsDir("/tmp/opencode")).toBe(path.join("/tmp/opencode", "sessions"))
    expect(SessionTmp.glob("/tmp/opencode")).toBe(path.join("/tmp/opencode", "sessions", "*"))
  })

  test("rejects session IDs that cannot be a path segment", () => {
    expect(() => SessionTmp.dir("/tmp/opencode", "../escape")).toThrow()
    expect(() => SessionTmp.dir("/tmp/opencode", "ses_../escape")).toThrow()
    expect(() => SessionTmp.dir("/tmp/opencode", "not-a-session")).toThrow()
  })
})

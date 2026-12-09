import { describe, expect, test } from "bun:test"
import { Systemd } from "@/util/systemd"

describe("util.systemd", () => {
  test("finds the owning service in a cgroup v2 path", () => {
    expect(
      Systemd.unitFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/opencode.service\n"),
    ).toBe("opencode.service")
  })

  test("ignores the user manager for terminal launches", () => {
    expect(Systemd.unitFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/session-2.scope\n")).toBeUndefined()
  })

  test("handles cgroup v1 lines", () => {
    expect(
      Systemd.unitFromCgroup("4:memory:/system.slice/opencode.service\n3:cpu:/system.slice/opencode.service\n"),
    ).toBe("opencode.service")
  })

  test("returns undefined when no service is in the path", () => {
    expect(Systemd.unitFromCgroup("")).toBeUndefined()
  })
})

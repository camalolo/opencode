import { describe, expect, test } from "bun:test"
import { BrowserExtension } from "../../src/browser/extension"

describe("browser extension install", () => {
  test("parses reg query output and picks a free value name", () => {
    const policies = BrowserExtension.parseReg(
      [
        "HKEY_CURRENT_USER\\Software\\Policies\\Google\\Chrome\\ExtensionInstallForcelist",
        "    1    REG_SZ    aaaa;https://clients2.google.com/service/update2/crx",
        "    3    REG_SZ    bbbb;https://clients2.google.com/service/update2/crx",
        "",
      ].join("\r\n"),
    )
    expect(policies).toEqual([
      { name: "1", value: "aaaa;https://clients2.google.com/service/update2/crx" },
      { name: "3", value: "bbbb;https://clients2.google.com/service/update2/crx" },
    ])
    expect(BrowserExtension.nextIndex(policies)).toBe(2)
    expect(BrowserExtension.nextIndex([])).toBe(1)
  })

  test("parses the macOS defaults array", () => {
    expect(BrowserExtension.parseDefaults('(\n    "aaaa;https://x",\n    "bbbb"\n)')).toEqual([
      "aaaa;https://x",
      "bbbb",
    ])
    expect(BrowserExtension.parseDefaults("")).toEqual([])
  })

  test("says how to finish setup", () => {
    for (const action of ["installed", "present"] as const) {
      const hint = BrowserExtension.hint({ action, detail: "why" })
      expect(hint).toContain("Allow")
      expect(hint).toContain("why")
    }
    for (const action of ["disabled", "unsupported", "failed"] as const) {
      const hint = BrowserExtension.hint({ action, detail: "why" })
      expect(hint).toContain("Allow")
      expect(hint).toContain(BrowserExtension.STORE)
    }
    expect(BrowserExtension.hint({ action: "failed", detail: "reg.exe exploded" })).toContain("reg.exe exploded")
  })
})

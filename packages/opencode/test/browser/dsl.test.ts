import { describe, expect, test } from "bun:test"
import { BrowserDsl } from "../../src/browser/dsl"

describe("browser dsl formatting", () => {
  test("quotes arguments with JSON escaping", () => {
    expect(BrowserDsl.quote("hello")).toBe('"hello"')
    expect(BrowserDsl.quote("two words")).toBe('"two words"')
    expect(BrowserDsl.quote('a "quoted" value')).toBe('"a \\"quoted\\" value"')
    expect(BrowserDsl.quote("line\nbreak")).toBe('"line\\nbreak"')
  })

  test("selects matches with the nth selector chain", () => {
    expect(BrowserDsl.target("#item")).toBe('"#item"')
    expect(BrowserDsl.target("#item", null)).toBe('"#item"')
    expect(BrowserDsl.target("#item", 0)).toBe('"#item >> nth=0"')
    expect(BrowserDsl.target("#item", 2)).toBe('"#item >> nth=2"')
  })

  test("keeps eval code single-quoted on one line", () => {
    expect(BrowserDsl.code("() => document.title")).toBe("'() => document.title'")
    expect(BrowserDsl.code("(el) => el.dataset['id']")).toBe("'(el) => el.dataset[\\'id\\']'")
    expect(BrowserDsl.code("() => {\n  return 1\n}")).toBe("'() => { return 1 }'")
  })
})

describe("browser dsl output parsing", () => {
  const steps = [
    "✓ goto https://example.com — 2 new console errors: boom",
    "✓ click \"#btn\" — → https://example.com/next",
    "",
    "Hello Browser",
    "",
    "Page: https://example.com/next — \"Next\"",
  ].join("\n")

  test("printed drops step lines and the page trailer", () => {
    expect(BrowserDsl.printed(steps)).toBe("Hello Browser")
  })

  test("summarize keeps read output and step notes, never the echo", () => {
    expect(BrowserDsl.summarize(steps)).toBe(
      ["Hello Browser", "2 new console errors: boom", "→ https://example.com/next"].join("\n"),
    )
  })

  test("drops console noise from the page's own sandboxed frames", () => {
    const noisy = [
      "✓ wait 800 — 21 new console errors: Blocked script execution in 'about:blank' because document's frame is sandboxed",
      "✓ get title",
      "Hello",
    ].join("\n")
    expect(BrowserDsl.summarize(noisy)).toBe("Hello")
  })

  test("json parses the printed eval result", () => {
    expect(BrowserDsl.json('✓ eval \'() => 1\'\n{"ok":true,"value":3}')).toEqual({ ok: true, value: 3 })
    expect(BrowserDsl.json("✓ click \"#btn\"")).toBeNull()
    expect(() => BrowserDsl.json("✓ eval x\nnot json")).toThrow("Unexpected engine output")
  })

  test("parses tab lists with labels and marks", () => {
    const text = [
      '* 111 "Home / X" — https://x.com/home (yours, active)',
      '  222 [Chrome 2] "Inbox \\"quoted\\"" — https://mail.example.com/inbox',
      "Several browsers are connected; your new tabs open in Chrome 2. `browser list` chooses where",
    ].join("\n")
    expect(BrowserDsl.parseTabs(text)).toEqual([
      { current: true, id: 111, title: "Home / X", url: "https://x.com/home", active: true },
      { current: false, id: 222, title: 'Inbox "quoted"', url: "https://mail.example.com/inbox", active: false },
    ])
  })
})

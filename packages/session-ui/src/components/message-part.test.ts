import { describe, expect, test } from "bun:test"
import { readPartText, reasoningIsShort, reasoningPreview, stripLegacyRoutingBanners } from "./message-part-text"

describe("stripLegacyRoutingBanners", () => {
  test("strips a single routed banner", () => {
    expect(
      stripLegacyRoutingBanners("⚠️ [routed: anthropic/claude-opus-4 (429) → camalolo/gpt-5 (200)]\n\nAnswer."),
    ).toBe("Answer.")
  })

  test("strips an auto-resume banner", () => {
    expect(stripLegacyRoutingBanners("ℹ️ [auto-resumed after restart]\n\nContinuing.")).toBe("Continuing.")
  })

  test("strips stacked banners", () => {
    expect(stripLegacyRoutingBanners("⚠️ [routed: a (429) → b (200)]\n\nℹ️ [auto retried]\n\nBody")).toBe("Body")
  })

  test("keeps banners that are not at the start", () => {
    const text = "Intro\n\n⚠️ [routed: a (429) → b (200)]\n\nBody"
    expect(stripLegacyRoutingBanners(text)).toBe(text)
  })

  test("keeps text without banners", () => {
    expect(stripLegacyRoutingBanners("Plain answer")).toBe("Plain answer")
  })
})

describe("readPartText", () => {
  test("returns empty string when accum is undefined and part text is undefined", () => {
    expect(readPartText(undefined, { id: "part_1" })).toBe("")
  })

  test("returns trimmed part text when accum is undefined", () => {
    expect(readPartText(undefined, { id: "part_1", text: "  hello  " })).toBe("hello")
  })

  test("prefers accum value over part text when accum has a hit", () => {
    expect(readPartText({ part_1: "  from accum  " }, { id: "part_1", text: "from part" })).toBe("from accum")
  })

  test("falls back to part text when accum misses", () => {
    expect(readPartText({ other_part: "ignored" }, { id: "part_1", text: "  from part  " })).toBe("from part")
  })

  test("returns empty string for whitespace-only text", () => {
    expect(readPartText(undefined, { id: "part_1", text: "   \n\t  " })).toBe("")
  })

  test("trims leading and trailing whitespace", () => {
    expect(readPartText(undefined, { id: "part_1", text: "\n  body  \n" })).toBe("body")
  })
})

describe("reasoningIsShort", () => {
  test("text without terminator reads as one sentence", () => {
    expect(reasoningIsShort("Checking the request")).toBe(true)
  })

  test("single sentence is short", () => {
    expect(reasoningIsShort("Checking the request.\n")).toBe(true)
  })

  test("two sentences are not short", () => {
    expect(reasoningIsShort("Checking the request. Planning next steps.")).toBe(false)
  })

  test("question and exclamation marks count as terminators", () => {
    expect(reasoningIsShort("Why does this fail? Let me look!")).toBe(false)
  })

  test("ellipsis counts as a terminator", () => {
    expect(reasoningIsShort("Hmm… wait…")).toBe(false)
  })

  test("newlines collapse before counting", () => {
    expect(reasoningIsShort("Line one\nLine two")).toBe(true)
  })

  test("whitespace-only text is short", () => {
    expect(reasoningIsShort("   \n\t  ")).toBe(true)
  })
})

describe("reasoningPreview", () => {
  test("keeps one and two sentence texts whole", () => {
    expect(reasoningPreview("Checking the request.")).toEqual({ text: "Checking the request.", truncated: false })
    expect(reasoningPreview("Checking the request. Planning next steps.")).toEqual({
      text: "Checking the request. Planning next steps.",
      truncated: false,
    })
  })

  test("extends short two-sentence previews to a third sentence", () => {
    expect(reasoningPreview("One. Two. Three.")).toEqual({ text: "One. Two. Three.", truncated: false })
    expect(reasoningPreview("One. Two. Three. Four.")).toEqual({ text: "One. Two. Three.", truncated: true })
  })

  test("stops at two sentences when the first two are long", () => {
    const first = "A".repeat(100)
    const second = "B".repeat(100)
    expect(reasoningPreview(`${first}. ${second}. Third sentence.`)).toEqual({
      text: `${first}. ${second}.`,
      truncated: true,
    })
  })

  test("always cuts on a sentence boundary", () => {
    expect(reasoningPreview("First sentence. Second sentence. Third sentence. Fourth sentence.")).toEqual({
      text: "First sentence. Second sentence. Third sentence.",
      truncated: true,
    })
  })

  test("strips markdown markers from the inline preview", () => {
    expect(reasoningPreview("**Analyzing** the `request` [here](https://example.com). More text.")).toEqual({
      text: "Analyzing the request here. More text.",
      truncated: false,
    })
  })

  test("does not strip underscores inside identifiers", () => {
    expect(reasoningPreview("Set OPENCODE_DISABLE_CHANNEL_DB for the build. Then restart.")).toEqual({
      text: "Set OPENCODE_DISABLE_CHANNEL_DB for the build. Then restart.",
      truncated: false,
    })
  })

  test("keeps text before a number containing a dot", () => {
    const text =
      "Got the session JSON (1.8MB). Let me inspect structure and find the bash call. Also find the bash tool file - maybe it's named differently. Let me glob tools."
    expect(reasoningPreview(text)).toEqual({
      text: "Got the session JSON (1.8MB). Let me inspect structure and find the bash call. Also find the bash tool file - maybe it's named differently.",
      truncated: true,
    })
  })

  test("does not split decimal numbers", () => {
    expect(reasoningPreview("Version 1.2.3 is installed. Restart the server.")).toEqual({
      text: "Version 1.2.3 is installed. Restart the server.",
      truncated: false,
    })
  })

  test("handles ellipsis as a sentence terminator", () => {
    expect(reasoningPreview("Hmm… wait… more.")).toEqual({ text: "Hmm… wait… more.", truncated: false })
  })

  test("treats a missing terminator as a single sentence", () => {
    expect(reasoningPreview("Just one sentence")).toEqual({ text: "Just one sentence", truncated: false })
  })

  test("empty text has an empty preview", () => {
    expect(reasoningPreview("   \n\t  ")).toEqual({ text: "", truncated: false })
  })
})

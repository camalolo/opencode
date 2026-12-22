export function readPartText(accum: Record<string, string> | undefined, part: { id: string; text?: string }): string {
  return (accum?.[part.id] ?? part.text ?? "").trim()
}

// Routing proxies prepend machine-generated failover notices ("⚠️ [routed: a
// (429) → b (200)]") to assistant content. Stored text keeps them; rendering
// strips them so the UI shows the model's words only. Mirrors LEADING_BANNER
// in packages/opencode/src/session/compaction.ts (llm-proxy's BANNER_RE).
export function stripLegacyRoutingBanners(text: string): string {
  return text.replace(/^(?:(?:⚠️ \[routed:|ℹ️ \[auto)[^\]]*\]\n\n)+/, "")
}

// Single-sentence reasoning reads inline ("Thinking: <text>") instead of a
// collapsed block. Sentences are counted by terminal punctuation followed by
// whitespace or end; known imprecision: abbreviations like "e.g." count as a
// terminator, so such texts collapse — harmless, it only changes the shape.
export function reasoningIsShort(text: string): boolean {
  const normalized = text.replace(/\s+/g, " ").trim()
  if (!normalized) return true
  return (normalized.match(/[.!?…]+(?=\s|$)/g)?.length ?? 1) < 2
}

// The collapsed reasoning block previews the first two sentences, extending to
// a third only when the first two are short. It always cuts on a sentence
// boundary so the preview never ends mid-sentence.
const PREVIEW_TARGET = 160
const TERMINATORS = ".!?…"

export function reasoningPreview(text: string): { text: string; truncated: boolean } {
  const sentences = splitSentences(stripMarkdown(text))
  if (sentences.length <= 2) return { text: sentences.join(" "), truncated: false }
  const take = sentences.slice(0, 2).join(" ").length < PREVIEW_TARGET ? 3 : 2
  return { text: sentences.slice(0, take).join(" "), truncated: sentences.length > take }
}

// A terminator only ends a sentence when whitespace or the end follows it, so
// "1.8MB" is not split. Scanning (instead of matching boundaries) keeps any
// text before the first boundary: `String.match` would silently drop it.
function splitSentences(text: string): string[] {
  const sentences: string[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (!TERMINATORS.includes(char)) continue
    if (char === "." && /\d/.test(text[i - 1] ?? "") && /\d/.test(text[i + 1] ?? "")) continue
    const next = text[i + 1]
    if (next !== undefined && !/\s/.test(next)) continue
    sentences.push(text.slice(start, i + 1).trim())
    start = i + 1
  }
  if (start < text.length) sentences.push(text.slice(start).trim())
  return sentences.filter(Boolean)
}

// The preview is plain inline text (the full reasoning keeps its markdown), so
// drop the common block and inline markers before slicing it into sentences.
function stripMarkdown(text: string) {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/```[^\n]*\n?/g, " ")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

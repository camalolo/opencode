export * as BrowserDsl from "./dsl"

// Formatting and parsing for the Browser MCP `browser` tool surface: the agent
// composes DSL lines, the daemon answers with ✓/✗ step lines plus read output.

export type Tab = { id: number; title: string; url: string; active: boolean; current: boolean }

// `* 123 "Title" — https://…` with an optional `[browser]` label when several
// Chrome profiles are connected and an optional `(yours, active)` mark list.
export function parseTabs(text: string): Tab[] {
  const tabs: Tab[] = []
  for (const line of text.split("\n")) {
    const match = /^([* ]) (\d+)(?: \[[^\]]*\])? (".*") — (.*?)(?: \(([^)]*)\))?$/.exec(line)
    if (!match) continue
    let title = match[3]
    try {
      title = JSON.parse(match[3])
    } catch {}
    const marks = match[5] ?? ""
    tabs.push({ current: match[1] === "*", id: Number(match[2]), title, url: match[4], active: marks.includes("active") })
  }
  return tabs
}

// Steps print `✓ <echo>[ — notes]`; `Page: …` is the trailer after a page moved.
export function printed(text: string): string {
  return text
    .split("\n")
    .filter(
      (line) =>
        !line.startsWith("✓ ") &&
        !line.startsWith("✗ ") &&
        !line.startsWith("Page: ") &&
        !/^Steps? \d+.* not run/.test(line),
    )
    .join("\n")
    .trim()
}

export function checkLine(text: string): string {
  return text
    .split("\n")
    .filter((line) => line.startsWith("✓ "))
    .join("\n")
}

// Read output plus the step notes, never the echoed command: an echo can hold
// text the agent typed into the page.
export function summarize(text: string): string {
  const notes = text
    .split("\n")
    .filter((line) => line.startsWith("✓ "))
    .map((line) => {
      const index = line.indexOf(" — ")
      return index >= 0 ? line.slice(index + 3) : ""
    })
    .filter((note) => note && !isSandboxNoise(note))
    .join("\n")
  return [printed(text), notes].filter(Boolean).join("\n")
}

// The daemon reports new console errors after an action. Pages with sandboxed
// frames (ads, widgets) spam `Blocked script execution in 'about:blank'…`
// without the agent doing anything, so those notes are dropped.
function isSandboxNoise(note: string): boolean {
  return /new console error/i.test(note) && /sandbox/i.test(note)
}

export function json(text: string): any {
  const body = printed(text).trim()
  if (!body) return null
  try {
    return JSON.parse(body)
  } catch {
    throw new Error(`Unexpected engine output: ${body.slice(0, 300)}`)
  }
}

// Arguments with spaces or quotes are double-quoted with JSON escaping.
export function quote(value: string): string {
  return JSON.stringify(value)
}

// `eval` keeps backslashes for JavaScript and decodes only the quote's own
// escape; the parser splits on newlines before tokenizing, so the source goes
// out single-quoted on one line. Callers pass code without a `\'` sequence.
export function code(source: string): string {
  const flat = source.replace(/\s*\n\s*/g, " ")
  return `'${flat.replace(/'/g, "\\'")}'`
}

// Playwright selector grammar: `>> nth=` picks one of several matches. Only an
// explicit index gets the chain, so a plain selector still errors on several
// matches (the daemon then says to pass one).
export function target(selector: string, index?: number | null): string {
  return quote(index === null || index === undefined ? selector : `${selector} >> nth=${index}`)
}

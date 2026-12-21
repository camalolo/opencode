export * as BrowserAgent from "./agent"

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { BrowserDaemon } from "./daemon"
import { BrowserDownloads } from "./downloads"
import { BrowserEngine } from "./engine"
import { BrowserMcp } from "./browsermcp"
import { BrowserScripts } from "./scripts"

// Tab ownership lives in this process: one daemon per server, one opencode
// server process per server, so a Map is the whole registry. Tab ids are the
// daemon's stable string refs (`t1`, `t2`, …) or the browsermcp numeric id.
const claims = new Map<string, string>()

export function listClaims(): { tabId: string; owner: string }[] {
  return [...claims.entries()].map(([tabId, owner]) => ({ tabId, owner }))
}

export function claimTab(
  tabId: string,
  owner: string,
  force?: boolean,
): { tabId: string; owner: string } | { tabId: string; owner: string; conflict: true } {
  const current = claims.get(tabId)
  if (current && current !== owner && !force) return { tabId, owner: current, conflict: true }
  claims.set(tabId, owner)
  return { tabId, owner }
}

export function releaseTab(tabId: string, owner?: string): { tabId: string; released: boolean } {
  const current = claims.get(tabId)
  if (!current) return { tabId, released: false }
  if (owner && current !== owner) return { tabId, released: false }
  claims.delete(tabId)
  return { tabId, released: true }
}

function numberArg(value: unknown): number | null {
  return Number.isFinite(value) ? Number(value) : null
}

function stringArg(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function tabRef(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  if (typeof value === "string" && value.trim().length > 0) return value.trim()
  return null
}

// Absent chromeArgs leaves the stored launch config alone; an empty array
// clears it (the daemon relaunches without flags on the next launch).
function launchArgsArg(value: unknown): string[] | null | undefined {
  if (!Array.isArray(value)) return undefined
  const args = value.filter((arg): arg is string => typeof arg === "string").map((arg) => arg.trim()).filter((arg) => arg.length > 0)
  return args.length > 0 ? args : []
}

async function withTab(tabId: unknown, action: () => Promise<{ content: string | object }>): Promise<{ content: string | object }> {
  const ref = tabRef(tabId)
  if (ref === null) return await action()
  await BrowserDaemon.command("tab_switch", { tabId: ref })
  return await action()
}

async function evaluate(script: string): Promise<any> {
  const data = await BrowserDaemon.command("evaluate", { script })
  return data?.result
}

async function waitForCount(selector: string, minimum: number, timeoutMs: number, pollMs: number): Promise<number> {
  const timeout = Math.max(0, timeoutMs)
  const poll = Math.max(0, pollMs || BrowserScripts.POLL_MS)
  const start = Date.now()
  while (true) {
    const data = await BrowserDaemon.command("count", { selector })
    const count = Number(data?.count ?? 0)
    if (count >= minimum) return count
    if (!timeout || Date.now() - start >= timeout) return count
    await new Promise((resolve) => setTimeout(resolve, poll))
  }
}

async function query(args: any): Promise<{ content: string | object }> {
  const selector = stringArg(args.selector)
  const mode = stringArg(args.mode) || "text"
  const index = numberArg(args.index) ?? 0
  const limit = numberArg(args.limit) ?? (mode === "page_text" ? BrowserScripts.PAGE_TEXT_LIMIT : BrowserScripts.LIST_LIMIT)
  const timeout = numberArg(args.timeoutMs) ?? 0
  const poll = numberArg(args.pollMs) ?? BrowserScripts.POLL_MS
  const pattern = stringArg(args.pattern) ?? null
  const flags = stringArg(args.flags) ?? "i"
  if (mode === "page_text") {
    if (selector && timeout > 0) await waitForCount(selector, 1, timeout, poll)
    const pageText = await evaluate(BrowserScripts.pageTextScript(limit, pattern, flags))
    return { content: JSON.stringify({ ok: true, value: pageText }, null, 2) }
  }
  if (!selector) throw new Error("selector is required")
  if (mode === "exists") {
    const count = await waitForCount(selector, 1, timeout, poll)
    return { content: JSON.stringify({ ok: true, value: { exists: count > 0, count } }, null, 2) }
  }
  const count = await waitForCount(selector, index + 1, timeout, poll)
  if (count <= index) throw new Error(`No matches for selector: ${selector}`)
  if (mode === "text") {
    const data =
      index > 0
        ? await BrowserDaemon.command("nth", { selector, index, subaction: "text" })
        : await BrowserDaemon.command("innertext", { selector })
    return { content: typeof data?.text === "string" ? data.text : "" }
  }
  if (mode === "value") {
    if (index > 0) {
      const value = BrowserScripts.ensureEvalResult(await evaluate(BrowserScripts.nthScript("value", selector, index)), "Value lookup failed")
      return { content: typeof value === "string" ? value : JSON.stringify(value) }
    }
    const data = await BrowserDaemon.command("inputvalue", { selector })
    return { content: typeof data?.value === "string" ? data.value : "" }
  }
  if (mode === "attribute") {
    if (!args.attribute) throw new Error("attribute is required")
    if (index > 0) {
      const value = BrowserScripts.ensureEvalResult(await evaluate(BrowserScripts.nthScript("attribute", selector, index, stringArg(args.attribute))), "Attribute lookup failed")
      return { content: typeof value === "string" ? value : JSON.stringify(value) }
    }
    const data = await BrowserDaemon.command("getattribute", { selector, attribute: args.attribute })
    return { content: typeof data?.value === "string" ? data.value : JSON.stringify(data?.value) }
  }
  if (mode === "property") {
    if (!args.property) throw new Error("property is required")
    const value = BrowserScripts.ensureEvalResult(await evaluate(BrowserScripts.nthScript("property", selector, index, stringArg(args.property))), "Property lookup failed")
    return { content: typeof value === "string" ? value : JSON.stringify(value) }
  }
  if (mode === "html") {
    const value = BrowserScripts.ensureEvalResult(await evaluate(BrowserScripts.nthScript("html", selector, index)), "HTML lookup failed")
    return { content: typeof value === "string" ? value : JSON.stringify(value) }
  }
  if (mode === "list") {
    const value = BrowserScripts.ensureEvalResult(await evaluate(BrowserScripts.listScript(selector, limit)), "List lookup failed")
    return { content: JSON.stringify({ ok: true, value }, null, 2) }
  }
  throw new Error(`Unknown mode: ${mode}`)
}

async function download(args: any): Promise<{ content: string | object }> {
  const url = (stringArg(args.url) ?? "").trim()
  const selector = (stringArg(args.selector) ?? "").trim()
  const filename = (stringArg(args.filename) ?? "").trim()
  const timeout = numberArg(args.downloadTimeoutMs) ?? 120_000
  if (!url && !selector) throw new Error("url or selector is required")
  if (url && selector) throw new Error("Provide either url or selector, not both")
  // URL downloads are fetched server-side: the daemon's browser-managed
  // downloads get canceled by headless Chrome-for-Testing, so the browser
  // path is reserved for clicks that need the page's session context.
  if (url) {
    const entry = await BrowserDownloads.downloadUrl(url, filename || undefined, timeout)
    return { content: JSON.stringify({ ok: true, ...entry }, null, 2) }
  }
  return await withTab(args.tabId, async () => {
    if (!args.wait) {
      await BrowserDaemon.command("click", { selector })
      return { content: JSON.stringify({ ok: true, started: true, selector }, null, 2) }
    }
    const path = BrowserDownloads.resolveDownloadPath(filename || undefined)
    const data = await BrowserDaemon.command("download", { selector, path })
    const entry = {
      path: String(data?.path || path),
      filename: typeof data?.suggestedFilename === "string" ? data.suggestedFilename : undefined,
    }
    BrowserDownloads.recordDownload(entry)
    return { content: JSON.stringify({ ok: true, ...entry }, null, 2) }
  })
}

// Raw-CDP endpoint discovery from the DevToolsActivePort markers the daemon's
// chromium writes under tmpdir. Port/UUIDs change on every browser relaunch.
async function cdpEndpoint(): Promise<{ content: string | object }> {
  const candidates: { marker: string; mtimeMs: number }[] = []
  for (const entry of readdirSync(tmpdir())) {
    if (!entry.startsWith("agent-browser-chrome-")) continue
    const marker = join(tmpdir(), entry, "DevToolsActivePort")
    try {
      candidates.push({ marker, mtimeMs: statSync(marker).mtimeMs })
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  let endpoint: { port: number; browserWs: string; httpBase: string } | null = null
  let version: string | null = null
  for (const candidate of candidates) {
    const [port, browserPath] = readFileSync(candidate.marker, "utf8").trim().split("\n")
    const probe = {
      port: Number(port),
      browserWs: `ws://127.0.0.1:${port}${browserPath ?? ""}`,
      httpBase: `http://127.0.0.1:${port}`,
    }
    try {
      const res = await fetch(`${probe.httpBase}/json/version`, { signal: AbortSignal.timeout(1500) })
      if (!res.ok) continue
      version = (await res.json()).Browser
      endpoint = probe
      break
    } catch {}
  }
  if (!endpoint) {
    throw new Error(
      `No live CDP endpoint among ${candidates.length} DevToolsActivePort markers under ${tmpdir()}/agent-browser-chrome-*; the automation browser is not running`,
    )
  }
  return {
    content: JSON.stringify({
      ...endpoint,
      version,
      note: "Raw CDP access. Re-run before every attach: port and UUIDs change on every browser relaunch (daemon recycles ~6h). Never send an Origin header (rejected with 403). Page list: GET httpBase + /json/list. Attach browser-level via browserWs.",
    }),
  }
}

// Port of the plugin's agent-backend tool dispatcher. `sessionID` scopes tab
// claims; everything else is daemon-state based.
export async function run(tool: string, args: any, sessionID: string): Promise<{ content: string | object }> {
  if (BrowserEngine.isMcp()) return await BrowserMcp.run(tool, args, sessionID)
  switch (tool) {
    case "get_tabs": {
      const data = await BrowserDaemon.command("tab_list", {})
      const tabs = Array.isArray(data?.tabs) ? data.tabs : []
      return {
        content: JSON.stringify(
          tabs.map((tab: any) => ({
            tabId: String(tab.tabId),
            url: tab.url,
            title: tab.title,
            active: tab.active,
            targetId: tab.targetId ?? undefined,
            label: tab.label || undefined,
          })),
          null,
          2,
        ),
      }
    }
    case "list_downloads":
      return { content: JSON.stringify({ downloads: BrowserDownloads.listDownloads() }, null, 2) }
    case "open_tab": {
      const launchArgs = launchArgsArg(args.chromeArgs)
      if (launchArgs !== undefined) BrowserDaemon.setLaunchArgs(launchArgs)
      const active = args.active
      let previousActive: string | null = null
      if (active === false) {
        const list = await BrowserDaemon.command("tab_list", {})
        const tabs = Array.isArray(list?.tabs) ? list.tabs : []
        previousActive = tabs.find((tab: any) => tab.active)?.tabId ?? null
      }
      const created = await BrowserDaemon.command("tab_new", {})
      if (args.url) await BrowserDaemon.command("navigate", { url: args.url })
      if (active === false && previousActive !== null) await BrowserDaemon.command("tab_switch", { tabId: previousActive })
      if (created?.tabId == null) throw new Error(`Could not tell which tab was opened: ${JSON.stringify(created)}`)
      return { content: { tabId: String(created.tabId), url: args.url, active: active !== false } }
    }
    case "close_tab": {
      const ref = tabRef(args.tabId)
      const result = await BrowserDaemon.command("tab_close", ref === null ? {} : { tabId: ref })
      return { content: { tabId: result?.tabId ?? ref, closed: result?.closed === true } }
    }
    case "navigate": {
      const launchArgs = launchArgsArg(args.chromeArgs)
      if (launchArgs !== undefined) BrowserDaemon.setLaunchArgs(launchArgs)
      return await withTab(args.tabId, async () => {
        if (!args.url) throw new Error("URL is required")
        await BrowserDaemon.command("navigate", { url: args.url })
        return { content: `Navigated to ${args.url}` }
      })
    }
    case "download":
      return await download(args)
    case "click":
      return await withTab(args.tabId, async () => {
        if (!args.selector) throw new Error("Selector is required")
        const index = numberArg(args.index) ?? 0
        if (index) await BrowserDaemon.command("nth", { selector: args.selector, index, subaction: "click" })
        else await BrowserDaemon.command("click", { selector: args.selector })
        return { content: `Clicked ${args.selector}` }
      })
    case "type":
      return await withTab(args.tabId, async () => {
        if (!args.selector) throw new Error("Selector is required")
        if (args.text === undefined) throw new Error("Text is required")
        const index = numberArg(args.index) ?? 0
        if (!index) {
          await BrowserDaemon.command("type", { selector: args.selector, text: String(args.text), clear: args.clear })
        } else {
          const result = await evaluate(BrowserScripts.typeScript(args.selector, index, String(args.text), !!args.clear))
          if (!result?.ok) throw new Error(result?.error || "Type failed")
        }
        return { content: `Typed "${args.text}" into ${args.selector}` }
      })
    case "select":
      return await withTab(args.tabId, async () => {
        if (!args.selector) throw new Error("Selector is required")
        if (args.value === undefined && args.label === undefined && args.optionIndex === undefined) {
          throw new Error("value, label, or optionIndex is required")
        }
        const index = numberArg(args.index) ?? 0
        let selectedValue = args.value
        let selectedLabel = args.label
        if (index || args.label !== undefined || args.optionIndex !== undefined) {
          const result = await evaluate(
            BrowserScripts.selectScript(args.selector, index, stringArg(args.value), stringArg(args.label), numberArg(args.optionIndex)),
          )
          if (!result?.ok) throw new Error(result?.error || "Select failed")
          selectedValue = result.value
          selectedLabel = result.label
        } else if (args.value !== undefined) {
          await BrowserDaemon.command("select", { selector: args.selector, values: args.value })
        }
        const valueText = selectedValue ? String(selectedValue) : ""
        const labelText = selectedLabel ? String(selectedLabel) : ""
        const summary = labelText && valueText && labelText !== valueText ? `${labelText} (${valueText})` : labelText || valueText || "option"
        return { content: `Selected ${summary} in ${args.selector}` }
      })
    case "set_file_input":
      return await withTab(args.tabId, async () => {
        if (!args.selector) throw new Error("Selector is required")
        const rawPath = String(args.filePath ?? "").trim()
        if (!rawPath) throw new Error("filePath is required")
        const absPath = isAbsolute(rawPath) ? rawPath : resolve(process.cwd(), rawPath)
        if (!existsSync(absPath)) throw new Error(`File not found: ${absPath}`)
        // The daemon expects files as an array; a bare string attaches zero files.
        const data = await BrowserDaemon.command("upload", { selector: args.selector, files: [absPath] })
        const uploaded = Number(data?.uploaded ?? 0)
        if (uploaded < 1) throw new Error(`Attached 0 files to ${args.selector} — verify the selector matches an <input type="file">`)
        return {
          content: JSON.stringify({ ok: true, selector: args.selector, uploaded }, null, 2),
        }
      })
    case "screenshot":
      return await withTab(args.tabId, async () => {
        const data = await BrowserDaemon.command("screenshot", { format: "png" })
        let base64 = data?.base64 ? String(data.base64) : ""
        // Current daemon versions save to a file instead of returning base64.
        if (!base64 && typeof data?.path === "string" && data.path) base64 = readFileSync(data.path).toString("base64")
        if (!base64) throw new Error("Screenshot failed")
        return { content: `data:image/png;base64,${base64}` }
      })
    case "snapshot":
      return await withTab(args.tabId, async () => {
        const data = await BrowserDaemon.command("snapshot", {})
        return { content: JSON.stringify({ snapshot: data?.snapshot ?? "", refs: data?.refs ?? {} }, null, 2) }
      })
    case "query":
      return await withTab(args.tabId, async () => await query(args))
    case "scroll":
      return await withTab(args.tabId, async () => {
        const x = numberArg(args.x) ?? 0
        const y = numberArg(args.y) ?? 0
        await BrowserDaemon.command("scroll", { selector: args.selector, x, y })
        return { content: `Scrolled ${args.selector ? `to ${args.selector}` : `by (${x}, ${y})`}` }
      })
    case "wait":
      return await withTab(args.tabId, async () => {
        const ms = numberArg(args.ms) ?? 1000
        await BrowserDaemon.command("wait", { timeout: ms })
        return { content: `Waited ${ms}ms` }
      })
    case "console":
      return await withTab(args.tabId, async () => {
        const data = await BrowserDaemon.command("console", { clear: args.clear })
        let messages: any[] = data?.messages ?? []
        const filter = stringArg(args.filter)
        if (filter) {
          const needle = filter.toLowerCase()
          messages = messages.filter((message) => `${message?.type ?? ""} ${message?.text ?? ""}`.toLowerCase().includes(needle))
        }
        return { content: JSON.stringify(messages) }
      })
    case "errors":
      return await withTab(args.tabId, async () => {
        const data = await BrowserDaemon.command("errors", { clear: args.clear })
        return { content: JSON.stringify(data?.errors ?? []) }
      })
    case "highlight":
      return await withTab(args.tabId, async () => {
        if (!args.selector) throw new Error("Selector is required")
        const index = numberArg(args.index) ?? 0
        if ((numberArg(args.timeoutMs) ?? 0) > 0) {
          await waitForCount(args.selector, index + 1, numberArg(args.timeoutMs)!, numberArg(args.pollMs) ?? BrowserScripts.POLL_MS)
        }
        const result = await evaluate(
          BrowserScripts.highlightScript(args.selector, index, stringArg(args.color) ?? "#ff0000", numberArg(args.duration) ?? 2000, args.showInfo !== false),
        )
        if (!result?.ok) throw new Error(result?.error || `Highlight failed (${result?.matched ?? 0} matches for ${args.selector})`)
        return { content: JSON.stringify({ ok: true, selector: args.selector, ...result }, null, 2) }
      })
    case "cdp":
      return await cdpEndpoint()
    default:
      throw new Error(`Unsupported tool for agent backend: ${tool}`)
  }
}

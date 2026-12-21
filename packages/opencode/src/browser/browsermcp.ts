export * as BrowserMcp from "./browsermcp"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { createRequire } from "node:module"
import { existsSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { BrowserDsl } from "./dsl"
import { BrowserEngine } from "./engine"
import { BrowserExtension } from "./extension"
import { BrowserDownloads } from "./downloads"
import { BrowserScripts } from "./scripts"

const CALL_TIMEOUT_MS = 5 * 60 * 1000
const STDERR_KEEP = 20
const WAIT_MAX_MS = 60_000

type Image = { mime: string; data: string }
type Call = { text: string; images: Image[] }
type Settings = { command: string[]; home: string; port?: number }

type Status = {
  engine: "browsermcp"
  connected: boolean
  version: string | null
  command: string[]
  home: string
  port?: number
  stderr: string[]
  extension: ReturnType<typeof BrowserExtension.status>
}

let client: Client | null = null
let starting: Promise<Client> | null = null
let connectedTo: Settings | null = null
let serverVersion: string | null = null
let stderrTail: string[] = []

export function status(): Status {
  const config = settings()
  return {
    engine: "browsermcp",
    connected: client !== null,
    version: serverVersion,
    command: config.command,
    home: config.home,
    port: config.port,
    stderr: stderrTail.slice(-5),
    extension: BrowserExtension.status(),
  }
}

// Starting the MCP server here keeps browser_status truthful: the client is
// lazy, so without this a status call before the first browser call reports
// connected:false even though everything works.
export async function probe(): Promise<{ error?: string }> {
  try {
    await connection()
    return {}
  } catch (error) {
    return { error: message(error) }
  }
}

export async function version(): Promise<string | null> {
  await connection()
  return serverVersion
}

export async function call(commands: string): Promise<Call> {
  if (!commands.trim()) throw new Error("No browser commands to run")
  const active = await connection()
  const result = await runCall(active, commands)
  const texts: string[] = []
  const images: Image[] = []
  for (const item of result.content ?? []) {
    if (item.type === "text") texts.push(item.text)
    else if (item.type === "image") images.push({ mime: item.mimeType, data: item.data })
  }
  const text = texts.join("\n")
  if (result.isError) throw new Error(await failure(text))
  return { text, images }
}

// Turn the daemon's two setup states into something an agent can act on: the
// extension missing (auto-install through Chrome policy) and the one-time Allow
// click in the extension popup.
async function failure(text: string): Promise<string> {
  const output = text.trim() || "Browser MCP call failed"
  if (/no browser is connected/i.test(output)) return `${output}\n\n${BrowserExtension.hint(await BrowserExtension.ensure())}`
  if (/click allow in the browser mcp extension/i.test(output))
    return `${output}\n\nThe user has to click Allow in the extension popup, and its six-digit code must match the one above; then retry.`
  return output
}

export async function run(tool: string, args: any, _sessionID: string): Promise<{ content: string | object }> {
  switch (tool) {
    case "get_tabs":
      return { content: JSON.stringify(await listTabs(), null, 2) }
    case "list_downloads":
      return { content: JSON.stringify({ downloads: BrowserDownloads.listDownloads() }, null, 2) }
    case "open_tab":
      return await openTab(args)
    case "close_tab":
      return await closeTab(args)
    case "navigate":
      return { content: await navigate(args) }
    case "download":
      return await download(args)
    case "click":
      return { content: await click(args) }
    case "type":
      return { content: await type(args) }
    case "select":
      return { content: await select(args) }
    case "set_file_input":
      return await setFileInput(args)
    case "screenshot": {
      const data = await call([...tabLine(args.tabId), "screenshot"].join("\n"))
      const image = data.images[0]
      if (!image) throw new Error("Screenshot failed")
      return { content: `data:${image.mime};base64,${image.data}` }
    }
    case "snapshot":
      return { content: await snapshot(args) }
    case "query":
      return await query(args)
    case "scroll":
      return { content: await scroll(args) }
    case "wait":
      return { content: await wait(args) }
    case "console":
      return { content: await consoleLogs(args) }
    case "errors":
      return { content: await consoleLogs({ ...args, errors: true }) }
    case "highlight":
      return await highlight(args)
    case "cdp":
      throw new Error(
        "The browsermcp engine has no raw CDP endpoint: the extension owns the DevTools session. Use browser_command with the `cdp` DSL commands (start @browsermcp/mcp with --caps cdp to enable them).",
      )
    case "command":
      return { content: (await call(String(args.commands ?? ""))).text }
    default:
      throw new Error(`Unsupported tool for the browsermcp engine: ${tool}`)
  }
}

async function listTabs(): Promise<{ tabId: string; url: string; title: string; active: boolean }[]> {
  const { text } = await call("tab list")
  return BrowserDsl.parseTabs(BrowserDsl.printed(text)).map((tab) => ({
    tabId: String(tab.id),
    url: tab.url,
    title: tab.title,
    active: tab.active,
  }))
}

async function openTab(args: any): Promise<{ content: object }> {
  const previous = args.active === false ? await currentTab() : null
  const { text } = await call(`tab new${args.url ? ` ${BrowserDsl.quote(String(args.url))}` : ""}`)
  const tabId = /\btab (\d+)\b/.exec(BrowserDsl.checkLine(text))
  if (!tabId) throw new Error(`Could not tell which tab was opened: ${BrowserDsl.printed(text) || text}`)
  const id = Number(tabId[1])
  if (previous !== null) await call(`tab select ${previous}`)
  return { content: { tabId: String(id), url: args.url, active: args.active !== false } }
}

async function closeTab(args: any): Promise<{ content: object }> {
  const ref = tabRef(args.tabId)
  await call(ref === null ? "tab close" : `tab close ${ref}`)
  return { content: { tabId: ref, closed: true } }
}

async function navigate(args: any): Promise<string> {
  if (!args.url) throw new Error("URL is required")
  const { text } = await call([...tabLine(args.tabId), `goto ${BrowserDsl.quote(String(args.url))}`].join("\n"))
  return `${BrowserDsl.summarize(text) || `Navigated to ${args.url}`}${ignoredChromeArgs(args)}`
}

async function click(args: any): Promise<string> {
  if (!args.selector) throw new Error("Selector is required")
  const lines = tabLine(args.tabId)
  const timeout = number(args.timeoutMs) ?? 0
  const target = BrowserDsl.target(String(args.selector), number(args.index))
  if (timeout > 0) lines.push(`wait ${target} --timeout ${timeout}`)
  lines.push(`click ${target}`)
  const { text } = await call(lines.join("\n"))
  return BrowserDsl.summarize(text) || `Clicked ${args.selector}`
}

async function type(args: any): Promise<string> {
  if (!args.selector) throw new Error("Selector is required")
  if (args.text === undefined) throw new Error("Text is required")
  const selector = String(args.selector)
  const index = number(args.index)
  const lines = tabLine(args.tabId)
  // `fill` replaces the value; plain `type` appends to whatever is there, as
  // the agent-browser engine does unless asked to clear.
  if (index !== null && index > 0) {
    lines.push(`eval ${BrowserDsl.code(BrowserScripts.typeScript(selector, index, String(args.text), !!args.clear))}`)
    const result = BrowserDsl.json((await call(lines.join("\n"))).text)
    if (!result?.ok) throw new Error(result?.error || "Type failed")
    return `Typed "${args.text}" into ${selector}`
  }
  const target = BrowserDsl.target(selector, index)
  if (args.clear) lines.push(`fill ${target} ${BrowserDsl.quote(String(args.text))}`)
  else lines.push(`click ${target}`, `type ${BrowserDsl.quote(String(args.text))}`)
  const { text } = await call(lines.join("\n"))
  return BrowserDsl.summarize(text) || `Typed "${args.text}" into ${selector}`
}

async function select(args: any): Promise<string> {
  if (!args.selector) throw new Error("Selector is required")
  const selector = String(args.selector)
  const index = number(args.index)
  const lines = tabLine(args.tabId)
  const value = string(args.value)
  const label = string(args.label)
  const optionIndex = number(args.optionIndex)
  if (value === undefined && label === undefined && optionIndex === null) {
    throw new Error("value, label, or optionIndex is required")
  }
  if (optionIndex !== null) {
    lines.push(`eval ${BrowserDsl.code(BrowserScripts.selectScript(selector, index ?? 0, value, label, optionIndex))}`)
    const result = BrowserDsl.json((await call(lines.join("\n"))).text)
    if (!result?.ok) throw new Error(result?.error || "Select failed")
    return `Selected ${result.label || result.value} in ${selector}`
  }
  lines.push(`select ${BrowserDsl.target(selector, index)} ${BrowserDsl.quote(String(value ?? label))}`)
  const { text } = await call(lines.join("\n"))
  const summary = value ?? label ?? "option"
  return BrowserDsl.summarize(text) || `Selected ${summary} in ${selector}`
}

async function setFileInput(args: any): Promise<{ content: object }> {
  if (!args.selector) throw new Error("Selector is required")
  const raw = String(args.filePath ?? "").trim()
  if (!raw) throw new Error("filePath is required")
  const path = isAbsolute(raw) ? raw : resolve(process.cwd(), raw)
  if (!existsSync(path)) throw new Error(`File not found: ${path}`)
  await call([...tabLine(args.tabId), `upload ${BrowserDsl.target(String(args.selector))} ${BrowserDsl.quote(path)}`].join("\n"))
  return { content: { ok: true, selector: args.selector, uploaded: 1, path } }
}

async function snapshot(args: any): Promise<string> {
  const { text } = await call([...tabLine(args.tabId), "snapshot --max all"].join("\n"))
  return BrowserDsl.printed(text) || BrowserDsl.summarize(text) || "Snapshot failed"
}

async function query(args: any): Promise<{ content: string | object }> {
  const selector = string(args.selector)
  const mode = string(args.mode) ?? "text"
  const index = number(args.index)
  const limit = number(args.limit) ?? (mode === "page_text" ? BrowserScripts.PAGE_TEXT_LIMIT : BrowserScripts.LIST_LIMIT)
  const timeout = number(args.timeoutMs) ?? 0
  const tab = tabLine(args.tabId)
  if (mode === "page_text") {
    const lines = [...tab]
    if (selector && timeout > 0) lines.push(`wait ${BrowserDsl.target(selector)} --timeout ${timeout}`)
    lines.push(`eval ${BrowserDsl.code(BrowserScripts.pageTextScript(limit, string(args.pattern) ?? null, string(args.flags) ?? "i"))}`)
    return { content: JSON.stringify({ ok: true, value: BrowserDsl.json((await call(lines.join("\n"))).text) }, null, 2) }
  }
  if (!selector) throw new Error("selector is required")
  if (mode === "exists") {
    const lines = [...tab]
    if (timeout > 0) lines.push(`wait ${BrowserDsl.target(selector)} --timeout ${timeout}`)
    lines.push(`get count ${BrowserDsl.target(selector)}`)
    try {
      const count = Number(BrowserDsl.printed((await call(lines.join("\n"))).text).trim())
      return { content: JSON.stringify({ ok: true, value: { exists: count > 0, count } }, null, 2) }
    } catch (error) {
      if (timeout <= 0) throw error
      return { content: JSON.stringify({ ok: true, value: { exists: false, count: 0 } }, null, 2) }
    }
  }
  const lines = [...tab]
  if (timeout > 0) lines.push(`wait ${BrowserDsl.target(selector, index)} --timeout ${timeout}`)
  if (mode === "text") {
    lines.push(`get text ${BrowserDsl.target(selector, index)} --max all`)
    return { content: BrowserDsl.printed((await call(lines.join("\n"))).text) }
  }
  if (mode === "value") {
    lines.push(`eval ${BrowserDsl.code(BrowserScripts.nthScript("value", selector, index ?? 0))}`)
    return { content: stringify(BrowserScripts.ensureEvalResult(BrowserDsl.json((await call(lines.join("\n"))).text), "Value lookup failed")) }
  }
  if (mode === "attribute") {
    if (!args.attribute) throw new Error("attribute is required")
    lines.push(`eval ${BrowserDsl.code(BrowserScripts.nthScript("attribute", selector, index ?? 0, String(args.attribute)))}`)
    return { content: stringify(BrowserScripts.ensureEvalResult(BrowserDsl.json((await call(lines.join("\n"))).text), "Attribute lookup failed")) }
  }
  if (mode === "property") {
    if (!args.property) throw new Error("property is required")
    lines.push(`eval ${BrowserDsl.code(BrowserScripts.nthScript("property", selector, index ?? 0, String(args.property)))}`)
    return { content: stringify(BrowserScripts.ensureEvalResult(BrowserDsl.json((await call(lines.join("\n"))).text), "Property lookup failed")) }
  }
  if (mode === "html") {
    lines.push(`eval ${BrowserDsl.code(BrowserScripts.nthScript("html", selector, index ?? 0))}`)
    return { content: stringify(BrowserScripts.ensureEvalResult(BrowserDsl.json((await call(lines.join("\n"))).text), "HTML lookup failed")) }
  }
  if (mode === "list") {
    lines.push(`eval ${BrowserDsl.code(BrowserScripts.listScript(selector, limit))}`)
    return { content: JSON.stringify({ ok: true, value: BrowserScripts.ensureEvalResult(BrowserDsl.json((await call(lines.join("\n"))).text), "List lookup failed") }, null, 2) }
  }
  throw new Error(`Unknown mode: ${mode}`)
}

async function scroll(args: any): Promise<string> {
  const selector = string(args.selector)
  const lines = tabLine(args.tabId)
  if (selector) {
    lines.push(`scroll ${BrowserDsl.target(selector)}`)
    const { text } = await call(lines.join("\n"))
    return BrowserDsl.summarize(text) || `Scrolled to ${selector}`
  }
  const x = number(args.x) ?? 0
  const y = number(args.y) ?? 0
  lines.push(`eval ${BrowserDsl.code(BrowserScripts.scrollByScript(x, y))}`)
  const position = BrowserDsl.json((await call(lines.join("\n"))).text)
  return `Scrolled by (${x}, ${y}); at (${position?.x ?? x}, ${position?.y ?? y})`
}

async function wait(args: any): Promise<string> {
  const ms = Math.min(Math.max(number(args.ms) ?? 1000, 0), WAIT_MAX_MS)
  const { text } = await call([...tabLine(args.tabId), `wait ${ms}`].join("\n"))
  return BrowserDsl.summarize(text) || `Waited ${ms}ms`
}

async function consoleLogs(args: any): Promise<string> {
  const lines = tabLine(args.tabId)
  lines.push(`console${args.errors ? " --errors" : ""} --max all`)
  const output = BrowserDsl.printed((await call(lines.join("\n"))).text)
  const filter = string(args.filter)
  if (!filter) return output
  const needle = filter.toLowerCase()
  const kept = output.split("\n").filter((line) => line.toLowerCase().includes(needle))
  return kept.join("\n")
}

async function highlight(args: any): Promise<{ content: object }> {
  if (!args.selector) throw new Error("Selector is required")
  const lines = tabLine(args.tabId)
  const timeout = number(args.timeoutMs) ?? 0
  const selector = String(args.selector)
  const index = number(args.index)
  if (timeout > 0) lines.push(`wait ${BrowserDsl.target(selector, index)} --timeout ${timeout}`)
  lines.push(
    `eval ${BrowserDsl.code(
      BrowserScripts.highlightScript(
        selector,
        index ?? 0,
        string(args.color) ?? "#ff0000",
        number(args.duration) ?? 2000,
        args.showInfo !== false,
      ),
    )}`,
  )
  const result = BrowserDsl.json((await call(lines.join("\n"))).text)
  if (!result?.ok) throw new Error(result?.error || `Highlight failed (${result?.matched ?? 0} matches for ${selector})`)
  return { content: { ok: true, selector, ...result } }
}

async function download(args: any): Promise<{ content: object }> {
  const url = string(args.url)?.trim() ?? ""
  const selector = string(args.selector)?.trim() ?? ""
  const filename = string(args.filename)?.trim()
  const timeout = number(args.downloadTimeoutMs) ?? 120_000
  if (!url && !selector) throw new Error("url or selector is required")
  if (url && selector) throw new Error("Provide either url or selector, not both")
  if (url) return { content: await BrowserDownloads.downloadUrl(url, filename || undefined, timeout) }
  if (!args.wait) {
    await call([...tabLine(args.tabId), `click ${BrowserDsl.target(selector)}`].join("\n"))
    return { content: { ok: true, started: true, selector } }
  }
  const path = BrowserDownloads.resolveDownloadPath(filename || undefined)
  const { text } = await call([...tabLine(args.tabId), `download ${BrowserDsl.target(selector)} --path ${BrowserDsl.quote(path)}`].join("\n"))
  const saved = BrowserDsl.printed(text).trim().split("\n").at(-1)
  const entry = { path: saved || path, filename: filename || undefined }
  BrowserDownloads.recordDownload(entry)
  return { content: { ok: true, ...entry } }
}

// --- Tabs, output parsing and quoting ---

function stringify(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value)
}

function ignoredChromeArgs(args: any): string {
  const list = Array.isArray(args.chromeArgs) ? args.chromeArgs.filter((arg: unknown) => typeof arg === "string") : []
  return list.length ? "\n(chromeArgs ignored: the browsermcp engine drives your own Chrome)" : ""
}

function number(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

async function currentTab(): Promise<number | null> {
  const { text } = await call("tab list")
  return BrowserDsl.parseTabs(BrowserDsl.printed(text)).find((tab) => tab.current)?.id ?? null
}

function tabLine(tabId: unknown): string[] {
  const ref = tabRef(tabId)
  return ref === null ? [] : [`tab select ${ref}`]
}

// Tool schemas hand tab ids over as strings; the MCP daemon's `tab list` prints
// numeric ids, so accept both forms here.
function tabRef(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value))
  if (typeof value === "string" && value.trim().length > 0) return value.trim()
  return null
}

// --- Server lifecycle ---

function settings(): Settings {
  const info = BrowserEngine.info()
  return {
    command: info.command?.length ? info.command : defaultCommand(),
    home: info.home ?? join(homedir(), ".browsermcp"),
    port: info.port,
  }
}

function defaultCommand(): string[] {
  const require = createRequire(import.meta.url)
  try {
    return [process.execPath, require.resolve("@browsermcp/mcp/dist/index.js")]
  } catch {
    throw new Error(
      "Could not find @browsermcp/mcp. Install it (bun add @browsermcp/mcp) or set browser.browsermcp.command to the server's argv",
    )
  }
}

async function connection(): Promise<Client> {
  const config = settings()
  if (client && same(config, connectedTo)) return client
  if (client) reset()
  if (!starting) {
    starting = connect(config).finally(() => {
      starting = null
    })
  }
  return starting
}

async function connect(config: Settings): Promise<Client> {
  mkdirSync(config.home, { recursive: true, mode: 0o700 })
  const args = config.command.slice(1)
  if (config.port) args.push("--port", String(config.port))
  const transport = new StdioClientTransport({
    command: config.command[0],
    args,
    cwd: process.cwd(),
    env: childEnv(config.home),
    stderr: "pipe",
  })
  transport.stderr?.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) {
      if (!line.trim()) continue
      stderrTail.push(line.trim())
      if (stderrTail.length > STDERR_KEEP) stderrTail.shift()
    }
  })
  const created = new Client({ name: "opencode", version: "1.0.0" }, { capabilities: {} })
  created.onclose = () => {
    if (client === created) {
      client = null
      connectedTo = null
    }
  }
  try {
    await created.connect(transport)
  } catch (error) {
    throw new Error(
      `Could not start the Browser MCP server (${config.command.join(" ")}): ${message(error)}. ` +
        `Install @browsermcp/mcp or set browser.browsermcp.command.`,
      { cause: error },
    )
  }
  serverVersion = created.getServerVersion()?.version ?? null
  connectedTo = config
  client = created
  return created
}

async function runCall(active: Client, commands: string) {
  try {
    return await active.callTool({ name: "browser", arguments: { commands } }, undefined, { timeout: CALL_TIMEOUT_MS })
  } catch (error) {
    reset()
    throw new Error(`Browser MCP call failed: ${message(error)}`, { cause: error })
  }
}

function reset() {
  const old = client
  client = null
  connectedTo = null
  if (old) void old.close().catch(() => {})
}

function same(a: Settings, b: Settings | null): boolean {
  if (!b) return false
  return a.home === b.home && a.port === b.port && a.command.join("\u0000") === b.command.join("\u0000")
}

function childEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value
  }
  env.BROWSER_MCP_HOME = home
  return env
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

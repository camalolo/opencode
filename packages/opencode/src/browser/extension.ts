export * as BrowserExtension from "./extension"

import { execFile } from "node:child_process"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir, platform } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { BrowserEngine } from "./engine"

// The Chrome Web Store build the daemon accepts. Chrome's
// ExtensionInstallForcelist policy installs it silently, no store prompt, and
// keeps it updated from the Web Store like a normal install. The one thing no
// policy can do is the pairing: the user still clicks Allow once in the popup
// (the daemon then keeps ~/.browsermcp/identity.json across restarts).
export const ID = "bjfgambnhccakkhmkepdoekmckoijdlc"
export const STORE = `https://chromewebstore.google.com/detail/${ID}`
const UPDATE = "https://clients2.google.com/service/update2/crx"
const ENTRY = `${ID};${UPDATE}`
const CHROME = "Software\\Policies\\Google\\Chrome\\ExtensionInstallForcelist"
const RETRY_MS = 5 * 60 * 1000

export type Action = "installed" | "present" | "disabled" | "unsupported" | "failed"
export type Result = { action: Action; detail: string }

let cached: Result | null = null
let attemptedAt = 0
let pending: Promise<Result> | null = null

export function status() {
  return {
    id: ID,
    store: STORE,
    installed: installedProfile(),
    autoInstall: BrowserEngine.info().autoInstall ?? true,
    last: cached,
  }
}

// Called when the server builds its tools for a browsermcp instance and when a
// call finds no browser connected: get the extension in place before the agent
// needs it. Memoized for a few minutes so error paths don't run reg.exe on
// every call.
export async function ensure(): Promise<Result> {
  if (BrowserEngine.info().autoInstall === false) return { action: "disabled", detail: "browser.browsermcp.autoInstall is false" }
  if (pending) return pending
  if (cached && Date.now() - attemptedAt < RETRY_MS) return cached
  pending = provision()
    .catch((error) => ({ action: "failed" as const, detail: message(error) }))
    .then((result) => {
      cached = result
      attemptedAt = Date.now()
      return result
    })
    .finally(() => {
      pending = null
    })
  return pending
}

// One-time setup instructions to append to "No browser is connected".
export function hint(result: Result): string {
  const allow =
    "Chrome asks you to Allow the server once: open the Browser MCP icon, compare its six-digit code with the one this tool reports, click Allow, then retry."
  if (result.action === "installed")
    return `Enabled the Browser MCP extension for Chrome (${result.detail}). Chrome adds it within a minute while it runs; restart Chrome if it does not show up. ${allow}`
  if (result.action === "present")
    return `The Browser MCP extension is already set up (${result.detail}), but no browser is connected: open Chrome, enable the extension if it is off, then open its popup. ${allow}`
  if (result.action === "disabled")
    return `browser.browsermcp.autoInstall is false. Install the extension from ${STORE}, then open its popup. ${allow}`
  return `Could not install the extension automatically (${result.detail}). Install it from ${STORE}, then open its popup. ${allow}`
}

async function provision(): Promise<Result> {
  const installed = installedProfile()
  if (installed) return { action: "present", detail: `already installed in ${installed}` }
  if (platform() === "win32") return windows()
  if (platform() === "darwin") return macos()
  if (platform() === "linux") return linux()
  return { action: "unsupported", detail: `automatic install is not implemented on ${platform()}` }
}

async function windows(): Promise<Result> {
  if (!chromeApplication(true)) return { action: "unsupported", detail: "Google Chrome is not installed" }
  const policies = [...(await regQuery(`HKCU\\${CHROME}`)), ...(await regQuery(`HKLM\\${CHROME}`))]
  const listed = policies.find((policy) => policy.value.includes(ID))
  if (listed) return { action: "present", detail: `Chrome policy value ${listed.name} already lists the extension` }
  const name = String(nextIndex(policies))
  await run("reg", ["add", `HKCU\\${CHROME}`, "/v", name, "/t", "REG_SZ", "/d", ENTRY, "/f"], { windowsHide: true })
  return { action: "installed", detail: `wrote HKCU\\${CHROME} value ${name}` }
}

async function macos(): Promise<Result> {
  if (!chromeApplication(false)) return { action: "unsupported", detail: "Google Chrome is not installed" }
  if ((await defaults()).some((entry) => entry.includes(ID)))
    return { action: "present", detail: "Chrome policy already lists the extension" }
  await run("defaults", ["write", "com.google.Chrome", "ExtensionInstallForcelist", "-array-add", ENTRY])
  return { action: "installed", detail: "wrote com.google.Chrome ExtensionInstallForcelist" }
}

async function linux(): Promise<Result> {
  const dirs = ["/etc/opt/chrome/policies/managed", "/etc/chromium/policies/managed"].filter((dir) => existsSync(dir))
  for (const dir of dirs) {
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
      let data: any
      try {
        data = JSON.parse(readFileSync(join(dir, file), "utf8"))
      } catch {
        continue
      }
      const list = Array.isArray(data?.ExtensionInstallForcelist) ? data.ExtensionInstallForcelist : []
      if (list.some((entry: unknown) => typeof entry === "string" && entry.includes(ID)))
        return { action: "present", detail: `${join(dir, file)} already lists the extension` }
    }
  }
  if (!dirs.length) return { action: "unsupported", detail: "no Chrome or Chromium policy directory" }
  const file = join(dirs[0], "opencode-browsermcp.json")
  try {
    writeFileSync(file, JSON.stringify({ ExtensionInstallForcelist: [ENTRY] }, null, 2) + "\n")
  } catch (error) {
    return { action: "unsupported", detail: `could not write ${file} (${message(error)}); install the extension manually` }
  }
  return { action: "installed", detail: `wrote ${file}` }
}

// A Chrome profile that already has the extension needs no policy: leave the
// user's browser configuration alone.
function installedProfile(): string | null {
  for (const [label, root] of profiles()) {
    if (!existsSync(root)) continue
    let names: string[]
    try {
      names = readdirSync(root)
    } catch {
      continue
    }
    for (const name of names) {
      if (!/^(Default|Profile \d+|Guest Profile|System Profile)$/.test(name)) continue
      if (existsSync(join(root, name, "Extensions", ID))) return `${label} profile "${name}"`
    }
  }
  return null
}

function profiles(): [string, string][] {
  if (platform() === "win32") {
    const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local")
    return [
      ["Chrome", join(local, "Google", "Chrome", "User Data")],
      ["Chrome Beta", join(local, "Google", "Chrome Beta", "User Data")],
      ["Chrome Dev", join(local, "Google", "Chrome Dev", "User Data")],
      ["Chrome Canary", join(local, "Google", "Chrome SxS", "User Data")],
      ["Edge", join(local, "Microsoft", "Edge", "User Data")],
      ["Brave", join(local, "BraveSoftware", "Brave-Browser", "User Data")],
      ["Chromium", join(local, "Chromium", "User Data")],
    ]
  }
  if (platform() === "darwin") {
    const support = join(homedir(), "Library", "Application Support")
    return [
      ["Chrome", join(support, "Google", "Chrome")],
      ["Edge", join(support, "Microsoft Edge")],
      ["Brave", join(support, "BraveSoftware", "Brave-Browser")],
      ["Chromium", join(support, "Chromium")],
    ]
  }
  const config = join(homedir(), ".config")
  return [
    ["Chrome", join(config, "google-chrome")],
    ["Chromium", join(config, "chromium")],
    ["Edge", join(config, "microsoft-edge")],
    ["Brave", join(config, "BraveSoftware", "Brave-Browser")],
  ]
}

function chromeApplication(windows: boolean): boolean {
  if (windows) {
    const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local")
    return [
      join(process.env.ProgramFiles ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
      join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
      join(local, "Google", "Chrome", "Application", "chrome.exe"),
    ].some((path) => existsSync(path))
  }
  return [join("/Applications", "Google Chrome.app"), join(homedir(), "Applications", "Google Chrome.app")].some((path) =>
    existsSync(path),
  )
}

async function regQuery(key: string) {
  // A missing key is the normal case (nothing enabled the extension yet).
  try {
    const { stdout } = await run("reg", ["query", key], { windowsHide: true })
    return parseReg(stdout)
  } catch {
    return []
  }
}

export function parseReg(text: string) {
  const policies: { name: string; value: string }[] = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s+(\S+)\s+REG_SZ\s+(.*)$/.exec(line)
    if (match) policies.push({ name: match[1], value: match[2].trim() })
  }
  return policies
}

export function nextIndex(policies: { name: string }[]) {
  const used = new Set(policies.map((policy) => policy.name))
  let index = 1
  while (used.has(String(index))) index++
  return index
}

async function defaults() {
  try {
    const { stdout } = await run("defaults", ["read", "com.google.Chrome", "ExtensionInstallForcelist"])
    return parseDefaults(stdout)
  } catch {
    return []
  }
}

export function parseDefaults(text: string) {
  const values: string[] = []
  const quoted = /"((?:[^"\\]|\\.)*)"/g
  let match: RegExpExecArray | null
  while ((match = quoted.exec(text))) values.push(match[1].replace(/\\(["\\])/g, "$1"))
  return values
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const run = promisify(execFile)

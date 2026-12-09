export * as BrowserDownloads from "./downloads"

import { mkdirSync, statSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { homedir } from "node:os"

const DOWNLOADS_DIR = join(homedir(), ".opencode-browser", "downloads")

export type Download = { path: string; filename?: string; url?: string; size?: number; timestamp: string }

const downloads: Download[] = []

export function listDownloads(): Download[] {
  return downloads
}

export function recordDownload(entry: { path: string; filename?: string; url?: string; size?: number }) {
  downloads.unshift({ ...entry, timestamp: new Date().toISOString() })
  if (downloads.length > 50) downloads.length = 50
}

export function resolveDownloadPath(filename?: string, url?: string): string {
  let name = typeof filename === "string" ? filename.trim() : ""
  if (!name && typeof url === "string") {
    try {
      name = basename(new URL(url).pathname) || ""
    } catch {}
  }
  if (!name) name = `download-${Date.now()}`
  const fullPath = isAbsolute(name) ? name : join(DOWNLOADS_DIR, name)
  mkdirSync(dirname(fullPath), { recursive: true })
  return fullPath
}

export async function downloadUrl(url: string, filename: string | undefined, timeoutMs: number): Promise<Download> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status} for ${url}`)
  let name = filename ?? ""
  if (!name) {
    try {
      name = basename(new URL(res.url || url).pathname)
    } catch {}
  }
  if (!name || name === "/") name = `download-${Date.now()}`
  const path = resolveDownloadPath(name)
  await Bun.write(path, res)
  const entry = { path, filename: name, url, size: statSync(path).size }
  recordDownload(entry)
  return { ...entry, timestamp: new Date().toISOString() }
}

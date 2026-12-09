export * as BrowserEngine from "./engine"

import type { ConfigBrowserV1 } from "@opencode-ai/core/v1/config/browser"

export type Engine = "playwright" | "browsermcp"

export type Info = {
  engine: Engine
  command?: string[]
  home?: string
  port?: number
  autoInstall?: boolean
}

const DEFAULT: Info = { engine: "playwright" }

let current: Info = DEFAULT

// The browser stack is process-global (one daemon per server), so the engine is
// too: the tool registry configures it from the resolved config of the instance
// it builds tools for. A server drives one machine's browser, so project configs
// disagreeing is a misconfiguration, not a supported split.
export function configure(input: ConfigBrowserV1.Browser | undefined): Info {
  const next: Info = {
    engine: input?.engine ?? "playwright",
    command: input?.browsermcp?.command,
    home: input?.browsermcp?.home,
    port: input?.browsermcp?.port,
    autoInstall: input?.browsermcp?.autoInstall,
  }
  current = next
  return next
}

export function info(): Info {
  return current
}

export function isMcp(): boolean {
  return current.engine === "browsermcp"
}

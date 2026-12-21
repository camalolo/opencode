// Unified websearch tools with provider fallback chains.
//
//   search: llmproxy → tavily → tinyfish → exa → duckduckgo (keyless)
//   scrape: llmproxy → tavily → tinyfish → exa → direct fetch (keyless)
//
// A provider is skipped if its key is missing; a provider that errors
// (quota, auth, timeout, empty) is logged to stderr and the next one runs.
// SEARCH_MCP_CHAIN env (comma-separated) overrides the provider order.
import {
  loadKeys,
  llmProxyConfigured,
  llmproxySearchN,
  llmproxyScrapeN,
  tavilySearchN,
  tavilyScrapeN,
  exaSearchN,
  exaScrapeN,
  tinyfishSearchN,
  tinyfishScrapeN,
  ddgSearchN,
  directScrapeN,
  requestedSearchFilters,
  searchSupports,
  scrapeScreenshotRequested,
  scrapeSupports,
} from "./providers.ts"

const KEYS = loadKeys()

const ALL_PROVIDERS = ["llmproxy", "tavily", "tinyfish", "exa", "duckduckgo"] as const

function chainFromEnv(): string[] {
  const raw = process.env.SEARCH_MCP_CHAIN?.trim()
  if (!raw) return [...ALL_PROVIDERS]
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => (ALL_PROVIDERS as readonly string[]).includes(s))
  return names.length > 0 ? names : [...ALL_PROVIDERS]
}

const SEARCH_CHAIN = chainFromEnv()

type SearchArgs = Record<string, any>
type ScrapeArgs = { urls?: string[] } & Record<string, any>
type Normalized = { provider: string; results: any[]; count?: number; [key: string]: any }

type SearchProvider = { name: string; key?: string | null; run: (args: SearchArgs, key: string) => Promise<Normalized> }
type ScrapeProvider = { name: string; key?: string | null; run: (args: ScrapeArgs, key: string) => Promise<Normalized> }

const PROXY_SEARCH = { name: "llmproxy", key: KEYS.llmproxy, run: (a: SearchArgs, k: string) => llmproxySearchN(a, k) }
const PROXY_SCRAPE = { name: "llmproxy", key: KEYS.llmproxy, run: (a: ScrapeArgs, k: string) => llmproxyScrapeN(a, k) }

const SEARCH_PROVIDERS: SearchProvider[] = [
  ...(llmProxyConfigured() ? [PROXY_SEARCH] : []),
  { name: "tavily", key: KEYS.tavily, run: (a, k) => tavilySearchN(a, k) },
  { name: "tinyfish", key: KEYS.tinyfish, run: (a, k) => tinyfishSearchN(a, k) },
  { name: "exa", key: KEYS.exa, run: (a, k) => exaSearchN(a, k) },
  { name: "duckduckgo", run: (a) => ddgSearchN(a) },
]

const SCRAPE_PROVIDERS: ScrapeProvider[] = [
  ...(llmProxyConfigured() ? [PROXY_SCRAPE] : []),
  { name: "tavily", key: KEYS.tavily, run: (a, k) => tavilyScrapeN(a, k) },
  { name: "tinyfish", key: KEYS.tinyfish, run: (a, k) => tinyfishScrapeN(a, k) },
  { name: "exa", key: KEYS.exa, run: (a, k) => exaScrapeN(a, k) },
  { name: "direct", run: (a) => directScrapeN(a) },
]

async function runChain(providers: { name: string; key?: string | null; run: any }[], args: any): Promise<Normalized> {
  const errors: string[] = []
  for (const p of providers) {
    if (p.key !== undefined && !p.key) {
      errors.push(`${p.name}: no API key`)
      continue
    }
    try {
      const result = await p.run(args, p.key!)
      return result.count != null ? result : { ...result, count: result.results.length }
    } catch (e: any) {
      const msg = `${p.name}: ${String(e?.message ?? e)}`
      errors.push(msg)
      console.error(`search-mcp fallback: ${msg}`)
    }
  }
  throw new Error(`all providers failed:\n  - ${errors.join("\n  - ")}`)
}

// Requested filters are a hard requirement: only providers that can honor them
// may serve (no silent unfiltered fallback), mirroring the proxy's 422 rule.
export async function websearchSearch(args: SearchArgs): Promise<Normalized> {
  const enabled = SEARCH_PROVIDERS.filter((p) => SEARCH_CHAIN.includes(p.name))
  const candidates = enabled.length > 0 ? enabled : SEARCH_PROVIDERS
  const capable = candidates.filter((p) => searchSupports(p.name, args))
  if (capable.length === 0) {
    throw new Error(
      `no configured search provider can honor the requested filter(s): ${requestedSearchFilters(args).join(", ")}`,
    )
  }
  return runChain(capable, args)
}

export async function websearchScrape(args: ScrapeArgs): Promise<Normalized> {
  const enabled = SCRAPE_PROVIDERS.filter(
    (p) => SEARCH_CHAIN.includes(p.name) || p.name === "direct",
  )
  const candidates = enabled.length > 0 ? enabled : SCRAPE_PROVIDERS
  const capable = candidates.filter((p) => scrapeSupports(p.name, args))
  if (capable.length === 0) {
    if (scrapeScreenshotRequested(args)) {
      throw new Error("no configured scrape provider can take screenshots — llmproxy is the only screenshot-capable provider")
    }
    throw new Error("no configured scrape provider can honor the request")
  }
  return runChain(capable, args)
}

export function chainStatus() {
  return {
    chain: SEARCH_CHAIN,
    keys: { llmproxy: !!KEYS.llmproxy, tavily: !!KEYS.tavily, exa: !!KEYS.exa, tinyfish: !!KEYS.tinyfish },
  }
}

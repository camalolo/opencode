// search-mcp tool definitions and dispatch: 2 unified tools.
import { websearchSearch, websearchScrape, chainStatus } from "./websearch.ts"

export type ToolDef = {
  name: string
  description: string
  inputSchema: Schema
  handler: (args: any) => Promise<any>
}

// Minimal JSON-Schema shape (no type packages for a zero-dep project)
type Schema = {
  type: string
  properties?: Record<string, any>
  required?: string[]
  items?: any
  additionalProperties?: boolean
  description?: string
  enum?: string[]
}

function obj(
  properties: Record<string, Schema>,
  required: string[] = [],
): Schema {
  return { type: "object", properties, required, additionalProperties: false }
}

const s = (description: string): Schema => ({ type: "string", description })
const strArr = (description: string): Schema => ({
  type: "array",
  items: { type: "string" },
  description,
})

const PROVIDER_ENUM: Schema = {
  type: "string",
  description:
    "Force a specific provider (skips the fallback chain). Default: automatic fallback.",
  enum: ["llmproxy", "tavily", "tinyfish", "exa", "duckduckgo"],
}

const CHAIN_NOTE =
  "Provider fallback chain: llmproxy → tavily → tinyfish → exa → duckduckgo. " +
  "The response reports which provider served the request in `provider` and, when the " +
  "llmproxy hop served it, the actual upstream search engine in `upstream`."

export const TOOLS: ToolDef[] = [
  {
    name: "search",
    description:
      `Web search with automatic provider fallback. ${CHAIN_NOTE} ` +
      "Requested filters are hard requirements: providers that cannot honor them are skipped, and the call fails instead of returning unfiltered results.",
    inputSchema: obj(
      {
        query: s("The search query"),
        max_results: {
          type: "number",
          description: "Maximum results (default 5; the proxy default is 8, cap 50)",
        },
        recency: s("Relative date window: 'day' | 'week' | 'month' | 'year'"),
        date_from: s("Explicit range start, YYYY-MM-DD (wins over recency; date-range providers: llmproxy, exa)"),
        date_to: s("Explicit range end, YYYY-MM-DD (wins over recency; date-range providers: llmproxy, exa)"),
        date_strict: {
          type: "boolean",
          description:
            "Enforce the date window locally: drop undated or out-of-window results (llmproxy only)",
        },
        snippet_length: {
          type: "number",
          description: "Target snippet max length in characters, 120-2000 (llmproxy only)",
        },
        detail: {
          type: "string",
          description: "Snippet length preset (llmproxy only)",
          enum: ["short", "medium", "long", "full"],
        },
        language: s("Result language code (llmproxy only; proxy default 'fr')"),
        location: s("Result location/country code (llmproxy only; proxy default 'FR')"),
        include_domains: strArr("Only search within these domains"),
        exclude_domains: strArr("Exclude these domains"),
        provider: PROVIDER_ENUM,
      },
      ["query"],
    ),
    handler: (args) => websearchSearch(args),
  },
  {
    name: "scrape",
    description:
      "Fetch page content for 1-10 URLs with automatic provider fallback (llmproxy → tavily → tinyfish → exa → direct fetch). " +
      "Returns main article content by default; each result carries `served_by` (actual upstream provider), " +
      "`published`, `extraction`, `chars` and — when requested — `screenshot`. " +
      "`format`/`depth`/`screenshot` are honored by the llmproxy hop (and `depth` by tavily); " +
      "screenshots require llmproxy and fail explicitly when it cannot produce one.",
    inputSchema: obj(
      {
        urls: strArr("URLs to fetch (1-10)"),
        format: {
          type: "string",
          description:
            "Output format: 'json' (default: clean main content), 'text' (plain text), or 'screenshot'/'image' (returns an image block)",
          enum: ["json", "text", "screenshot", "image"],
        },
        depth: {
          type: "string",
          description:
            "Extraction depth: 'auto' (default: climbs basic → advanced when a page yields no content), 'basic', or 'advanced' (headless browser rendering for bot-protected sites)",
          enum: ["auto", "basic", "advanced"],
        },
        only_main_content: {
          type: "boolean",
          description:
            "Strip navigation/chrome and keep the article body (default true). false returns the raw page body; when main-content extraction fails (422 no_main_content) the llmproxy hop retries raw automatically",
        },
        screenshot: {
          type: "string",
          description:
            "Also capture a screenshot and return its URL in `screenshot` (llmproxy only): 'viewport' or 'full'",
          enum: ["viewport", "full"],
        },
        full_page: {
          type: "boolean",
          description: "Full-page screenshot when a screenshot is requested (llmproxy only)",
        },
        provider: PROVIDER_ENUM,
      },
      ["urls"],
    ),
    handler: (args) => websearchScrape(args),
  },
]

export function listTools() {
  return TOOLS.map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
  }))
}

export async function callTool(name: string, args: any) {
  const tool = TOOLS.find((t) => t.name === name)
  if (!tool) {
    return textResult(`Unknown tool: ${name}. `, true)
  }
  try {
    const forced = args?.provider ? String(args.provider) : null
    const effective = forced ? { ...args, provider: undefined } : args
    const result = forced ? await forcedCall(tool.name, forced, effective) : await tool.handler(effective)
    return resultContent(result)
  } catch (e: any) {
    return textResult(String(e?.message ?? e), true)
  }
}

// Screenshot results carry `image: {mimeType, data}` per result; emit those as
// MCP image content blocks and keep the JSON metadata block free of base64.
// `structuredContent` carries the same object so Code Mode hosts can treat the
// result as structured data instead of re-parsing the text block.
function resultContent(result: any) {
  const images: { type: "image"; data: string; mimeType: string }[] = []
  let printable = result
  if (Array.isArray(result?.results) && result.results.some((r: any) => r?.image)) {
    printable = {
      ...result,
      results: result.results.map((r: any) => {
        if (!r?.image) return r
        images.push({ type: "image", data: r.image.data, mimeType: r.image.mimeType })
        const rest: Record<string, any> = { ...r }
        delete rest.image
        return rest
      }),
    }
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify(printable, null, 2) }, ...images],
    structuredContent: printable,
  }
}

async function forcedCall(toolName: string, provider: string, args: any) {
  const mods: Record<string, any> = await import("./providers.ts")
  if (toolName === "search" && !mods.searchSupports(provider, args)) {
    throw new Error(
      `provider '${provider}' cannot honor the requested filter(s): ${mods.requestedSearchFilters(args).join(", ")}`,
    )
  }
  if (toolName === "scrape" && !mods.scrapeSupports(provider, args)) {
    throw new Error(`provider '${provider}' cannot take screenshots — use provider 'llmproxy'`)
  }
  const keys = mods.loadKeys()
  const key = (keys as Record<string, string | null>)[provider]
  if (toolName === "search" && provider === "duckduckgo") {
    return mods.ddgSearchN(args)
  }
  if (toolName === "scrape" && provider === "duckduckgo") {
    return mods.directScrapeN(args)
  }
  if (!key && provider !== "duckduckgo" && provider !== "llmproxy") {
    throw new Error(`provider '${provider}' has no API key configured`)
  }
  const fn = `${provider}${toolName === "search" ? "Search" : "Scrape"}N`
  return mods[fn](args, key)
}

export function keyStatus() {
  return chainStatus()
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) }
}

# search-mcp

Zero-dependency MCP stdio server for web search + URL scraping with
**automatic provider fallback**. Runs on Bun 1.x — no npm dependencies.

The LLM sees exactly **2 tools**; if a provider is over quota, unauthorized,
or errors, the server silently falls through the chain — no wasted model
round-trips:

```
search : llmproxy → tavily → tinyfish → exa → duckduckgo (keyless)
scrape : llmproxy → tavily → tinyfish → exa → direct fetch (keyless)
```

The first hop is our llm-proxy (`/api/search`, `/api/scrape` — TinyFish →
Tavily → Exa failover, ranking, filters, circuit breaker). Local providers
stay as fallbacks if the proxy is unreachable or fails. The response JSON
reports the chain step that served the request in `provider` (`llmproxy`
when the proxy served it); the proxy's own upstream winner is passed through
as `upstream` (search) / `served_by` per result (scrape).

## Tools

| Tool | Args | Behavior |
|---|---|---|
| `search` | `query` (req), `max_results` (default 5), `recency`, `date_from`, `date_to`, `date_strict`, `snippet_length`, `detail`, `language`, `location`, `include_domains[]`, `exclude_domains[]`, `provider` (force) | Normalized `{provider, upstream?, results:[{title,url,snippet}], count, limit?, empty_reason?, stats?, filters?}` — the llm-proxy's filter/fairness reporting (applied, applied_by, truncation notes, date_mode) is passed through verbatim |
| `scrape` | `urls` (1-10, req), `format` (`json`/`text`/`screenshot`/`image`), `depth` (`auto`/`basic`/`advanced`), `only_main_content` (default true), `screenshot` (`viewport`/`full`), `full_page`, `provider` (force) | Normalized `{provider, results:[{url,title?,content,published?,extraction?,chars?,served_by?,screenshot?,screenshot_full_page?,image?}]}`; content capped at 60k chars/URL |

`provider` forces one backend (clean error if its key is missing) — otherwise
the fallback chain runs: missing key → skip; any error → next provider.

### Rich llm-proxy parameters

The llm-proxy hop forwards the full `/api/search` and `/api/scrape` surface:

- **search**: `date_from`/`date_to` (explicit YYYY-MM-DD range, wins over
  `recency`), `date_strict` (local enforcement, drops undated results),
  `snippet_length` (120–2000), `detail` (`short|medium|long|full`),
  `language`, `location` (proxy defaults: `fr` / `FR`).
- **scrape**: `format` (`text` returns plain text; `screenshot`/`image`
  returns an MCP image content block), `depth` (`auto` climbs basic →
  advanced on empty content; `basic`/`advanced` pin Tavily's extraction
  depth), `only_main_content=false` (raw provider body), `screenshot` /
  `full_page` (returns the screenshot URL in `screenshot`; data-URI
  screenshots from PageSpeed Insights become MCP image content blocks
  instead of base64 in the JSON text). On the proxy's 422 `no_main_content`
  the client retries once with `onlyMainContent=false` automatically.

Requested filters are **hard requirements**, mirroring the proxy's 422 rule:
a provider that cannot honor a filter kind (e.g. `date_strict` outside
llmproxy, screenshots outside llmproxy) is skipped, and when no configured
provider can honor the request the call fails explicitly instead of
returning unfiltered results. Capabilities: `sites` (all), `exclude_sites`
(not tinyfish), relative `recency` (all), explicit `date_from`/`date_to`
(llmproxy, exa), `date_strict`/`snippet_length`/`detail`/`language`/
`location` (llmproxy only), screenshots (llmproxy only). Non-llmproxy
mapping: exa gets `date_from`/`date_to` (`startPublishedDate`/
`endPublishedDate`), tavily gets `recency` → `time_range` and `depth` →
`extract_depth`.

## Keys and proxy config

Read once at startup; resolution order: env var, then the opencode auth store
(`websearch-tavily` / `websearch-exa` / `websearch-tinyfish` API entries in
`<xdg data dir>/opencode/auth.json` — these are what the opencode settings UI
writes), then a `~/.<name>` file (legacy, e.g. `~/.tavily` from the tavicli
convention):

- `TAVILY_API_KEY` or `websearch-tavily` or `~/.tavily`
- `EXA_API_KEY` or `websearch-exa` or `~/.exa`
- `TINYFISH_API_KEY` or `websearch-tinyfish` or `~/.tinyfish` (agent.tinyfish.ai/api-keys)

The llm-proxy hop needs no MCP config on the fleet: it reads the same
`camalolo` provider settings opencode already has —
`provider.camalolo.options.baseURL` / `apiKey` in
`~/.config/opencode/opencode.json` (or `OPENCODE_CONFIG`), and the
`camalolo` auth-store entry in `<xdg data dir>/opencode/auth.json` when the
key lives there instead. A trailing `/api/v1` on the base URL is stripped:
the server calls `<base>/api/search` and `<base>/api/scrape`.
`LLM_PROXY_URL` and `LLM_PROXY_API_KEY` override both; without a key the
proxy request goes unauthenticated (works on the LAN bypass, 401/403
elsewhere and falls through). If no base URL is configured at all the
llmproxy hop is skipped entirely.

Missing keys don't disable the tools — the keyless fallbacks
(duckduckgo HTML search, direct fetch) always work.

`SEARCH_MCP_CHAIN=tavily,duckduckgo` (comma list) overrides the provider
order, e.g. to disable the proxy or a provider host-wide.

`LLM_PROXY_URL`, `LLM_PROXY_API_KEY`, and `SEARCH_MCP_CHAIN` are the only
knobs.

## Run

```sh
bun run src/index.ts        # stdio MCP server
bun run test                # validation suite (live tavily/DDG/direct + fake-key fallbacks)
```

opencode runs it straight from this checkout (this repo lives at the fleet's
Sources location on every host); no build step, no binaries:

```json
{
  "mcp": {
    "websearch": {
      "type": "local",
      "command": ["bun", "<repo>/tools/search-mcp/src/index.ts"],
      "enabled": true
    }
  }
}
```

opencode tool IDs become `websearch_search` and `websearch_scrape`
(`<server>_<tool>`, McpCatalog.toolName). Do NOT set `timeout` in the mcp
entry — opencode applies that value to tool **calls** too (mcp/index.ts
requestTimeout → code-mode.ts:156) and the fallback chain can exceed 10s;
omitting it yields the SDK default 60s.

## Notes

- Protocol: newline-delimited JSON-RPC 2.0 over stdio; echoes the client's
  `protocolVersion`. stdout carries protocol only; diagnostics → stderr.
- TinyFish has no plain REST API — the server speaks a minimal MCP-client
  (initialize → tools/call) to `https://agent.tinyfish.ai/mcp` with the key
  as `X-API-Key`, one fresh session per call.
- DuckDuckGo search scrapes `html.duckduckgo.com/html/` (POST, browser UA,
  uddg redirect decoding, anomaly-page detection).
- Direct fetch strips script/style/tags, decodes entities, follows redirects.
- All upstream calls: 30s timeout; errors surface in-band as `isError` with
  a per-provider breakdown when the whole chain fails.

## Layout

```
src/index.ts      MCP stdio protocol loop + dispatch
src/tools.ts      the 2 tool schemas + forced-provider handling
src/websearch.ts  fallback chains + SEARCH_MCP_CHAIN env
src/providers.ts  llm-proxy REST, tavily/exa REST, tinyfish MCP-client, ddg/direct
test/stdio-test.ts  end-to-end suite (incl. mock llm-proxy)
```

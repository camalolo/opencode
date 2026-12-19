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
when the proxy served it; the proxy's own winner is visible in its admin/logs).

## Tools

| Tool | Args | Behavior |
|---|---|---|
| `websearch_search` | `query` (req), `max_results` (default 5), `recency` (day/week/month/year), `include_domains[]`, `exclude_domains[]`, `provider` (force) | Normalized `{provider, results:[{title,url,snippet}]}` |
| `websearch_scrape` | `urls` (1-10, req), `provider` (force) | Normalized `{provider, results:[{url,title?,content}]}`; content capped at 60k chars/URL |

`provider` forces one backend (clean error if its key is missing) — otherwise
the fallback chain runs: missing key → skip; any error → next provider.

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
knobs; the proxy hop also passes `sites`, `exclude_sites`, and `date`
(recency) through to `/api/search`.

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

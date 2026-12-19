#!/usr/bin/env bun
// search-mcp validation: spawns the server over stdio and exercises the MCP
// protocol plus the unified websearch fallback chains end to end.
//
//  A (real env):          2 tools listed; live search + scrape (llmproxy first when configured); forced-provider modes
//  B (exa fake, exa→ddg): exa 401 → live DuckDuckGo fallback
//  C (tinyfish fake):     tinyfish 401 → live DuckDuckGo fallback
//  D (exa fake, scrape):  exa 401 → live direct-fetch fallback
//  E (mock llm-proxy):    request/arg mapping, forced provider, 500 error surfacing
//  F (no keys/config):    forced provider without config fails cleanly
//
// Exit code 0 = all pass.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REPO = import.meta.dir + "/.."
let failures = 0

function ok(cond: boolean, label: string) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`)
  if (!cond) failures++
}

class Server {
  proc: any
  private pending = new Map<number, { resolve: (v: any) => void; timer: ReturnType<typeof setTimeout> }>()
  private nextId = 1
  private buf = ""

  constructor(env: Record<string, string>) {
    this.proc = Bun.spawn(["bun", "run", "src/index.ts"], {
      cwd: REPO,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, ...env },
    })
    void this.readLoop()
  }

  private async readLoop() {
    const dec = new TextDecoder()
    for await (const chunk of this.proc.stdout) {
      this.buf += dec.decode(chunk, { stream: true })
      let idx: number
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx).trim()
        this.buf = this.buf.slice(idx + 1)
        if (!line) continue
        try {
          const msg = JSON.parse(line)
          const p = this.pending.get(msg.id)
          if (p) {
            clearTimeout(p.timer)
            this.pending.delete(msg.id)
            p.resolve(msg)
          }
        } catch {
          console.log(`WARN  unparseable line: ${line.slice(0, 200)}`)
        }
      }
    }
  }

  request(method: string, params?: any, timeoutMs = 90_000): Promise<any> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`timeout: ${method} (id ${id})`))
      }, timeoutMs)
      this.pending.set(id, { resolve, timer })
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + "\n")
    })
  }

  notify(method: string) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n")
  }

  async stop() {
    try {
      this.proc.stdin.end()
    } catch {}
    await Promise.race([this.proc.exited, new Promise((r) => setTimeout(r, 2000))])
    if (this.proc.exitCode === null) this.proc.kill()
  }
}

async function init(s: Server) {
  const res = await s.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "stdio-test", version: "0.0.1" },
  })
  return res.result
}

function payload(resp: any): any {
  const text = resp?.result?.content?.map((c: any) => c?.text ?? "").join("") ?? ""
  try {
    return JSON.parse(text)
  } catch {
    return { __raw: text }
  }
}

async function main() {
  // ------------------------------------------------------------- A: real env
  console.log("\n== A: real environment (llmproxy first when configured) ==")
  const a = new Server({})
  try {
    const initA = await init(a)
    ok(initA?.serverInfo?.name === "search-mcp" && initA?.serverInfo?.version === "0.2.0", `initialize: ${initA?.serverInfo?.name}@${initA?.serverInfo?.version}`)

    const listA = await a.request("tools/list")
    const namesA: string[] = listA.result.tools.map((t: any) => t.name)
    ok(JSON.stringify(namesA) === JSON.stringify(["search", "scrape"]), `tools/list: exactly 2 inner tools (${namesA.join(", ")})`)

    const sr = await a.request("tools/call", {
      name: "search",
      arguments: { query: "Bun JavaScript runtime", max_results: 3 },
    })
    ok(!sr.result?.isError, "search: no isError")
    const sj = payload(sr)
    ok(
      ["llmproxy", "tavily", "tinyfish", "exa", "duckduckgo"].includes(sj?.provider),
      `search: served by ${sj?.provider}`,
    )
    ok(Array.isArray(sj?.results) && sj.results.length >= 1 && !!sj.results[0]?.url, `search: ${sj?.results?.length} results, first=${sj?.results?.[0]?.url ?? "?"}`)

    const er = await a.request("tools/call", {
      name: "scrape",
      arguments: { urls: ["https://bun.com"] },
    })
    ok(!er.result?.isError, "scrape: no isError")
    const ej = payload(er)
    ok(
      ["llmproxy", "tavily", "tinyfish", "exa", "direct"].includes(ej?.provider),
      `scrape: served by ${ej?.provider}`,
    )
    ok((ej?.results?.[0]?.content ?? "").length > 200, `scrape: ${ej?.results?.[0]?.content?.length ?? 0} bytes from ${ej?.results?.[0]?.url}`)

    // forced tavily still works
    const ft = await a.request("tools/call", {
      name: "search",
      arguments: { query: "opencode documentation", provider: "tavily" },
    })
    ok(!ft.result?.isError && payload(ft)?.provider === "tavily", "forced tavily: works")

    const uk = await a.request("tools/call", { name: "no_such_tool", arguments: {} })
    ok(uk.result?.isError === true, "unknown tool: isError=true")
    const unknownMethod = await a.request("resources/read", { uri: "file:///x" })
    ok(unknownMethod?.error?.code === -32601, "unknown method: -32601")
  } finally {
    await a.stop()
  }

  // ------------------------------------------- B: exa fake → live DDG search
  console.log("\n== B: SEARCH_MCP_CHAIN=exa,duckduckgo + fake EXA (auth-fail fallback) ==")
  const b = new Server({ SEARCH_MCP_CHAIN: "exa,duckduckgo", EXA_API_KEY: "fake-key-plumbing-test" })
  try {
    await init(b)
    const sr = await b.request("tools/call", { name: "search", arguments: { query: "example domain info" } })
    const sj = payload(sr)
    if (!sr.result?.isError) {
      ok(sj?.provider === "duckduckgo", `search: fell back to ${sj?.provider}`)
      ok(Array.isArray(sj?.results) && sj.results.length >= 1 && !!sj.results[0]?.url, `search: ${sj?.results?.length} ddg results`)
    } else {
      // ddg may be IP-tempered; the chain must still show correct order + propagated errors
      const raw = sr.result?.content?.[0]?.text ?? ""
      ok(/exa:.*401[\s\S]*duckduckgo:/.test(raw), `search: chain order + errors propagated (ddg tempered) — ${raw.slice(0, 90)}…`)
    }
  } finally {
    await b.stop()
  }

  // --------------------------------------- C: tinyfish fake → live DDG search
  console.log("\n== C: SEARCH_MCP_CHAIN=tinyfish,duckduckgo + fake TINYFISH ==")
  const c = new Server({ SEARCH_MCP_CHAIN: "tinyfish,duckduckgo", TINYFISH_API_KEY: "fake-key-plumbing-test" })
  try {
    await init(c)
    const sr = await c.request("tools/call", { name: "search", arguments: { query: "bun runtime" } })
    const sj = payload(sr)
    if (!sr.result?.isError) {
      ok(sj?.provider === "duckduckgo", `search: tinyfish 401 → ${sj?.provider}`)
    } else {
      const raw = sr.result?.content?.[0]?.text ?? ""
      ok(/tinyfish:.*401[\s\S]*duckduckgo:/.test(raw), `search: tinyfish attempted → ddg tempered (order correct) — ${raw.slice(0, 90)}…`)
    }
  } finally {
    await c.stop()
  }

  // --------------------------------------- D: exa fake → live direct scrape
  console.log("\n== D: scrape fallback to direct fetch ==")
  const d = new Server({ SEARCH_MCP_CHAIN: "exa,duckduckgo", EXA_API_KEY: "fake-key-plumbing-test" })
  try {
    await init(d)
    const sr = await d.request("tools/call", { name: "scrape", arguments: { urls: ["https://example.com"] } })
    ok(!sr.result?.isError, "scrape: no isError despite exa 401")
    const sj = payload(sr)
    ok(sj?.provider === "direct", `scrape: fell back to ${sj?.provider}`)
    ok(/Example Domain/.test(sj?.results?.[0]?.content ?? ""), "scrape: direct fetch got real page content")
  } finally {
    await d.stop()
  }

  // --------------------------------------------- E: mock llm-proxy (deterministic)
  console.log("\n== E: mock llm-proxy (request/arg mapping + forced provider + 500) ==")
  const seen: { path: string; auth: string | null; body: any }[] = []
  const mock = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const body = (req.method === "POST" ? await req.json().catch(() => null) : null) as any
      seen.push({ path: url.pathname, auth: req.headers.get("authorization"), body })
      if (url.pathname === "/api/search") {
        if (body?.query === "explode") {
          return Response.json({ error: { message: "boom" } }, { status: 500 })
        }
        return Response.json({
          results: [{ title: "Proxy Result", url: "https://example.org/proxy", snippet: "proxy snippet" }],
          query: body?.query,
          provider: "mock",
          count: 1,
          limit: body?.limit ?? 8,
        })
      }
      if (url.pathname === "/api/scrape") {
        return Response.json({
          url: body?.url,
          title: "Proxy Page",
          content: `proxy content for ${body?.url}`,
          provider: "mock",
        })
      }
      return new Response("not found", { status: 404 })
    },
  })
  // `/api/v1` suffix proves provider-baseURL normalization.
  const proxyClient = new Server({
    LLM_PROXY_URL: `http://127.0.0.1:${mock.port}/api/v1`,
    LLM_PROXY_API_KEY: "test-proxy-key",
    SEARCH_MCP_CHAIN: "llmproxy",
  })
  try {
    await init(proxyClient)
    const sr = await proxyClient.request("tools/call", {
      name: "search",
      arguments: {
        query: "proxy test",
        max_results: 3,
        recency: "week",
        include_domains: ["example.org"],
        exclude_domains: ["bad.org"],
      },
    })
    const sj = payload(sr)
    ok(!sr.result?.isError, "mock search: no isError")
    ok(
      sj?.provider === "llmproxy" && sj?.results?.[0]?.url === "https://example.org/proxy",
      `mock search: served by ${sj?.provider}`,
    )
    const reqSearch = seen.find((r) => r.path === "/api/search")
    ok(reqSearch?.auth === "Bearer test-proxy-key", "mock search: bearer auth sent")
    ok(
      reqSearch?.body?.query === "proxy test" &&
        reqSearch.body.limit === 3 &&
        reqSearch.body.date === "week" &&
        JSON.stringify(reqSearch.body.sites) === JSON.stringify(["example.org"]) &&
        JSON.stringify(reqSearch.body.exclude_sites) === JSON.stringify(["bad.org"]),
      `mock search: args mapped (${JSON.stringify(reqSearch?.body)})`,
    )

    const er = await proxyClient.request("tools/call", {
      name: "scrape",
      arguments: { urls: ["https://a.test/x", "https://b.test/y"] },
    })
    const ej = payload(er)
    ok(
      !er.result?.isError && ej?.provider === "llmproxy" && ej?.results?.length === 2,
      `mock scrape: ${ej?.results?.length} results via ${ej?.provider}`,
    )
    ok(
      ej?.results?.[0]?.title === "Proxy Page" && /proxy content for https:\/\/a\.test\/x/.test(ej?.results?.[0]?.content ?? ""),
      "mock scrape: title + content mapped",
    )
    ok(seen.filter((r) => r.path === "/api/scrape").length === 2, "mock scrape: one POST per url")

    const ft = await proxyClient.request("tools/call", {
      name: "search",
      arguments: { query: "forced", provider: "llmproxy" },
    })
    ok(!ft.result?.isError && payload(ft)?.provider === "llmproxy", "forced llmproxy: works")

    const bad = await proxyClient.request("tools/call", { name: "search", arguments: { query: "explode" } })
    ok(
      bad.result?.isError === true && /llmproxy\/api\/search: HTTP 500/.test(bad.result?.content?.[0]?.text ?? ""),
      `mock search 500: clean isError (${bad.result?.content?.[0]?.text?.slice(0, 70)}…)`,
    )
  } finally {
    await proxyClient.stop()
    await mock.stop(true)
  }

  // ------------------------------------------- F: empty env (no keys / no config)
  console.log("\n== F: empty environment (forced provider without config) ==")
  const empty = mkdtempSync(join(tmpdir(), "search-mcp-test-"))
  const keylessClient = new Server({
    HOME: empty,
    USERPROFILE: empty,
    XDG_DATA_HOME: empty,
    OPENCODE_CONFIG: "",
    LLM_PROXY_URL: "",
    LLM_PROXY_API_KEY: "",
    TAVILY_API_KEY: "",
    EXA_API_KEY: "",
    TINYFISH_API_KEY: "",
    SEARCH_MCP_CHAIN: "",
  })
  try {
    await init(keylessClient)
    const fk = await keylessClient.request("tools/call", {
      name: "search",
      arguments: { query: "test", provider: "exa" },
    })
    ok(fk.result?.isError === true && /no API key/.test(fk.result?.content?.[0]?.text ?? ""), "forced exa without key: clean isError")
    const fp = await keylessClient.request("tools/call", {
      name: "search",
      arguments: { query: "test", provider: "llmproxy" },
    })
    ok(
      fp.result?.isError === true && /no base URL configured/.test(fp.result?.content?.[0]?.text ?? ""),
      "forced llmproxy without config: clean isError",
    )
  } finally {
    await keylessClient.stop()
    rmSync(empty, { recursive: true, force: true })
  }

  console.log(`\n${failures === 0 ? "ALL PASS" : `${failures} FAILURE(S)`}`)
  process.exit(failures === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error("test harness error:", e)
  process.exit(1)
})

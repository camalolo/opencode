// Minimal local OTLP/HTTP collector for opencode traces.
// Accepts /v1/traces (JSON) -> appends one JSONL line per span; /v1/logs -> accepted, discarded.
// The live file rotates on size or age into a gzip archive and old archives are
// pruned, so spans survive for days without unbounded disk use. No external deps.
//   PORT                env  listen port (default 4318)
//   TRACES_OUT          env  live output file (default ~/.local/share/opencode/log/traces.jsonl)
//   TRACES_ROTATE_BYTES env  rotate above this size (default 64MB)
//   TRACES_ROTATE_MS    env  rotate when the live file is older than this (default 1h)
//   TRACES_KEEP_DAYS    env  delete archives older than this (default 14)
//   TRACES_MAX_BYTES    env  delete oldest archives above this total (default 1.5GB)
import http from "node:http"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import zlib from "node:zlib"
import { pipeline } from "node:stream/promises"

const PORT = Number(process.env.PORT || 4318)
const OUT = process.env.TRACES_OUT || path.join(os.homedir(), ".local/share/opencode/log/traces.jsonl")
const DIR = path.dirname(OUT)
const ROTATE_BYTES = Number(process.env.TRACES_ROTATE_BYTES || 64 << 20)
const ROTATE_MS = Number(process.env.TRACES_ROTATE_MS || 60 * 60 * 1000)
const KEEP_DAYS = Number(process.env.TRACES_KEEP_DAYS || 14)
const MAX_BYTES = Number(process.env.TRACES_MAX_BYTES || 1.5 * 1024 ** 3)
const ATTR_ALLOW = /^(http|rpc|db|url|opencode|session|provider)\b/i

function flattenAttrs(attrs) {
  const out = {}
  if (!Array.isArray(attrs)) return out
  for (const a of attrs) {
    if (!ATTR_ALLOW.test(a.key)) continue
    const v = a.value ?? {}
    out[a.key] = v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? null
  }
  return out
}

let openedAt = Date.now()
let archiving = false

function prune() {
  let entries
  try {
    entries = fs.readdirSync(DIR)
  } catch {
    return
  }
  const files = entries
    .filter((name) => name.startsWith("traces-") && name.endsWith(".jsonl.gz"))
    .map((name) => {
      const file = path.join(DIR, name)
      try {
        return { file, info: fs.statSync(file) }
      } catch {
        return undefined
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs)
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000
  let total = 0
  for (const { file, info } of files) {
    total += info.size
    if (info.mtimeMs < cutoff || total > MAX_BYTES) fs.rmSync(file, { force: true })
  }
}

async function archive(file, stamp) {
  const target = path.join(DIR, `traces-${stamp}.jsonl.gz`)
  try {
    await pipeline(fs.createReadStream(file), zlib.createGzip({ level: 6 }), fs.createWriteStream(target))
    fs.rmSync(file, { force: true })
    prune()
  } catch (error) {
    console.error("trace archive failed:", error instanceof Error ? error.message : error)
  } finally {
    archiving = false
  }
}

function rotateIfNeeded() {
  if (archiving) return
  let size
  try {
    size = fs.statSync(OUT).size
  } catch {
    openedAt = Date.now()
    return
  }
  if (size < ROTATE_BYTES && Date.now() - openedAt < ROTATE_MS) return
  if (size === 0) {
    openedAt = Date.now()
    return
  }
  const rotating = `${OUT}.rotating`
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
  try {
    fs.renameSync(OUT, rotating)
    fs.writeFileSync(OUT, "")
    openedAt = Date.now()
    archiving = true
    void archive(rotating, stamp)
  } catch (error) {
    console.error("trace rotation failed:", error instanceof Error ? error.message : error)
  }
}

fs.mkdirSync(DIR, { recursive: true })
prune()

let spans = 0
const server = http.createServer((req, res) => {
  const chunks = []
  req.on("data", (c) => chunks.push(c))
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end("{}")
    if (req.url?.startsWith("/v1/logs")) return // logs accepted, not persisted
    if (!req.url?.startsWith("/v1/traces")) return
    let body
    try {
      body = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      return
    }
    const lines = []
    for (const rs of body.resourceSpans ?? []) {
      for (const ss of rs.scopeSpans ?? []) {
        for (const s of ss.spans ?? []) {
          lines.push(
            JSON.stringify({
              ts: Number(BigInt(s.startTimeUnixNano || 0) / 1000000n),
              name: s.name,
              dur: Number(BigInt(s.endTimeUnixNano || 0) - BigInt(s.startTimeUnixNano || 0)) / 1e6,
              trace: s.traceId,
              span: s.spanId,
              parent: s.parentSpanId ?? null,
              attrs: flattenAttrs(s.attributes),
            }),
          )
        }
      }
    }
    if (!lines.length) return
    rotateIfNeeded()
    fs.appendFileSync(OUT, lines.join("\n") + "\n")
    spans += lines.length
  })
})
server.listen(PORT, "127.0.0.1", () => {
  console.log(`otlp collector on http://127.0.0.1:${PORT} -> ${OUT}`)
})
setInterval(rotateIfNeeded, 60_000).unref()
setInterval(() => console.log(new Date().toISOString(), "spans collected:", spans), 60000).unref()

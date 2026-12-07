# Profiling toolset

Zero-dependency Node scripts for profiling an opencode server (any machine, any platform).
All accept a `BASE` env override (`export BASE=http://127.0.0.1:4096`).

## Request latency / load

- **bench.mjs** — latency benchmark over read-only endpoints (p50/p95/max per endpoint).
  `node bench.mjs [sessionID] [iterations=5] [--json]` · env `BASE`, `DIR` (project dir, default cwd)
- **loadgen.mjs** — sustained mixed load. `node loadgen.mjs [sessionID] [durationMs=15000] [concurrency=4]`
- **slow-report.mjs** — aggregate the server's slow-request log by normalized route
  (needs patch 03; threshold `OPENCODE_SLOW_REQUEST_MS`, default 250ms).
  `node slow-report.mjs [file]` · default `~/.local/share/opencode/log/slow-requests.jsonl`

## Traces (needs patch 04 + collector)

- **otlp-collector.mjs** — minimal OTLP/HTTP collector: `/v1/traces` → JSONL spans.
  The live file (`traces.jsonl`) rotates on size (64MB) or age (1h) into
  `traces-<UTC>.jsonl.gz` and archives are pruned (14 days / 1.5GB total), so
  spans survive for days.
  env `PORT` (default 4318), `TRACES_OUT` (default `~/.local/share/opencode/log/traces.jsonl`),
  `TRACES_ROTATE_BYTES`, `TRACES_ROTATE_MS`, `TRACES_KEEP_DAYS`, `TRACES_MAX_BYTES`.
  Run standalone (`node otlp-collector.mjs`) or as a systemd user unit
  (see `opencode-otlp.service` beside this README; point opencode at it with
  `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`).
  Sampling knob on the server: `OPENCODE_TRACE_RATIO` (default 1 = all spans).
- **trace-report.mjs** — inclusive/exclusive time by span name from a traces.jsonl.
  `node trace-report.mjs [file-or-dir] [topN=40]` · a directory reads all
  `traces*.jsonl` and `traces*.jsonl.gz` in it, so multi-day archives just work.

## CPU profiles (Bun)

Always-on sampler (server, opt-in):

- Set `OPENCODE_CPU_PROFILE_DIR` in the server environment and `opencode serve`
  samples JavaScriptCore at 1ms and writes one window file every 15 minutes
  (`OPENCODE_CPU_PROFILE_WINDOW_S`, default 900). Files rotate themselves
  (`OPENCODE_CPU_PROFILE_KEEP_DAYS` default 14, `OPENCODE_CPU_PROFILE_MAX_MB`
  default 256). Each file holds self/inclusive sample counts per function plus
  the hottest whole stacks. The first file covers the first minute after boot.
- **cpu-report.mjs** — aggregate those windows into self/inclusive time by function.
  `node cpu-report.mjs [dir] [hours=24] [topN=30] [--stacks]`

On-demand deep dives (process restart required):

- **analyze.mjs** — self-time by function/module from a `.cpuprofile`.
  `node analyze.mjs <file.cpuprofile> [topN=40]`
- **stacks.mjs** — aggregated stack paths for chosen functions.
  `node stacks.mjs <file.cpuprofile> [functionName ...]`
- **cdp-exit.mjs** — cleanly exit a `BUN_INSPECT=ws://...` process so `--cpu-prof` flushes.
  `node cdp-exit.mjs ws://127.0.0.1:9229/prof`

## CPU-profiling gotchas (Bun)

- Flag is `--cpu-prof` (not `--cpu-profile`); profile flushes ONLY on clean exit
  (`process.exit`), not on SIGTERM/SIGINT — hence the always-on sampler above.
- Start server with `BUN_INSPECT=ws://127.0.0.1:9229/prof bun --cpu-prof ...`, then
  `node cdp-exit.mjs ws://127.0.0.1:9229/prof`.
- Inspector has no Profiler domain and no `/json` discovery; the WS path comes from the startup banner.
  `bun:jsc` does expose the sampling profiler (`startSamplingProfiler`,
  `samplingProfilerStackTraces`), which is what the in-process sampler uses.
- `perf record` is not useful on the Bun binary: its JIT frames have no symbols.


## Database

- **fts-check.mjs** — FTS5 integrity check (index vs content table). Run with
  **bun**, never the system sqlite3 CLI: opencode's writer (bun's bundled
  SQLite, currently 3.53) writes segment data that older engines misparse, so
  an old CLI reports bogus "malformed" verdicts.
  `bun fts-check.mjs ~/.local/share/opencode/opencode-search.db` (exit 0 = exact)
- **Session-index throughput / latency**: `packages/opencode/script/bench-session-index.ts`
  (bench + CPU-profile harness for the transcript search indexer; see its
  header comment for usage).

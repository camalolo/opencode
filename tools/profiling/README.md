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

## Streaming benchmark (throwaway instance)

- **stream-bench/run.sh** — the default way to validate a change that touches
  streaming/prompt/processor hot paths before committing: boots an isolated
  opencode instance (own port 4097, isolated XDG dirs under
  `${BENCH_DIR:-/tmp/opencode/stream-bench}/<label>`, no channel db) against
  **mock-llm.ts** (OpenAI-compatible SSE stub, port 4098, `MOCK_CHUNKS=600`).
  It runs one warmup plus three measured prompts and prints JSON per prompt:
  `cpu_ms` from the server's `/proc/<pid>/stat`, `wall_ms`, SSE
  `message.part.delta` frame count, persisted text length + exact-text check.
  `./run.sh <label>` (repo root) · env `MOCK_CHUNKS`, `MOCK_DELAY_MS`,
  `SRV_PORT`, `MOCK_PORT`, `BENCH_DIR`, `SEED_MESSAGES`, `SEED_TOOL_EVERY`,
  `SEED_TOOL_CHARS`, `SAME_SESSION`, `SETTLE_S`.
  `SEED_MESSAGES=N` pre-seeds each prompt's session with N synthetic messages
  (via **seed-session.ts**, written straight into the isolated db) so
  O(history) paths like history loads and diff summaries are exercised; pair it
  with `SETTLE_S=1.5` so forked turn-end work lands before `cpu_ms` is read
  (without a settle, `cpu_ms` stops at the response and misses the fork).
  `SEED_TOOL_EVERY=N` attaches a completed tool part (output
  `SEED_TOOL_CHARS`, default 4000 chars) to every Nth seeded message so prune
  has real output to mark, and `SAME_SESSION=1` keeps one seeded session for
  all prompts so second-run work (prune markers) is measured on `a/b/c`;
  together they show compaction prune going from a full-history walk to a
  tail page.
  Use min/median of tags `a/b/c`, not `warmup`: the first prompt after boot
  pays cold JIT/instance cost and is high-variance; the shared box also
  fluctuates, so compare the minimum across a couple of runs. It unsets
  `OPENCODE_CPU_PROFILE_DIR`/`OTEL_EXPORTER_OTLP_ENDPOINT` so a dev shell's
  real profiling env can't leak into the throwaway instance, and kills the
  `bun run` child with a bracketed `pkill` pattern.
  Swap variants with `git stash push -u -- packages/opencode/src/session/processor.ts`
  and compare; delete `${BENCH_DIR}` freely.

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
  Sampling knobs on the server: `OPENCODE_TRACE_RATIO` (default 1 = all spans;
  OTel parent-based ratio) and `OPENCODE_TRACE_SQL` (`1` records per-statement
  `sql.execute` spans - off by default because they are ~40-50% of all spans
  and their CPU cost is already visible in the CPU profiler).
- **trace-report.mjs** — inclusive/exclusive time by span name from a traces.jsonl.
  `node trace-report.mjs [file-or-dir] [topN=40]` · a directory reads all
  `traces*.jsonl` and `traces*.jsonl.gz` in it, so multi-day archives just work.

## CPU profiles (Bun)

Price-vs-value sampler (server, fleet-default OFF since 2026-12-12):

- DISABLED on the fleet since 2026-12-12 (user decision) together with OTLP
  span export; the drop-in lines are commented, the collector service is
  stopped+disabled, and the collected data is kept. Re-enable by uncommenting
  the drop-in env lines, `systemctl --user daemon-reload`, and restarting.
- Set `OPENCODE_CPU_PROFILE_DIR` in the server environment and `opencode serve`
  samples JavaScriptCore and writes one window file every 15 minutes. The
  cadence follows session drains (`Idle.busy()`), plus the first 5 minutes
  after boot: 1ms while a session executes, one sample every 5s otherwise.
  It deliberately ignores mark-based activity (UI reconnects/resyncs, deploy
  polling and background event publication all call `Idle.mark()` and would
  pin full rate forever). The fixed 1ms cadence costs ~2-2.5% CPU even on a
  sleeping process (JSC samples on a native thread whose CPU is invisible to
  its own profiles), and 500ms still cost 1.6% on home because each sample of
  a deep server stack takes ~10-20ms, while 5s costs ~0.1%.
  Retuning drops undrained samples, so each window reports a single
  `intervalMs`; the report weights samples by it.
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

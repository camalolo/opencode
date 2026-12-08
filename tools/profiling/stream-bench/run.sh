#!/usr/bin/env bash
# Streaming benchmark on a throwaway opencode instance: isolated XDG dirs,
# own port, no channel db, against the mock streaming LLM (mock-llm.ts).
# Prints one JSON line per prompt: cpu_ms (server /proc stat), wall_ms,
# SSE message.part.delta frame count, persisted text length/equality.
# Usage: ./run.sh <label>   env: MOCK_CHUNKS, MOCK_DELAY_MS, SRV_PORT, MOCK_PORT, BENCH_DIR, BENCH_OTLP,
#                               SEED_MESSAGES (pre-seed the session with N messages), SEED_TOOL_EVERY,
#                               SEED_TOOL_CHARS, SAME_SESSION (1 = one seeded session for all prompts), SETTLE_S
set -euo pipefail
label="${1:-run}"
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd "$script_dir/../../.." && pwd)
root="${BENCH_DIR:-/tmp/opencode/stream-bench}"
dir=$root/$label
srv_port="${SRV_PORT:-4097}"
mock_port="${MOCK_PORT:-4098}"
CLK_TCK=$(getconf CLK_TCK)

rm -rf "$dir"
mkdir -p "$dir"/{data,config,state,cache,work}

cat >"$dir/work/opencode.json" <<JSON
{
  "\$schema": "https://opencode.ai/config.json",
  "model": "test/test-model",
  "lsp": false,
  "formatter": false,
  "provider": {
    "test": {
      "name": "Test",
      "id": "test",
      "env": [],
      "npm": "@ai-sdk/openai-compatible",
      "models": {
        "test-model": {
          "id": "test-model",
          "name": "Test Model",
          "attachment": false,
          "reasoning": false,
          "temperature": false,
          "tool_call": true,
          "release_date": "2025-01-01",
          "limit": { "context": 100000, "output": 10000 },
          "cost": { "input": 0, "output": 0 },
          "options": {}
        }
      },
      "options": { "apiKey": "test-key", "baseURL": "http://127.0.0.1:$mock_port/v1" }
    }
  }
}
JSON

cd "$repo_root"
MOCK_CHUNKS="${MOCK_CHUNKS:-600}" MOCK_DELAY_MS="${MOCK_DELAY_MS:-1}" bun "$script_dir/mock-llm.ts" "$mock_port" >"$dir/mock.log" 2>&1 &
mockpid=$!
# BENCH_OTLP=<url> turns tracing on against that collector (to measure span
# cost); unset keeps the instance tracing-free.
otel_args=(-u OTEL_EXPORTER_OTLP_ENDPOINT)
[ -n "${BENCH_OTLP:-}" ] && otel_args=(OTEL_EXPORTER_OTLP_ENDPOINT="$BENCH_OTLP")
env -u OPENCODE_CPU_PROFILE_DIR "${otel_args[@]}" \
  XDG_DATA_HOME="$dir/data" XDG_CONFIG_HOME="$dir/config" XDG_STATE_HOME="$dir/state" XDG_CACHE_HOME="$dir/cache" \
  OPENCODE_DISABLE_CHANNEL_DB=1 \
  bun run --conditions=browser packages/opencode/src/index.ts serve --port "$srv_port" --hostname 127.0.0.1 \
  >"$dir/server.log" 2>&1 &
srvpid=$!
cleanup() {
  kill "$srvpid" "$mockpid" 2>/dev/null || true
  sleep 1
  # the `bun run` wrapper can leave the bun child behind; free the port
  pkill -f "index.ts serve --port $srv_port" 2>/dev/null || true
  kill -9 "$srvpid" "$mockpid" 2>/dev/null || true
}
trap cleanup EXIT

for _ in $(seq 1 120); do curl -sf "http://127.0.0.1:$srv_port/global/health" >/dev/null 2>&1 && break; sleep 1; done
curl -sf "http://127.0.0.1:$srv_port/global/health" >/dev/null || {
  echo "server did not start"
  tail -20 "$dir/server.log"
  exit 1
}

cpu_ticks() { awk '{print $14+$15}' "/proc/$srvpid/stat"; }

create_session() {
  local sid _ 
  for _ in $(seq 1 10); do
    sid=$(curl -s -H "x-opencode-directory: $dir/work" -H "content-type: application/json" \
      -X POST "http://127.0.0.1:$srv_port/session" -d '{}' |
      python3 -c 'import sys, json
try:
    print(json.load(sys.stdin)["id"])
except Exception:
    print("")') || true
    [ -n "${sid:-}" ] && {
      echo "$sid"
      return 0
    }
    sleep 2
  done
  echo "session create failed" >&2
  tail -20 "$dir/server.log" >&2
  return 1
}

# SEED_MESSAGES exercises O(history) paths with a long session; the messages
# are written straight into the isolated db (the session already exists).
seed_session() {
  [ -n "${SEED_MESSAGES:-}" ] || return 0
  bun "$script_dir/seed-session.ts" "$dir/data/opencode/opencode.db" "$1" "$SEED_MESSAGES"
}

# SAME_SESSION keeps one seeded session for every prompt, so work that only
# pays off on the second run (e.g. prune markers) is measured on a/b/c.
shared_sid=""
if [ "${SAME_SESSION:-}" = "1" ]; then
  shared_sid=$(create_session) || exit 1
  seed_session "$shared_sid"
fi

run_one() {
  local tag=$1 sid before after t0 t1 ssepid deltas _
  if [ -n "$shared_sid" ]; then
    sid=$shared_sid
  else
    sid=$(create_session) || exit 1
    seed_session "$sid"
  fi
  curl -sN -H "x-opencode-directory: $dir/work" "http://127.0.0.1:$srv_port/event" >"$dir/sse-$tag.txt" &
  ssepid=$!
  sleep 0.4
  before=$(cpu_ticks)
  t0=$(date +%s%N)
  curl -sf -H "x-opencode-directory: $dir/work" -H "content-type: application/json" \
    -X POST "http://127.0.0.1:$srv_port/session/$sid/message" \
    -d '{"agent":"build","model":{"providerID":"test","modelID":"test-model"},"parts":[{"type":"text","text":"stream test"}]}' \
    >"$dir/resp-$tag.json"
  t1=$(date +%s%N)
  # Forked turn-end work (e.g. diff summaries) lands after the response; settle
  # first so cpu_ms includes it instead of racing the fork.
  sleep "${SETTLE_S:-0}"
  after=$(cpu_ticks)
  sleep 0.4
  kill "$ssepid" 2>/dev/null || true
  deltas=$(grep -c '"type":"message.part.delta"' "$dir/sse-$tag.txt" || true)
  curl -sf -H "x-opencode-directory: $dir/work" "http://127.0.0.1:$srv_port/session/$sid/message" |
    python3 "$script_dir/measure.py" "$tag" "$before" "$after" "$t0" "$t1" "$deltas" "$CLK_TCK"
}

# The first prompt after boot pays cold JIT/instance cost; only tags a/b/c count.
run_one warmup
run_one a
run_one b
run_one c

export * as CpuProfile from "./cpu-profile"

import { Idle } from "@opencode-ai/core/idle"
import { mkdir, readdir, rename, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

/**
 * Adaptive CPU sampling for the server process.
 *
 * Bun's inspector has no Profiler domain and `--cpu-prof` only flushes on a
 * clean process exit, so a long-lived server cannot use either for periodic
 * snapshots. JavaScriptCore's own sampler (the engine behind `--cpu-prof`)
 * stays active until explicitly drained: `samplingProfilerStackTraces()`
 * returns every sample collected since the previous call and keeps sampling,
 * which is exactly what a rotating profiler needs.
 *
 * The sampler is not free: on a native sampling thread that never appears in
 * its own profiles, 1ms costs ~2% of a core, and even 500ms cost 1.6% on
 * home — each sample that lands on running JS walks a deep server stack
 * (~10-20ms on these cores), so cost tracks attempts, not wakeups. Re-calling
 * `startSamplingProfiler()` retunes the cadence in place (dropping undrained
 * samples), so the profiler follows mark-based activity (`Idle.active()`):
 * full 1ms cadence while requests and events keep marking (a working session
 * streams parts continuously) and for the first minutes after boot, one
 * sample every IDLE_INTERVAL_S (~0.1%) otherwise. Drains are not a usable
 * signal here: production prompts run the legacy SessionPrompt loop, so
 * `Idle.drainInc()` (V2 execution only) never fires. Each window keeps a
 * single cadence; a retune flushes the current bucket first.
 *
 * Enabled only when OPENCODE_CPU_PROFILE_DIR is set. Each window is written as
 * one JSON file with self/total sample counts per function and the hottest
 * whole stacks; tools/profiling/cpu-report.mjs aggregates them.
 */

const DRAIN_MS = 15_000
/** The first file covers only this long so a boot profile appears quickly. */
const FIRST_WINDOW_MS = 60_000
const DEFAULT_WINDOW_MS = 15 * 60_000
const DEFAULT_KEEP_DAYS = 14
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024

/** Seconds between samples while no session is executing (one sample every 5s). */
const IDLE_INTERVAL_S = 5
/** Full-rate window after start so boot work (scans, resumed turns) is profiled. */
const BOOT_GRACE_MS = 5 * 60_000
/** Seconds between samples while sessions are working. */
const ACTIVE_INTERVAL_S = 0.001
/** Sampling stays at full rate this long after the last marked activity. */
const ACTIVE_AFTER_MARK_MS = 60_000

const UNKNOWN_LINE = 4294967295

// Bun 1.4's runtime exposes the sampler but bun-types has not caught up yet.
declare module "bun:jsc" {
  /** Re-calling retunes the cadence in place and drops undrained samples. */
  function startSamplingProfiler(directory?: string, sampleInterval?: number): void
  function samplingProfilerStackTraces(): Snapshot
}

export interface FunctionTime {
  name: string
  url: string
  /** 1-based frame line; 0 when the engine does not know it. */
  line: number
  /** Samples whose leaf (currently executing) frame was this function. */
  self: number
  /** Samples with this function anywhere in the call stack. */
  total: number
}

export interface Bucket {
  from: number
  to: number
  samples: number
  interval: number
  functions: Map<string, FunctionTime>
  stacks: Map<string, number>
}

export interface Frame {
  name?: string
  sourceURL?: string
  line?: number
  column?: number
  category?: string
}

export interface Snapshot {
  /** Seconds between samples (JavaScriptCore samples at 1ms). */
  interval: number
  traces: ReadonlyArray<{ timestamp: number; frames: ReadonlyArray<Frame> }>
}

export interface Payload {
  version: 1
  start: string
  end: string
  samples: number
  intervalMs: number
  functions: FunctionTime[]
  stacks: { stack: string; samples: number }[]
}

export function empty(from: number, interval = ACTIVE_INTERVAL_S): Bucket {
  return { from, to: from, samples: 0, interval, functions: new Map(), stacks: new Map() }
}

/** Sampler cadence in seconds per sample for the given process state. */
export function cadence(quiet: boolean) {
  return quiet ? IDLE_INTERVAL_S : ACTIVE_INTERVAL_S
}

function key(frame: Frame) {
  return `${frame.name ?? "(anonymous)"}\t${frame.sourceURL ?? ""}\t${line(frame)}`
}

function line(frame: Frame) {
  return frame.line === undefined || frame.line === UNKNOWN_LINE ? 0 : frame.line
}

function entry(bucket: Bucket, frame: Frame) {
  const id = key(frame)
  const known = bucket.functions.get(id)
  if (known) return known
  const created = {
    name: frame.name ?? "(anonymous)",
    url: frame.sourceURL ?? "",
    line: line(frame),
    self: 0,
    total: 0,
  }
  bucket.functions.set(id, created)
  return created
}

/** Adds one drained sampler snapshot to a window bucket. */
export function aggregate(bucket: Bucket, snapshot: Snapshot) {
  if (snapshot.traces.length === 0) return
  bucket.interval = snapshot.interval || bucket.interval
  bucket.to = Date.now()
  for (const trace of snapshot.traces) {
    const leaf = trace.frames[0]
    if (!leaf) continue
    bucket.samples++
    entry(bucket, leaf).self++
    // A recursive function appears several times in one stack but counts once
    // towards inclusive samples, matching how callers see its cost.
    const seen = new Set<string>()
    for (const frame of trace.frames) {
      const id = key(frame)
      if (seen.has(id)) continue
      seen.add(id)
      entry(bucket, frame).total++
    }
    const stack = trace.frames
      .slice()
      .reverse()
      .map((frame) => frame.name ?? "(anonymous)")
      .join(" > ")
    bucket.stacks.set(stack, (bucket.stacks.get(stack) ?? 0) + 1)
  }
}

export function payload(bucket: Bucket, limit = 500): Payload {
  return {
    version: 1,
    start: new Date(bucket.from).toISOString(),
    end: new Date(bucket.to).toISOString(),
    samples: bucket.samples,
    intervalMs: bucket.interval * 1000,
    functions: [...bucket.functions.values()]
      .sort((a, b) => b.self - a.self || b.total - a.total)
      .slice(0, limit)
      .map((item) => ({ ...item })),
    stacks: [...bucket.stacks.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([stack, samples]) => ({ stack, samples })),
  }
}

/**
 * Window boundaries are scheduled, not measured from the previous write: a
 * drain that lands a few milliseconds after its boundary would otherwise never
 * reach a window that is a multiple of the drain interval (the timer fires
 * exactly DRAIN_MS apart, and the write itself costs a little time).
 *
 * Returns the next boundary, or undefined when no window is due yet.
 */
export function schedule(next: number, windowMs: number, now: number) {
  if (now < next) return undefined
  let boundary = next
  while (boundary <= now) boundary += windowMs
  return boundary
}

/** Writes one window file and drops files beyond the retention limits. */
export async function write(
  directory: string,
  bucket: Bucket,
  options: { keepDays?: number; maxBytes?: number } = {},
) {
  if (bucket.samples === 0) return
  await mkdir(directory, { recursive: true })
  const stamp = new Date(bucket.to).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")
  const target = join(directory, `cpu-${stamp}.json`)
  await writeFile(`${target}.tmp`, JSON.stringify(payload(bucket)))
  await rename(`${target}.tmp`, target)
  await prune(directory, options)
}

async function prune(directory: string, options: { keepDays?: number; maxBytes?: number }) {
  const keepDays = options.keepDays ?? DEFAULT_KEEP_DAYS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const names = (await readdir(directory)).filter((name) => name.startsWith("cpu-") && name.endsWith(".json"))
  const files = await Promise.all(
    names.map(async (name) => ({ name, info: await stat(join(directory, name)).catch(() => undefined) })),
  )
  files.sort((a, b) => (b.info?.mtimeMs ?? 0) - (a.info?.mtimeMs ?? 0))
  const cutoff = Date.now() - keepDays * 86_400_000
  let total = 0
  for (const file of files) {
    if (!file.info) continue
    total += file.info.size
    if (file.info.mtimeMs < cutoff || total > maxBytes) {
      await unlink(join(directory, file.name)).catch(() => {})
    }
  }
}

let started = false

/**
 * Starts the sampler in the current process. No-op unless
 * OPENCODE_CPU_PROFILE_DIR is set (and only the first call has an effect).
 *
 * Environment:
 * - OPENCODE_CPU_PROFILE_DIR      output directory (required to enable)
 * - OPENCODE_CPU_PROFILE_WINDOW_S seconds per file (default 900)
 * - OPENCODE_CPU_PROFILE_KEEP_DAYS retention by age (default 14)
 * - OPENCODE_CPU_PROFILE_MAX_MB   total retention by size (default 256)
 */
export function start() {
  if (started) return
  const directory = process.env.OPENCODE_CPU_PROFILE_DIR
  if (!directory) return
  started = true
  const windowMs = positive(process.env.OPENCODE_CPU_PROFILE_WINDOW_S, DEFAULT_WINDOW_MS / 1000) * 1000
  const options = {
    keepDays: positive(process.env.OPENCODE_CPU_PROFILE_KEEP_DAYS, DEFAULT_KEEP_DAYS),
    maxBytes: positive(process.env.OPENCODE_CPU_PROFILE_MAX_MB, DEFAULT_MAX_BYTES / 1024 / 1024) * 1024 * 1024,
  }
  void run(directory, windowMs, options).catch((error) => {
    console.warn("[cpu-profile] profiler disabled:", error instanceof Error ? error.message : error)
  })
}

function positive(value: string | undefined, fallback: number) {
  const parsed = value ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

async function run(directory: string, windowMs: number, options: { keepDays: number; maxBytes: number }) {
  // Bun-only API: importing it lazily keeps this module safe to load anywhere.
  const jsc = await import("bun:jsc")
  await mkdir(directory, { recursive: true })
  let interval = cadence(false)
  jsc.startSamplingProfiler(undefined, Math.round(interval * 1_000_000))
  console.log(
    `[cpu-profile] sampling to ${directory} (window ${windowMs / 1000}s, keep ${options.keepDays}d, max ${Math.round(options.maxBytes / 1024 / 1024)}MB, idle cadence ${IDLE_INTERVAL_S}s)`,
  )

  const startedAt = Date.now()
  let bucket = empty(startedAt, interval)
  let next = bucket.from + Math.min(FIRST_WINDOW_MS, windowMs)
  let busy = false
  const timer = setInterval(() => {
    if (busy) return
    busy = true
    void (async () => {
      try {
        aggregate(bucket, jsc.samplingProfilerStackTraces())
        const want = cadence(
          !Idle.active(ACTIVE_AFTER_MARK_MS) && Date.now() - startedAt >= BOOT_GRACE_MS,
        )
        if (want !== interval) {
          // Retuning drops undrained samples, so flush what the old cadence
          // collected; a window then reports a single interval.
          if (bucket.samples > 0) await write(directory, bucket, options)
          bucket = empty(Date.now(), want)
          jsc.startSamplingProfiler(undefined, Math.round(want * 1_000_000))
          // Samples captured between the drain above and this retune still
          // carry the old cadence; the retune does not drop them, and the new
          // bucket would relabel them with the slower interval. Discard.
          jsc.samplingProfilerStackTraces()
          interval = want
        }
        const boundary = schedule(next, windowMs, Date.now())
        if (boundary === undefined) return
        await write(directory, bucket, options)
        next = boundary
        bucket = empty(Date.now(), interval)
      } catch (error) {
        console.warn("[cpu-profile] drain failed:", error instanceof Error ? error.message : error)
      } finally {
        // Every sample taken since the aggregate above is the drain's own
        // work (aggregation, serialization, writes): the thread is
        // single-threaded, so no application code can run concurrently.
        // Discard it instead of billing the profiler to the application.
        jsc.samplingProfilerStackTraces()
        busy = false
      }
    })()
  }, DRAIN_MS)
  timer.unref()
}

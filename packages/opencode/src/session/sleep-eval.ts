export * as SleepEval from "./sleep-eval"

import { open, readdir, readFile, stat } from "node:fs/promises"
import { connect } from "node:net"
import path from "node:path"
import { Duration, Effect } from "effect"
import { ChildProcess } from "effect/unstable/process"
import type { AppProcess } from "@opencode-ai/core/process"
import { SleepCheck } from "@/tool/sleep-check"

const MAX_CAPTURE_BYTES = 64 * 1024
const URL_STATUS_TIMEOUT_MS = 12_000
const PORT_PROBE_TIMEOUT_MS = 5_000
const TAIL_LINES = 200
const TAIL_MAX_BYTES = 1024 * 1024

const defaultShell = () => (process.platform === "win32" ? (process.env.COMSPEC ?? "cmd.exe") : "/bin/sh")

export interface CheckResult {
  readonly exitCode?: number
  readonly output: string
  readonly timedOut: boolean
}

/** One evaluated check: the verdict plus the output worth showing the session. */
export interface CheckOutcome {
  readonly verdict: CheckVerdict
  readonly output: string
}

export type CheckVerdict =
  | { readonly kind: "met" }
  | { readonly kind: "unmet" }
  | { readonly kind: "broken"; readonly reason: string }

export type TypedCheck = Exclude<SleepCheck.Check, { readonly type: "custom" }>

export const isTypedCheck = (check: SleepCheck.Check): check is TypedCheck => check.type !== "custom"

/**
 * cmd.exe and PowerShell both report a missing command with "is not recognized"
 * (and cmd collapses the error to exit code 1, indistinguishable from "not met"
 * by exit code alone); POSIX shells print "command not found" and exit 127.
 */
const COMMAND_NOT_FOUND_PATTERNS = ["is not recognized", "command not found"]

const isTimeout = (error: AppProcess.AppProcessError) =>
  error.cause instanceof Error && error.cause.message === "Timed out"

/**
 * Interprets one check result against the sleep_until contract (exit 0 = met,
 * exit 1 = not met, anything else = broken). An unmet check must also prove it
 * is alive by producing output: a silent exit 1 is indistinguishable from a
 * dead or mis-suppressed check, so it counts as broken — which the arm-time
 * probe gate turns into a refusal to arm. Shared by the probe gate and the
 * background loop so both agree on what "broken" means.
 */
export const classifyCheck = (result: CheckResult): CheckVerdict => {
  if (result.timedOut) return { kind: "broken", reason: "the check timed out" }
  if (result.exitCode === undefined)
    return { kind: "broken", reason: result.output.trim() || "the check failed to run" }
  if (result.exitCode === 0) return { kind: "met" }
  if (result.exitCode === 127) return { kind: "broken", reason: "command not found (exit code 127)" }
  if (COMMAND_NOT_FOUND_PATTERNS.some((pattern) => result.output.includes(pattern)))
    return { kind: "broken", reason: `command not found (the shell reported it, exit code ${result.exitCode})` }
  if (result.exitCode === 1) {
    if (result.output.trim().length === 0)
      return {
        kind: "broken",
        reason:
          'silent check: exit 1 with no output. A healthy condition prints progress when unmet, e.g. append `|| echo "still waiting"` — a silent exit 1 is indistinguishable from a dead check.',
      }
    return { kind: "unmet" }
  }
  return { kind: "broken", reason: `exit code ${result.exitCode} (valid conditions exit 0 or 1)` }
}

/**
 * Judges the observe stage of a state check, whose exit code is meaningless —
 * it only prints the state document (e.g. `grep -q pattern file` legitimately
 * exits 1 when the pattern is absent). Broken therefore means "produced no
 * state at all": timeout, spawn failure, or a missing command. Returns the
 * problem, or undefined when the observe ran fine.
 */
export const observeProblem = (result: CheckResult): string | undefined => {
  if (result.timedOut) return "the observe timed out"
  if (result.exitCode === undefined) return result.output.trim() || "the observe failed to run"
  if (result.exitCode === 127) return "command not found (exit code 127)"
  if (COMMAND_NOT_FOUND_PATTERNS.some((pattern) => result.output.includes(pattern)))
    return `command not found (the shell reported it, exit code ${result.exitCode})`
  return undefined
}

const run = Effect.fnUntraced(function* (
  appProcess: AppProcess.Interface,
  command: ChildProcess.Command,
  options: { readonly timeoutMs: number; readonly stdin?: string },
) {
  return yield* appProcess
    .run(command, {
      combineOutput: true,
      timeout: Duration.millis(options.timeoutMs),
      maxOutputBytes: MAX_CAPTURE_BYTES,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    })
    .pipe(
      Effect.map((result) => ({
        exitCode: result.exitCode,
        output: result.output?.toString("utf8") ?? "",
        timedOut: false,
      })),
      Effect.catchTag("AppProcessError", (error: AppProcess.AppProcessError) =>
        Effect.succeed({
          exitCode: undefined,
          output: isTimeout(error) ? "check timed out" : String(error.cause instanceof Error ? error.cause.message : error),
          timedOut: isTimeout(error),
        }),
      ),
    )
})

/** Runs a shell snippet through the platform's default shell (cmd.exe on Windows, /bin/sh elsewhere). */
export const runShell = Effect.fn("SleepEval.runShell")(function* (
  appProcess: AppProcess.Interface,
  input: {
    readonly condition: string
    readonly cwd: string
    readonly shell?: string
    readonly timeoutMs: number
    /** Text piped into the check's stdin (state documents, met examples). */
    readonly stdin?: string
  },
) {
  const command = ChildProcess.make(input.condition, [], {
    cwd: input.cwd,
    shell: input.shell ?? defaultShell(),
    stdin: "ignore",
    detached: process.platform !== "win32",
    forceKillAfter: Duration.seconds(3),
  })
  return yield* run(appProcess, command, {
    timeoutMs: input.timeoutMs,
    ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
  })
})

const runProgram = Effect.fnUntraced(function* (
  appProcess: AppProcess.Interface,
  program: string,
  args: ReadonlyArray<string>,
  input: { readonly cwd: string; readonly timeoutMs: number },
) {
  const command = ChildProcess.make(program, args, {
    cwd: input.cwd,
    stdin: "ignore",
    detached: process.platform !== "win32",
    forceKillAfter: Duration.seconds(3),
  })
  return yield* run(appProcess, command, { timeoutMs: input.timeoutMs })
})

// ---------------------------------------------------------------------------
// Native typed checks: no POSIX shell tools, so every platform evaluates the
// same check through the same code.
// ---------------------------------------------------------------------------

export const observeTyped = Effect.fn("SleepEval.observeTyped")(function* (
  appProcess: AppProcess.Interface,
  check: TypedCheck,
  input: { readonly cwd: string; readonly shell?: string; readonly timeoutMs: number },
) {
  if (check.type === "output_marker")
    return yield* runShell(appProcess, {
      condition: check.command,
      cwd: input.cwd,
      ...(input.shell === undefined ? {} : { shell: input.shell }),
      timeoutMs: input.timeoutMs,
    })
  if (check.type === "file_contains")
    return {
      exitCode: 0,
      output: yield* Effect.promise(() => readLastLines(check.path, TAIL_LINES)),
      timedOut: false,
    }
  if (check.type === "file_exists")
    return {
      exitCode: 0,
      output: yield* Effect.promise(() => pathExists(check.path)),
      timedOut: false,
    }
  if (check.type === "process_exited") return yield* observeProcesses(appProcess, check.pattern, input)
  if (check.type === "url_status") return yield* observeUrl(check)
  if (check.type === "port_open") return yield* observePort(check.host, check.port)
  return {
    exitCode: 0,
    output: yield* Effect.promise(() => readMtimeSeconds(check.path)),
    timedOut: false,
  }
})

/**
 * Pure predicate stage of a typed check: judges the state document the same
 * way the compiled shell predicate would, including its progress line. Broken
 * is unrepresentable here because the verdict owns both the comparison and the
 * message.
 */
export const judgeTyped = (check: TypedCheck, state: string): CheckResult => {
  const met = (message: string): CheckResult => ({ exitCode: 0, output: message, timedOut: false })
  const unmet = (message: string): CheckResult => ({ exitCode: 1, output: message, timedOut: false })
  if (check.type === "output_marker")
    return state.includes(check.marker)
      ? met(`done: ${check.marker}`)
      : unmet(`waiting for ${check.marker} in command output`)
  if (check.type === "file_contains")
    return state.includes(check.pattern)
      ? met(`done: ${check.pattern} found`)
      : unmet(`waiting for ${check.pattern} in last ${TAIL_LINES} lines of ${check.path}`)
  if (check.type === "file_exists")
    return state.trim() === "yes" ? met(`${check.path} exists`) : unmet(`waiting for ${check.path} to exist`)
  if (check.type === "process_exited")
    return state.split(/\r?\n/).some((line) => line.length > 0) ? unmet("still running") : met("process exited")
  if (check.type === "url_status") {
    const want = String(check.expect)
    const newline = state.indexOf("\n")
    const code = (newline === -1 ? state : state.slice(0, newline)).trim()
    if (code !== want) return unmet(`url status: ${code}, waiting for ${want}`)
    if (check.body_contains === undefined) return met(`url status ${want}`)
    const body = newline === -1 ? "" : state.slice(newline + 1)
    return body.includes(check.body_contains)
      ? met(`url status ${want}, body contains ${JSON.stringify(check.body_contains)}`)
      : unmet(`url status ${want}, waiting for body to contain ${JSON.stringify(check.body_contains)}`)
  }
  if (check.type === "port_open") {
    const target = SleepCheck.formatHostPort(check.host, check.port)
    return state.trim() === "open"
      ? met(`port ${target} open`)
      : unmet(`waiting for ${target} to accept connections`)
  }
  const raw = state.trim()
  const mtime = raw.length > 0 ? Number(raw) : 0
  const age = Math.floor(Date.now() / 1000) - (Number.isFinite(mtime) ? mtime : 0)
  return age >= check.seconds
    ? met(`quiet: no write for ${age} s`)
    : unmet(`last write ${age} s ago, waiting for ${check.seconds} s of quiet`)
}

const observeUrl = Effect.fnUntraced(function* (check: {
  readonly url: string
  readonly expect: number
  readonly body_contains?: string
}) {
  const state = yield* Effect.promise(async () => {
    try {
      const response = await fetch(check.url, {
        redirect: "manual",
        signal: AbortSignal.timeout(URL_STATUS_TIMEOUT_MS),
      })
      const code = String(response.status)
      if (check.body_contains !== undefined && Number(code) === check.expect) {
        const body = response.body === null ? "" : await readBodyPrefix(response.body).catch(() => "")
        return `${code}\n${body}`
      }
      if (response.body) await response.body.cancel().catch(() => {})
      return code
    } catch {
      return "000"
    }
  })
  return { exitCode: 0, output: state, timedOut: false }
})

const readBodyPrefix = async (body: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < MAX_CAPTURE_BYTES) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.byteLength
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(chunks).subarray(0, MAX_CAPTURE_BYTES).toString("utf8")
}

const probePort = (host: string, port: number): Promise<boolean> =>
  new Promise((resolve) => {
    let settled = false
    const socket = connect({ host, port })
    const finish = (open: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(open)
    }
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS)
    socket.once("connect", () => finish(true))
    socket.once("timeout", () => finish(false))
    socket.once("error", () => finish(false))
  })

const observePort = Effect.fnUntraced(function* (host: string, port: number) {
  const open = yield* Effect.promise(() => probePort(host, port))
  return { exitCode: 0, output: open ? "open" : "closed", timedOut: false }
})

const pathExists = async (file: string): Promise<string> => {
  try {
    await stat(file)
    return "yes"
  } catch {
    return "no"
  }
}

const readMtimeSeconds = async (file: string): Promise<string> => {
  try {
    const info = await stat(file)
    return String(Math.floor(info.mtimeMs / 1000))
  } catch {
    return "0"
  }
}

/** Last N lines of a file, reading backwards from the end so big logs stay cheap. */
const readLastLines = async (file: string, maxLines: number): Promise<string> => {
  let handle
  try {
    handle = await open(file, "r")
    const info = await handle.stat()
    if (!info.isFile() || info.size <= 0) return ""
    const chunks: Buffer[] = []
    let position = info.size
    let read = 0
    let newlines = 0
    while (position > 0 && newlines <= maxLines && read < TAIL_MAX_BYTES) {
      const length = Math.min(64 * 1024, position, TAIL_MAX_BYTES - read)
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, position - length)
      position -= length
      read += length
      chunks.unshift(buffer)
      for (const byte of buffer) if (byte === 10) newlines += 1
    }
    const lines = Buffer.concat(chunks).toString("utf8").split(/\r?\n/)
    if (lines.at(-1) === "") lines.pop()
    return lines.slice(-maxLines).join("\n")
  } catch {
    return ""
  } finally {
    await handle?.close().catch(() => {})
  }
}

interface ProcessEntry {
  readonly pid: number
  readonly command: string
}

type ProcessList =
  | { readonly ok: true; readonly processes: ReadonlyArray<ProcessEntry> }
  | { readonly ok: false; readonly error: string }

const observeProcesses = Effect.fnUntraced(function* (
  appProcess: AppProcess.Interface,
  pattern: string,
  input: { readonly cwd: string; readonly timeoutMs: number },
) {
  const listed = yield* listProcesses(appProcess, input)
  if (!listed.ok) {
    const failed: CheckResult = { exitCode: undefined, output: listed.error, timedOut: false }
    return failed
  }
  const regex = new RegExp(pattern)
  const matches = listed.processes.filter((entry) => regex.test(entry.command))
  const observed: CheckResult = {
    exitCode: 0,
    output: matches.map((entry) => `${entry.pid} ${entry.command}`).join("\n"),
    timedOut: false,
  }
  return observed
})

const listProcesses = (
  appProcess: AppProcess.Interface,
  input: { readonly cwd: string; readonly timeoutMs: number },
): Effect.Effect<ProcessList> => {
  if (process.platform === "linux") return Effect.promise(listProcfsProcesses)
  if (process.platform === "win32") return listWindowsProcesses(appProcess, input)
  return listPsProcesses(appProcess, input)
}

const listProcfsProcesses = async (): Promise<ProcessList> => {
  let entries: string[]
  try {
    entries = await readdir("/proc")
  } catch (error) {
    return { ok: false, error: `process list failed: ${String(error)}` }
  }
  const processes: ProcessEntry[] = []
  await Promise.all(
    entries
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (entry) => {
        try {
          const raw = await readFile(`/proc/${entry}/cmdline`)
          const command = raw.toString("utf8").replaceAll("\0", " ").trim()
          if (command.length > 0) processes.push({ pid: Number(entry), command })
        } catch {
          // The process exited mid-scan or is not readable; skip it.
        }
      }),
  )
  return { ok: true, processes }
}

const parseProcessLines = (output: string): ProcessEntry[] =>
  output.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(.*)$/)
    return match ? [{ pid: Number(match[1]), command: match[2] }] : []
  })

const listPsProcesses = (
  appProcess: AppProcess.Interface,
  input: { readonly cwd: string; readonly timeoutMs: number },
): Effect.Effect<ProcessList> =>
  runProgram(appProcess, "ps", ["-ax", "-o", "pid=,command="], input).pipe(
    Effect.map((result): ProcessList => {
      if (result.timedOut) return { ok: false, error: "process list timed out" }
      if (result.exitCode !== 0) return { ok: false, error: result.output.trim() || "process list failed to run" }
      return { ok: true, processes: parseProcessLines(result.output) }
    }),
  )

const listWindowsProcesses = (
  appProcess: AppProcess.Interface,
  input: { readonly cwd: string; readonly timeoutMs: number },
): Effect.Effect<ProcessList> => {
  const root = process.env.SystemRoot ?? process.env.windir
  const powershell = root
    ? path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe"
  const script =
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; " +
    "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine } | " +
    'ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }'
  return runProgram(
    appProcess,
    powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    input,
  ).pipe(
    Effect.map((result): ProcessList => {
      if (result.timedOut) return { ok: false, error: "process list timed out" }
      if (result.exitCode !== 0) return { ok: false, error: result.output.trim() || "process list failed to run" }
      return { ok: true, processes: parseProcessLines(result.output) }
    }),
  )
}

// ---------------------------------------------------------------------------
// State-check execution
// ---------------------------------------------------------------------------

const combineOutput = (progress: string, state: string) =>
  [progress.length > 0 ? progress : undefined, state.length > 0 ? `[state]\n${state}` : undefined]
    .filter(Boolean)
    .join("\n\n")

const runTypedStateCheck = Effect.fnUntraced(function* (
  appProcess: AppProcess.Interface,
  check: TypedCheck,
  input: { readonly cwd: string; readonly shell?: string; readonly timeoutMs: number },
) {
  const budget = Math.max(Math.floor(input.timeoutMs / 2), 5_000)
  const observed = yield* observeTyped(appProcess, check, {
    cwd: input.cwd,
    ...(input.shell === undefined ? {} : { shell: input.shell }),
    timeoutMs: budget,
  })
  const problem = observeProblem(observed)
  if (problem !== undefined) {
    const broken: CheckOutcome = { verdict: { kind: "broken", reason: problem }, output: observed.output }
    return broken
  }
  const judged = judgeTyped(check, observed.output)
  const outcome: CheckOutcome = {
    verdict: classifyCheck(judged),
    output: combineOutput(judged.output.trim(), observed.output.trim()),
  }
  return outcome
})

const runShellStateCheck = Effect.fnUntraced(function* (
  appProcess: AppProcess.Interface,
  input: {
    readonly observe: string
    readonly predicate: string
    readonly cwd: string
    readonly shell?: string
    readonly timeoutMs: number
  },
) {
  const budget = Math.max(Math.floor(input.timeoutMs / 2), 5_000)
  const options = {
    cwd: input.cwd,
    ...(input.shell === undefined ? {} : { shell: input.shell }),
  }
  const observed = yield* runShell(appProcess, { condition: input.observe, ...options, timeoutMs: budget })
  const problem = observeProblem(observed)
  if (problem !== undefined) {
    const broken: CheckOutcome = { verdict: { kind: "broken", reason: problem }, output: observed.output }
    return broken
  }
  const judged = yield* runShell(appProcess, {
    condition: input.predicate,
    ...options,
    timeoutMs: budget,
    stdin: observed.output,
  })
  const outcome: CheckOutcome = {
    verdict: classifyCheck(judged),
    output: combineOutput(judged.output.trim(), observed.output.trim()),
  }
  return outcome
})

/**
 * Evaluates a state trigger. A persisted typed variant runs natively (no shell
 * tools); custom and legacy rows run their stored shell triple through the
 * platform shell. The observe prints the state document, then the predicate
 * judges it — split across the check budget for shell checks.
 */
export const runStateCheck = Effect.fn("SleepEval.runStateCheck")(function* (
  appProcess: AppProcess.Interface,
  input: {
    readonly observe: string
    readonly predicate: string
    readonly variant?: string
    readonly cwd: string
    readonly shell?: string
    readonly timeoutMs: number
  },
) {
  const check = input.variant === undefined ? undefined : SleepCheck.decodeVariant(input.variant)
  if (check !== undefined && isTypedCheck(check))
    return yield* runTypedStateCheck(appProcess, check, {
      cwd: input.cwd,
      ...(input.shell === undefined ? {} : { shell: input.shell }),
      timeoutMs: input.timeoutMs,
    })
  return yield* runShellStateCheck(appProcess, input)
})

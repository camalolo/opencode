export * as SleepTool from "./sleep"

import { Effect, Schema } from "effect"
import * as Tool from "./tool"
import { PositiveInt } from "@opencode-ai/core/schema"
import { Database } from "@opencode-ai/core/database/database"
import { MAX_BROKEN_CHECKS, SessionSleep } from "@opencode-ai/core/session/sleep"
import { Config } from "@/config/config"
import { InstanceState } from "@/effect/instance-state"
import { SessionStatus } from "@/session/status"
import { SessionSleepScheduler } from "@/session/sleep-scheduler"
import { SleepCheck } from "./sleep-check"

export const SleepUntilParameters = Schema.Struct({
  check: SleepCheck.Check,
  allow_clock_predicate: Schema.Boolean.pipe(Schema.optional).annotate({
    description:
      "custom checks only: set true only when the predicate genuinely needs clock arithmetic (e.g. file mtime age). Predicates containing time literals (clock times, dates, $(date …)) are refused by default because they encode windows that silently expire — typed checks never need this.",
  }),
  description: Schema.String.annotate({
    description: "What you are waiting for, in one sentence. Shown to the user and included in the wake message.",
  }),
  interval_seconds: PositiveInt.pipe(Schema.optional).annotate({
    description: "Seconds between checks. Default 60, minimum 15.",
  }),
  timeout_minutes: PositiveInt.pipe(Schema.optional).annotate({
    description: "Minutes before the trigger gives up and wakes the session with a timeout notice. Default 360 (6h).",
  }),
  loop_forever: Schema.Boolean.pipe(Schema.optional).annotate({
    description:
      "Keep the loop alive: when a turn ends without a new sleep_until armed, this exact watcher re-arms automatically (after a fired or timed-out wake; a failed trigger is never re-armed). The auto re-arm stops after sleep.max_consecutive_timeouts consecutive timeouts (default 3). The wake announces the auto re-arm each cycle — stop the loop with sleep_cancel, or by arming a new sleep_until without loop_forever.",
  }),
})

export const SleepCancelParameters = Schema.Struct({})

type Metadata = {
  trigger?: string
  trigger_status: string
  interval_ms?: number
  deadline?: number
  loop_forever?: boolean
  cancelled?: boolean
}

const sleepLimits = Effect.fn("SleepTool.sleepLimits")(function* (config: Config.Interface) {
  const sleep = (yield* config.get()).sleep
  return {
    intervalSeconds: sleep?.interval_seconds ?? 60,
    minIntervalSeconds: sleep?.min_interval_seconds ?? 15,
    timeoutMinutes: sleep?.timeout_minutes ?? 360,
    maxTimeoutMinutes: sleep?.max_timeout_minutes ?? 7 * 24 * 60,
    checkTimeoutMs: (sleep?.check_timeout_seconds ?? 30) * 1000,
    maxConsecutiveTimeouts: sleep?.max_consecutive_timeouts ?? 3,
  }
})

/**
 * Detects conditions that are guaranteed to match their own wrapper shell in
 * the process list. The scheduler runs the condition through
 * `sh -c '<condition>'` (ssh adds another shell carrying the same text), so
 * while the check runs, the full condition text is some process's command
 * line. A `pgrep -f <pattern>` whose pattern regex-matches the condition
 * string therefore always finds that wrapper and reports the unmet state
 * forever — regardless of what is actually running. This exact bug was
 * observed in production: builds finished but the watch kept saying RUNNING
 * until its timeout. Returns the refusal reason, or undefined when clean.
 */
export const conditionSelfMatch = (condition: string): string | undefined => {
  for (const match of condition.matchAll(/\b(?:pgrep|pkill)\b/g)) {
    let index = match.index! + match[0].length
    let fullMatch = false
    let pattern: string | undefined
    scan: while (index < condition.length) {
      const rest = condition.slice(index)
      const skipped = rest.match(/^\s+/)?.[0].length ?? 0
      if (skipped > 0) {
        index += skipped
        continue
      }
      const char = condition[index]
      // End of this command: the flags/pattern scan must not run into the next one.
      if (char === undefined || char === ";" || char === "|" || char === "&" || char === ")") break
      if (char === "-") {
        const flag = rest.match(/^--?[a-zA-Z-]+/)?.[0]
        if (!flag) break
        if (flag.startsWith("--")) {
          if (flag === "--full" || flag === "--list-full") fullMatch = true
          if (flag === "--exact") fullMatch = false
        } else {
          if (flag.slice(1).includes("f")) fullMatch = true
          if (flag.slice(1).includes("x")) fullMatch = false
        }
        index += flag.length
        continue
      }
      if (char === "'" || char === '"') {
        const end = condition.indexOf(char, index + 1)
        if (end === -1) break
        pattern = condition.slice(index + 1, end)
      } else {
        pattern = rest.match(/^[^\s;|&)]+/)?.[0]
      }
      break scan
    }
    if (!fullMatch || pattern === undefined) continue
    let hitsSelf: boolean
    try {
      hitsSelf = new RegExp(pattern).test(condition)
    } catch {
      // Not a valid regex; pgrep would treat it literally. Nothing to prove here.
      continue
    }
    if (!hitsSelf) continue
    return [
      `the condition uses \`${match[0]} -f ${pattern}\`, but the pattern also matches the condition's own wrapper shell:`,
      "while the check runs, the entire condition text is a process command line (sh -c / ssh), so the check always finds itself and can never report the waited-for state.",
      "Fix it so the wrapper cannot match: bracket the first character in the pgrep argument (e.g. pgrep -f \"[d]pkg-buildpackage\") AND make sure the spelled-out word appears nowhere else in the condition, or better, match a pidfile or a marker the workload writes on completion.",
    ].join(" ")
  }
  return undefined
}

/**
 * Detects predicates that encode a point in time rather than a property of the
 * observed state. A time-window predicate stays "not met" forever once the
 * window passes while looking perfectly healthy — the observed failure mode
 * behind most stuck sleeps. Refusal (not a warning) keeps the arm gate binary:
 * the rewrite is a state comparison, or an explicit `allow_clock_predicate`
 * override that stays visible in the tool call. Returns what tripped, or
 * undefined when clean.
 */
export const conditionClock = (predicate: string): string | undefined => {
  const patterns: readonly (readonly [RegExp, string])[] = [
    [/\b\d{1,2}:\d{2}\b/, "a clock time (e.g. 15:29)"],
    [/\b\d{4}-\d{2}-\d{2}\b/, "a calendar date"],
    [/\$\(\s*date[\s+]/, "a $(date …) substitution"],
    [/\bdate\s+\+/, "date formatting"],
  ]
  for (const [pattern, what] of patterns) if (pattern.test(predicate)) return what
  return undefined
}

/**
 * Soft lint for marker checks that always fire: a pipeline ending in
 * head/tail/cat/wc/sort/uniq/true exits 0 even on empty input, so
 * `… | head -1 && echo MARKER` emits the marker unconditionally. Warning only
 * — the arm-time live probe still makes the decision.
 */
const PIPELINE_ALWAYS_ZERO = /\|\s*(?:head|tail|cat|wc|sort|uniq|true)\b[^;&|\n]*&&\s*echo\b/

export const tautologyWarning = (text: string): string | undefined => {
  if (!PIPELINE_ALWAYS_ZERO.test(text)) return undefined
  return [
    "WARNING: this check looks tautological — a pipeline ending in head/tail/cat/wc/sort/uniq/true exits 0 even on empty input,",
    "so `… | head -1 && echo MARKER` emits the marker unconditionally and always fires.",
    "Guard the echo with the condition itself instead, e.g. grep -q … && echo MARKER.",
  ].join(" ")
}

const tautologyOf = (check: SleepCheck.Check): string | undefined => {
  if (check.type === "output_marker") return tautologyWarning(check.command)
  if (check.type === "custom") return tautologyWarning(check.observe) ?? tautologyWarning(check.predicate)
  return undefined
}

const humanDuration = (ms: number) => {
  const total = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`
  if (minutes > 0) return `${minutes}m ${seconds}s`
  return `${seconds}s`
}

/**
 * Recognizes a refused custom check that a typed variant expresses directly,
 * so the retry points at the structured form instead of another round of
 * shell authoring. Order matters: the more specific shapes first.
 */
const suggestCheck = (observe: string, predicate: string): string | undefined => {
  if (/curl\b/.test(observe) && observe.includes("%{http_code}"))
    return "url_status { url, expect, body_contains } polls a URL until it returns the expected HTTP status (and optional body substring)"
  if (/\bcurl\b/.test(observe) && /\bgrep\b/.test(predicate))
    return "url_status { url, expect, body_contains } polls a URL until it returns the expected HTTP status and body contains a fixed string"
  if (/\b(?:pgrep|pkill)\b/.test(observe) || /\b(?:pgrep|pkill)\b/.test(predicate))
    return "process_exited { pattern } waits for a pgrep -f pattern to disappear (the compiler bracket-escapes it, so it cannot match its own wrapper shell)"
  if (/\b(?:nc|ncat|netcat)\b/.test(observe) || /\bTest-NetConnection\b/.test(observe))
    return "port_open { host, port } waits until a TCP port accepts connections"
  if (/\[[^\]]*-[ef]\s/.test(observe) || /\btest\s+-[ef]\b/.test(observe) || /\bTest-Path\b/i.test(observe))
    return "file_exists { path } waits until a file or directory exists"
  if (/\b(?:tail|cat|type)\b/.test(observe) && /\bgrep\b/.test(predicate))
    return "file_contains { path, pattern } watches a file tail for a fixed string"
  if (/\bgrep\b/.test(predicate))
    return "output_marker { command, marker } watches a command's output for a fixed string"
  if (/\bstat\b/.test(observe) && predicate.includes("-ge"))
    return "file_quiet { path, seconds } waits until a file has been unwritten for N seconds"
  return undefined
}

export const SleepUntilTool = Tool.define<
  typeof SleepUntilParameters,
  Metadata,
  SessionSleepScheduler.Service | Config.Service | SessionStatus.Service | Database.Service
>(
  "sleep_until",
  Effect.gen(function* () {
    const scheduler = yield* SessionSleepScheduler.Service
    const status = yield* SessionStatus.Service
    const config = yield* Config.Service
    const db = (yield* Database.Service).db

    const run = (
      params: Schema.Schema.Type<typeof SleepUntilParameters>,
      ctx: Tool.Context<Metadata>,
    ) =>
      Effect.gen(function* () {
        const limits = yield* sleepLimits(config)
        const intervalSeconds = Math.max(
          params.interval_seconds ?? limits.intervalSeconds,
          limits.minIntervalSeconds,
        )
        const timeoutMinutes = Math.min(params.timeout_minutes ?? limits.timeoutMinutes, limits.maxTimeoutMinutes)
        const instance = yield* InstanceState.context
        const cwd = instance.worktree ?? instance.directory

        const compiled = SleepCheck.compileCheck(params.check)
        const triple = compiled.ok ? compiled.compiled : undefined
        const refuse = (reason: string) =>
          SessionSleep.recordRefusal(db, {
            id: SessionSleep.ID.ascending(),
            sessionID: ctx.sessionID,
            ...(triple === undefined
              ? {}
              : { observe: triple.observe, predicate: triple.predicate, metExample: triple.met_example }),
            variant: JSON.stringify(params.check),
            description: params.description,
            intervalMs: intervalSeconds * 1000,
            checkTimeoutMs: limits.checkTimeoutMs,
            deadline: Date.now() + timeoutMinutes * 60 * 1000,
            cwd,
            loopForever: params.loop_forever === true,
            reason,
          })
        const failRefusal = (message: string) =>
          Effect.gen(function* () {
            yield* refuse(message)
            return yield* Effect.fail(new Error(message))
          })

        if (!compiled.ok) return yield* failRefusal(`sleep_until refused to arm: ${compiled.reason}.`)
        const { observe, predicate, met_example, human } = compiled.compiled
        const suggestion = params.check.type === "custom" ? suggestCheck(observe, predicate) : undefined
        const hint = suggestion ? ` A typed check may fit instead: ${suggestion}.` : ""
        const tautology = tautologyOf(params.check)
        if (tautology)
          yield* Effect.logWarning("sleep check looks tautological", {
            "session.id": ctx.sessionID,
            check: params.check.type,
            check_text: `${observe} | ${predicate}`,
          })

        for (const [name, text] of [
          ["observe", observe],
          ["predicate", predicate],
        ] as const) {
          const selfMatch = conditionSelfMatch(text)
          if (selfMatch)
            return yield* failRefusal(
              [
                `sleep_until refused to arm: the ${name} can never become true —`,
                selfMatch,
              ].join(" "),
            )
        }

        // The clock gate applies to agent-authored shell only; typed checks
        // cannot contain an agent-authored time window (file_quiet's
        // generated mtime arithmetic is trusted by construction).
        if (params.check.type === "custom" && params.allow_clock_predicate !== true) {
          const clock = conditionClock(predicate)
          if (clock)
            return yield* failRefusal(
              [
                `sleep_until refused to arm: the predicate contains ${clock}.`,
                "Time-window predicates silently expire — once the window passes, the check stays not-met forever while looking healthy.",
                "Rewrite the predicate as a state comparison over the state document (what is true when done that is false now?),",
                "or pass allow_clock_predicate: true if the clock arithmetic is genuinely the wait (e.g. file mtime age).",
                hint,
              ].join(" "),
            )
        }

        // Re-arm budget: re-arming the same never-firing wait burns a billed
        // turn on every timeout. Count terminal failures of THIS check only —
        // failures of different waits are iteration, not a loop, and must not
        // lock the session out. The compiled triple is a pure function of the
        // check, so equal triples mean the same wait. Refused audit rows are skipped.
        const recent = yield* SessionSleep.history(db, ctx.sessionID)
        let repeatedFailures = 0
        for (const row of recent) {
          if (row.status === "refused") continue
          if (row.status !== "timed_out" && row.status !== "failed") break
          if (row.observe === observe && row.predicate === predicate) repeatedFailures += 1
        }
        if (repeatedFailures >= limits.maxConsecutiveTimeouts)
          return yield* failRefusal(
            [
              `sleep_until refused to arm: this exact wait (same observe and predicate) already timed out or broke ${repeatedFailures} times without ever firing.`,
              "This is a cost guard — re-arming the same never-firing check burns a billed turn on every timeout.",
              "Do not re-arm this wait again. Either change the approach (different observe/predicate, or a different mechanism entirely), or tell the user the wait is not converging, summarize what was observed, and let them decide (they can raise sleep.max_consecutive_timeouts in config if the watch is legitimate).",
            ].join(" "),
          )

        yield* ctx.ask({
          permission: "sleep_until",
          patterns: [observe, predicate],
          always: [observe, predicate],
          metadata: { description: params.description, command: `${observe} | ${predicate}`, check: human },
        })

        // The proof gate. Three probes, each a mechanical verdict:
        //   1. observe runs and prints a state document;
        //   2. the live state is judged unmet (else there is nothing to wait for);
        //   3. met_example is judged met — the agent's fabricated positive must
        //      satisfy the agent's own predicate.
        // Together they prove the predicate discriminates "now" from "done", and
        // they force it to consume the state document: a predicate that ignores
        // stdin fails step 3. A trigger that can never fire is therefore not
        // expressible — the worst case left is firing early, which is visible.
        const tail2k = (output: string) => {
          const text = output.trim()
          return text.length > 0 ? text.slice(-2000) : undefined
        }
        const describeVerdict = (verdict: SessionSleepScheduler.CheckVerdict) =>
          verdict.kind === "met" ? "exit 0" : verdict.kind === "unmet" ? "exit 1" : `broken (${verdict.reason})`

        const probeOptions = {
          check: params.check,
          cwd,
          timeoutMs: limits.checkTimeoutMs,
        }
        const observed = yield* scheduler.observeCheck(probeOptions)
        const observeFailure = SessionSleepScheduler.observeProblem(observed)
        if (observeFailure)
          return yield* failRefusal(
            [
              `sleep_until refused to arm: the observe is broken — ${observeFailure}.`,
              "The observe must print the current state to stdout (its exit code is ignored).",
              hint || undefined,
              tail2k(observed.output) !== undefined ? `Observe output:\n${tail2k(observed.output)}` : undefined,
            ]
              .filter(Boolean)
              .join("\n\n"),
          )

        const live = yield* scheduler.judgeCheck({ ...probeOptions, state: observed.output })
        const liveVerdict = SessionSleepScheduler.classifyCheck(live)

        if (liveVerdict.kind === "met") {
          const message =
            "Predicate already true at arm time — not armed. Either the event already happened, or the check emits the marker unconditionally (tautology). Verify the underlying evidence before concluding."
          yield* refuse(`${message} Check: ${human} — ${observe} | ${predicate}`)
          return {
            title: "condition already met",
            output: [
              message,
              `Check: ${human}`,
              `Check command: ${observe} | ${predicate}`,
              tautology,
              tail2k(observed.output) !== undefined ? `State:\n${tail2k(observed.output)}` : undefined,
              tail2k(live.output) !== undefined ? `Predicate:\n${tail2k(live.output)}` : undefined,
            ]
              .filter(Boolean)
              .join("\n\n"),
            metadata: { trigger_status: "not_armed" },
          }
        }

        if (liveVerdict.kind === "broken")
          return yield* failRefusal(
            [
              `sleep_until refused to arm: the predicate is broken on the live state — ${liveVerdict.reason}.`,
              "Nothing was armed. Fix the predicate so it exits 0 when met and 1 (with a progress line) when not met." + hint,
              tail2k(live.output) !== undefined ? `Predicate output:\n${tail2k(live.output)}` : undefined,
            ]
              .filter(Boolean)
              .join("\n\n"),
          )

        const example = yield* scheduler.judgeCheck({ ...probeOptions, state: met_example })
        const exampleVerdict = SessionSleepScheduler.classifyCheck(example)

        if (exampleVerdict.kind !== "met")
          return yield* failRefusal(
            [
              "sleep_until refused to arm: your met_example does not satisfy your own predicate.",
              `Predicate on live state  → ${describeVerdict(liveVerdict)}: ${tail2k(live.output) ?? "(no output)"}`,
              `Predicate on met_example → ${describeVerdict(exampleVerdict)}: ${tail2k(example.output) ?? "(no output)"}`,
              "You cannot currently detect the state you are waiting for: either the predicate or the example is wrong — fix one, then re-arm. Nothing was armed." + hint,
            ].join("\n\n"),
          )

        const trigger = yield* scheduler.arm({
          sessionID: ctx.sessionID,
          observe,
          predicate,
          metExample: met_example,
          variant: JSON.stringify(params.check),
          description: params.description,
          intervalMs: intervalSeconds * 1000,
          timeoutMs: timeoutMinutes * 60 * 1000,
          checkTimeoutMs: limits.checkTimeoutMs,
          cwd,
          loopForever: params.loop_forever === true,
        })
        yield* status.set(ctx.sessionID, {
          type: "sleeping",
          description: params.description,
          wake_at: trigger.deadline,
          next_check_at: trigger.nextCheckAt,
          interval_ms: trigger.intervalMs,
          loop_forever: params.loop_forever === true,
          broken_checks: 0,
          broken_check_limit: MAX_BROKEN_CHECKS,
          check_kind: params.check.type,
        })
        const deadline = new Date(trigger.deadline).toISOString()
        yield* Effect.logInfo("sleep trigger armed", {
          "session.id": ctx.sessionID,
          trigger: trigger.id,
          description: params.description,
          check: params.check.type,
          intervalMs: trigger.intervalMs,
          deadline,
        })
        return {
          title: `sleeping: ${params.description}`,
          output: [
            `Sleep armed (${trigger.id}). Waiting for: ${params.description}`,
            `Check: ${human} — proven at arm time (met_example → exit 0, live state → exit 1).`,
            tautology,
            `Checks run every ${intervalSeconds}s in the background; timeout at ${deadline}.`,
            `A broken check (bad exit code, command not found, timeout, or silent exit 1) counts toward a ${MAX_BROKEN_CHECKS}-strike breaker: reaching it disarms the trigger and wakes you.`,
            tail2k(observed.output) !== undefined ? `Live state now (unmet):\n${tail2k(observed.output)}` : undefined,
            params.loop_forever === true
              ? "loop_forever is on: when a turn ends without a new sleep_until armed, this exact watcher re-arms automatically (after fired or timed-out wakes; a failed trigger is never re-armed). Stop the loop with sleep_cancel, or by arming a new sleep_until without loop_forever."
              : undefined,
            "IMPORTANT: do not busy-wait with bash sleep while this trigger is armed — end your turn, or do unrelated work.",
            "The wake arrives automatically (even mid-turn) with the final state document. Call sleep_status to peek at the latest state without waiting.",
            "Re-arming replaces this trigger; sleep_cancel disarms it.",
          ]
            .filter(Boolean)
            .join("\n"),
          metadata: {
            trigger: trigger.id,
            trigger_status: trigger.status,
            interval_ms: trigger.intervalMs,
            deadline: trigger.deadline,
            ...(params.loop_forever === true ? { loop_forever: true } : {}),
          },
        }
      })

    return {
      description: [
        "Arm a background trigger that wakes this session automatically when a state condition becomes true.",
        "check states what to wait for; the engine proves it at arm time (the fabricated met_example → exit 0, the live state → exit 1), so a trigger that can never fire cannot be armed — the worst case left is firing early, which is visible.",
        "Prefer a typed check: output_marker (a command's output contains a fixed string), file_contains (a file tail contains a fixed string), file_exists (a path exists), process_exited (a process command line matching a regex disappears), url_status (a URL returns the expected HTTP status, optionally with a body substring), file_quiet (a file has been unwritten for N seconds), port_open (a TCP host:port accepts connections). Typed checks are evaluated natively and behave the same on Linux, macOS, and Windows (only output_marker's command runs in the platform shell: /bin/sh or cmd.exe).",
        "custom (raw observe/predicate/met_example shell, run through the platform's default shell — cmd.exe on Windows) is for waits no typed check expresses: observe prints the state document to stdout, predicate judges it on stdin (exit 0 = met, exit 1 = unmet with a progress line), met_example is a literal state document that means done. If you cannot write a met_example, you cannot detect the state — refine observe/predicate instead of arming.",
        "custom predicates containing time literals (clock times, dates, $(date …)) are refused unless allow_clock_predicate is true: time windows silently expire; wait for state instead.",
        "When armed, END YOUR TURN (or do unrelated work) — never busy-wait with sleep in bash while a trigger is armed; the wake message arrives automatically, even mid-turn, carrying the final state document. To see the latest state, call sleep_status instead of polling.",
        "The trigger survives server restarts. Arming again replaces the previous trigger; cancel with sleep_cancel.",
        `Broken checks accumulate while armed: ${MAX_BROKEN_CHECKS} of them disarm the trigger and wake you with the failure, so a misbehaving check can never spin silently until the timeout.`,
        "Re-arming the same wait (identical check) that already timed out or broke repeatedly is refused after a few attempts (sleep.max_consecutive_timeouts, default 3): change the approach, or report to the user instead. Waiting for something different always remains available.",
        "loop_forever keeps a looping session alive: whenever a turn ends without a new sleep_until armed, this exact watcher re-arms itself (after fired or timed-out wakes — a timeout is a normal cycle for a looping watch, and the manual cost guard above does not apply to it). A broken check, or reaching the consecutive-timeout cap (sleep.max_consecutive_timeouts, default 3), stops the auto re-arm; each wake announces the re-arm, and you stop the loop with sleep_cancel or by re-arming without loop_forever.",
        "Use for external events: a forum reply appears, a payment lands, a long job finishes, a file changes.",
        "Do not use it as a short timer — to wait a few seconds inside a command, use sleep in bash instead.",
      ].join(" "),
      parameters: SleepUntilParameters,
      execute: (params: Schema.Schema.Type<typeof SleepUntilParameters>, ctx: Tool.Context<Metadata>) =>
        run(params, ctx).pipe(Effect.orDie),
    } satisfies Tool.DefWithoutID<typeof SleepUntilParameters, Metadata>
  }),
)

export const SleepStatusParameters = Schema.Struct({})

export const SleepStatusTool = Tool.define<
  typeof SleepStatusParameters,
  Metadata,
  SessionSleepScheduler.Service | Database.Service
>(
  "sleep_status",
  Effect.gen(function* () {
    const scheduler = yield* SessionSleepScheduler.Service
    const db = (yield* Database.Service).db

    return {
      description: [
        "Peek at this session's sleep_until trigger without waiting: armed status, next check time, and the output of the most recent check (predicate progress, then the state document).",
        "Use it for progress while a trigger is armed (make your predicate print progress on exit 1) instead of blocking on bash sleep.",
      ].join(" "),
      parameters: SleepStatusParameters,
      execute: (_params: Schema.Schema.Type<typeof SleepStatusParameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const trigger = yield* scheduler.get(ctx.sessionID)
          if (!trigger) {
            return {
              title: "no trigger",
              output: "No sleep trigger was ever armed for this session.",
              metadata: { trigger_status: "none" },
            }
          }
          // Heartbeat: a pending trigger whose next check is far past due
          // means the background scheduler has not run it — the wake cannot
          // be trusted until that changes.
          const now = Date.now()
          const progress = yield* SessionSleep.watchProgress(db, trigger)
          const stalled =
            trigger.status === "pending" && now > trigger.nextCheckAt + Math.max(trigger.intervalMs * 2, 60_000)
          const budgetMs = trigger.deadline - trigger.timeCreated
          const elapsedPct =
            budgetMs > 0 ? Math.min(100, Math.max(0, Math.round(((now - trigger.timeCreated) / budgetMs) * 100))) : 0
          const lines = [
            `Trigger ${trigger.id}: ${trigger.status}`,
            `Waiting for: ${trigger.description}`,
            `Check: ${SleepCheck.describeTrigger(trigger)}`,
            `Checks every ${Math.round(trigger.intervalMs / 1000)}s; next check ${new Date(trigger.nextCheckAt).toISOString()}; timeout ${new Date(trigger.deadline).toISOString()} (${elapsedPct}% of budget elapsed)`,
            `Consecutive timeouts: ${progress.consecutiveTimeouts}`,
            `Total watch time: ${humanDuration(now - progress.watchStartedAt)} (since ${new Date(progress.watchStartedAt).toISOString()})`,
            trigger.loopForever
              ? "loop_forever is on: when a turn ends without a new sleep_until armed, this watcher re-arms itself automatically — sleep_cancel stops the loop."
              : undefined,
            elapsedPct >= 75 && trigger.status === "pending"
              ? "Over 75% of the timeout budget has elapsed without firing — sanity-check that this wait still makes sense; sleep_cancel and re-evaluate if not."
              : undefined,
            trigger.consecutiveFailures > 0
              ? `Broken checks: ${trigger.consecutiveFailures}/${MAX_BROKEN_CHECKS} — reaching ${MAX_BROKEN_CHECKS} disarms the trigger and wakes you.`
              : undefined,
            stalled
              ? `WARNING: checks are STALLED — the next check was due ${new Date(trigger.nextCheckAt).toISOString()} but has not run. The background scheduler looks wedged; this wake may never arrive and the timeout may not fire either. Do not keep waiting on it: inform the user, and use sleep_cancel to disarm this trigger.`
              : undefined,
            trigger.lastOutput ? `Last check output:\n${trigger.lastOutput}` : "No check output recorded yet.",
            trigger.status === "pending"
              ? stalled
                ? "The trigger is armed but unhealthy — surface the stall to the user."
                : "Still armed — end your turn or call sleep_cancel; the wake arrives automatically."
              : "The trigger is finished; its wake (if any) was delivered.",
          ].filter(Boolean)
          return {
            title: `trigger ${trigger.status}`,
            output: lines.join("\n"),
            metadata: {
              trigger: trigger.id,
              trigger_status: trigger.status,
              interval_ms: trigger.intervalMs,
              deadline: trigger.deadline,
            },
          }
        }),
    } satisfies Tool.DefWithoutID<typeof SleepStatusParameters, Metadata>
  }),
)

export const SleepCancelTool = Tool.define<
  typeof SleepCancelParameters,
  Metadata,
  SessionSleepScheduler.Service | SessionStatus.Service
>(
  "sleep_cancel",
  Effect.gen(function* () {
    const scheduler = yield* SessionSleepScheduler.Service
    const status = yield* SessionStatus.Service

    return {
      description:
        "Cancel this session's armed sleep_until trigger. Use when the wait is no longer needed. Arming a new trigger with sleep_until also replaces the old one. When the armed watcher already fired, this stops its loop_forever chain so it will not re-arm.",
      parameters: SleepCancelParameters,
      execute: (_params: Schema.Schema.Type<typeof SleepCancelParameters>, ctx: Tool.Context<Metadata>) =>
        Effect.gen(function* () {
          const cancelled = yield* scheduler.cancel(ctx.sessionID)
          if (!cancelled) {
            // Nothing pending: during a wake turn the agent's explicit "stop
            // watching" must also break the loop_forever chain, or the
            // end-of-turn auto re-arm would undo the cancel.
            if (yield* scheduler.stopLoop(ctx.sessionID))
              return {
                title: "loop_forever stopped",
                output:
                  "The armed watcher already fired, so there was nothing to cancel — but its loop_forever chain is broken now: it will not re-arm itself when this turn ends.",
                metadata: { trigger_status: "fired", loop_forever: false },
              }
            const latest = yield* scheduler.get(ctx.sessionID)
            return {
              title: "nothing to cancel",
              output: latest
                ? `No armed sleep trigger. The most recent trigger (${latest.id}) is already ${latest.status}.`
                : "No sleep trigger was ever armed for this session.",
              metadata: { trigger_status: latest?.status ?? "none" },
            }
          }
          yield* status.set(ctx.sessionID, { type: "idle" })
          yield* Effect.logInfo("sleep trigger cancelled", { "session.id": ctx.sessionID })
          return {
            title: "sleep cancelled",
            output: "Sleep trigger cancelled. No wake will be delivered.",
            metadata: { trigger_status: "cancelled", cancelled: true },
          }
        }),
    } satisfies Tool.DefWithoutID<typeof SleepCancelParameters, Metadata>
  }),
)

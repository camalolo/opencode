export * as SleepCheck from "./sleep-check"

import { Option, Schema } from "effect"
import { PositiveInt } from "@opencode-ai/core/schema"

/**
 * The sleep_until micro-language: a closed set of typed checks that compile
 * to the `(observe, predicate, met_example)` triples the sleep engine already
 * stores, probes, and runs. The agent states intent; this module owns every
 * mechanical detail — shell quoting, progress lines, the pgrep bracket trick,
 * the fabricated positive — so the failure modes that used to surface as
 * arm-time refusals (inconsistent met_example, quoting bugs, self-matching
 * pgrep, silent exit 1) become unrepresentable for typed checks.
 *
 * Compiled triples flow through the existing arm-time proof gate unchanged;
 * for typed variants the gate doubles as a mechanical self-test of the
 * compiler. Two arm-time gates apply to agent-authored `custom` checks only:
 * `conditionClock` (the file_quiet predicate legitimately embeds `date +%s`,
 * which is engine-generated rather than an agent-authored time window) and
 * the rewrite advice on refusals.
 *
 * The compiled triple is the platform-independent persisted contract (used
 * for rendering, history, and the re-arm cost guard). At runtime typed
 * variants are evaluated natively (no shell tools), so they behave the same
 * on Linux, macOS, and Windows; `custom` remains agent-authored shell run
 * through the platform's default shell.
 */

export const OutputMarker = Schema.Struct({
  type: Schema.Literal("output_marker"),
  command: Schema.String.annotate({
    description:
      "Command whose combined stdout+stderr is watched at every check (runs in the platform shell: /bin/sh or cmd.exe). The marker must only be emitted when the condition holds; a pipeline's exit status is its last command, and head/tail/cat/wc exit 0 even on empty input, so `grep … | head -1 && echo M` is always true — use `grep -q … && echo M`; the search covers combined stdout+stderr (ssh banners included); pin the specific event (timestamp/id) so an earlier occurrence can't satisfy it.",
  }),
  marker: Schema.String.annotate({
    description:
      "Fixed string (not a regex) whose appearance in the command output means done. Single line. It must only be emitted when the condition holds — pin the specific event (timestamp/id) so an earlier occurrence can't satisfy it.",
  }),
})

export const FileContains = Schema.Struct({
  type: Schema.Literal("file_contains"),
  path: Schema.String.annotate({
    description: "File to watch; its last 200 lines are the state document.",
  }),
  pattern: Schema.String.annotate({
    description: "Fixed string (not a regex) whose appearance in the file means done. Single line.",
  }),
})

export const FileExists = Schema.Struct({
  type: Schema.Literal("file_exists"),
  path: Schema.String.annotate({
    description: "File or directory path that must exist (follows symlinks).",
  }),
})

export const ProcessExited = Schema.Struct({
  type: Schema.Literal("process_exited"),
  pattern: Schema.String.annotate({
    description:
      "Regex matched against each process's full command line (evaluated natively on Linux, macOS, and Windows). Must start with a letter or digit.",
  }),
})

export const UrlStatus = Schema.Struct({
  type: Schema.Literal("url_status"),
  url: Schema.String.annotate({
    description: "HTTP(S) URL polled at every check.",
  }),
  expect: Schema.Number.annotate({
    description: "HTTP status code that means done (100-599).",
  }),
  body_contains: Schema.optional(Schema.String).annotate({
    description:
      "Optional fixed string (not a regex) the response body must also contain. Single line. Searches the first 64 KiB of the body.",
  }),
})

export const FileQuiet = Schema.Struct({
  type: Schema.Literal("file_quiet"),
  path: Schema.String.annotate({
    description: "File whose last-write time is watched. A missing file counts as quiet.",
  }),
  seconds: PositiveInt.annotate({
    description:
      "The file must be unwritten for at least this many seconds. Ensure no ambient writer is more frequent than seconds; an unreachable threshold never fires, only the timeout reveals it.",
  }),
})

export const PortOpen = Schema.Struct({
  type: Schema.Literal("port_open"),
  host: Schema.String.annotate({
    description: "Host to connect to: hostname or IP address, without scheme or brackets (e.g. 127.0.0.1, localhost, ::1).",
  }),
  port: PositiveInt.annotate({
    description: "TCP port (1-65535) that must accept a connection.",
  }),
})

export const CustomCheck = Schema.Struct({
  type: Schema.Literal("custom"),
  observe: Schema.String.annotate({
    description: "Shell command that prints the current state document to stdout (exit code ignored).",
  }),
  predicate: Schema.String.annotate({
    description: "Shell code reading the state document on stdin: exit 0 = met, exit 1 = unmet with a progress line.",
  }),
  met_example: Schema.String.annotate({
    description: "Literal state document that means done; proven to satisfy the predicate at arm time.",
  }),
})

export const Check = Schema.Union([
  OutputMarker,
  FileContains,
  FileExists,
  ProcessExited,
  UrlStatus,
  FileQuiet,
  PortOpen,
  CustomCheck,
]).annotate({
  description:
    "What to wait for. Prefer a typed check (evaluated natively on every platform); use custom only when no typed check fits.",
  discriminator: "type",
})

export type Check = Schema.Schema.Type<typeof Check>

/** The triple the sleep engine runs, plus a human-readable rendering. */
export interface Compiled {
  readonly observe: string
  readonly predicate: string
  readonly met_example: string
  readonly human: string
}

export type CompiledCheck =
  | { readonly ok: true; readonly compiled: Compiled }
  | { readonly ok: false; readonly reason: string }

const fromJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)
const decodeCheck = Schema.decodeUnknownOption(Check)

/** Decodes the stored variant JSON; undefined for legacy rows or corrupt variants. */
export const decodeVariant = (variant: string | undefined): Check | undefined => {
  if (variant === undefined) return undefined
  const decoded = Option.flatMap(fromJson(variant), decodeCheck)
  return Option.isSome(decoded) ? decoded.value : undefined
}

const compact = (text: string) => {
  const one = text.replaceAll("\n", " ").trim()
  return one.length > 160 ? `${one.slice(0, 157)}…` : one
}

/**
 * The armed check's `type` tag, decoded from the stored variant JSON.
 * Undefined for legacy rows armed before typed checks (or corrupt variants) —
 * clients treat absence as "unknown check kind".
 */
export const checkKind = (variant: string | undefined): string | undefined => decodeVariant(variant)?.type

/**
 * Human-readable check description for status lines and wake messages.
 * Prefers the armed variant (re-compiling it is pure and deterministic);
 * falls back to the stored shell triple, then the legacy condition.
 */
export const describeTrigger = (trigger: {
  readonly variant?: string
  readonly observe?: string
  readonly predicate?: string
  readonly condition: string
}): string => {
  const decoded = decodeVariant(trigger.variant)
  if (decoded !== undefined) {
    const compiled = compileCheck(decoded)
    if (compiled.ok) return compiled.compiled.human
  }
  if (trigger.observe !== undefined && trigger.predicate !== undefined)
    return `${compact(trigger.observe)} | ${compact(trigger.predicate)}`
  return compact(trigger.condition)
}

/**
 * POSIX single-quote escaping: every character is literal inside single
 * quotes except the single quote itself, which closes, escapes, and reopens.
 */
const shquote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const refuse = (reason: string): CompiledCheck => ({ ok: false, reason })

const singleLine = (value: string, what: string): string | undefined => {
  if (value.length === 0) return `${what} must not be empty`
  // grep matches line by line; a multi-line fixed string can never match,
  // which would be a never-firing check.
  if (value.includes("\n")) return `${what} must be a single line`
  return undefined
}

export const compileCheck = (check: Check): CompiledCheck => {
  switch (check.type) {
    case "output_marker":
      return outputMarker(check)
    case "file_contains":
      return fileContains(check)
    case "file_exists":
      return fileExists(check)
    case "process_exited":
      return processExited(check)
    case "url_status":
      return urlStatus(check)
    case "file_quiet":
      return fileQuiet(check)
    case "port_open":
      return portOpen(check)
    case "custom":
      return {
        ok: true,
        compiled: {
          observe: check.observe,
          predicate: check.predicate,
          met_example: check.met_example,
          human: `custom check: ${check.observe}`,
        },
      }
    default:
      return refuse("unsupported check type")
  }
}

const outputMarker = (check: Schema.Schema.Type<typeof OutputMarker>): CompiledCheck => {
  const bad = singleLine(check.command, "command") ?? singleLine(check.marker, "marker")
  if (bad) return refuse(bad)
  return {
    ok: true,
    compiled: {
      observe: `${check.command} 2>&1`,
      predicate: `grep -qF -- ${shquote(check.marker)} && { echo ${shquote(`done: ${check.marker}`)}; exit 0; }; echo waiting for ${shquote(check.marker)} in command output; exit 1`,
      met_example: check.marker,
      human: `output of ${check.command} contains ${JSON.stringify(check.marker)}`,
    },
  }
}

const fileContains = (check: Schema.Schema.Type<typeof FileContains>): CompiledCheck => {
  const bad = singleLine(check.path, "path") ?? singleLine(check.pattern, "pattern")
  if (bad) return refuse(bad)
  return {
    ok: true,
    compiled: {
      observe: `tail -n 200 ${shquote(check.path)} 2>/dev/null`,
      predicate: `grep -qF -- ${shquote(check.pattern)} && { echo done: ${shquote(check.pattern)} found; exit 0; }; echo waiting for ${shquote(check.pattern)} in last 200 lines of ${shquote(check.path)}; exit 1`,
      met_example: check.pattern,
      human: `last 200 lines of ${check.path} contain ${JSON.stringify(check.pattern)}`,
    },
  }
}

const fileExists = (check: Schema.Schema.Type<typeof FileExists>): CompiledCheck => {
  const bad = singleLine(check.path, "path")
  if (bad) return refuse(bad)
  return {
    ok: true,
    compiled: {
      observe: `if [ -e ${shquote(check.path)} ]; then echo yes; else echo no; fi`,
      predicate: `[ "$(cat)" = yes ] && { echo ${shquote(`${check.path} exists`)}; exit 0; }; echo ${shquote(`waiting for ${check.path} to exist`)}; exit 1`,
      met_example: "yes",
      human: `${check.path} exists`,
    },
  }
}

/**
 * pgrep -f runs the condition text through `sh -c` (and ssh), so while the
 * check runs the full condition is some process's command line; an
 * unbracketed pattern would always find its own wrapper and never fire. The
 * bracket trick `[f]oo` fixes that only when the first character is a plain
 * literal — a leading `^` would turn the bracket into a negated class, and
 * `\` or `[` would change the meaning of the expression that follows — so
 * those patterns are refused rather than silently broken.
 */
const processExited = (check: Schema.Schema.Type<typeof ProcessExited>): CompiledCheck => {
  const pattern = check.pattern
  if (pattern.length === 0) return refuse("pattern must not be empty")
  const first = pattern[0]
  if (!first || !/[a-zA-Z0-9]/.test(first))
    return refuse(
      `pattern must start with a letter or digit (got ${JSON.stringify(first)}): the pattern is bracket-escaped (${JSON.stringify(`[${first}]${pattern.slice(1)}`)}) so the check cannot match its own wrapper shell, and that escape is only sound for a literal first character`,
    )
  try {
    new RegExp(pattern)
  } catch {
    return refuse(`pattern is not a valid regular expression: ${JSON.stringify(pattern)}`)
  }
  return {
    ok: true,
    compiled: {
      observe: `pgrep -f ${shquote(`[${first}]${pattern.slice(1)}`)} 2>/dev/null || true`,
      predicate: `grep -q . && { echo still running; exit 1; }; echo process exited`,
      met_example: "",
      human: `process matching /${pattern}/ exits`,
    },
  }
}

export const formatHostPort = (host: string, port: number) =>
  host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`

const urlStatus = (check: Schema.Schema.Type<typeof UrlStatus>): CompiledCheck => {
  if (!/^https?:\/\//.test(check.url)) return refuse("url must start with http:// or https://")
  if (!Number.isInteger(check.expect) || check.expect < 100 || check.expect > 599)
    return refuse(`expect must be an HTTP status code between 100 and 599 (got ${check.expect})`)
  const badBody = check.body_contains === undefined ? undefined : singleLine(check.body_contains, "body_contains")
  if (badBody) return refuse(badBody)
  // curl needs a bound well under the predicate's share of the check timeout
  // (half of check_timeout_seconds), or a hung server would eat the whole budget.
  const want = String(check.expect)
  if (check.body_contains === undefined)
    return {
      ok: true,
      compiled: {
        observe: `curl -s -o /dev/null -w '%{http_code}' --max-time 12 ${shquote(check.url)}`,
        predicate: `code=$(cat); [ "$code" = ${shquote(want)} ] && { echo url status ${want}; exit 0; }; echo url status: $code, waiting for ${want}; exit 1`,
        met_example: want,
        human: `${check.url} responds with status ${want}`,
      },
    }
  return {
    ok: true,
    compiled: {
      observe: `tmp=$(mktemp); code=$(curl -s -o "$tmp" -w '%{http_code}' --max-time 12 ${shquote(check.url)}); printf '%s\\n' "$code"; cat "$tmp" 2>/dev/null; rm -f "$tmp"`,
      predicate: `want=${shquote(want)}; IFS= read -r code; body=$(cat); if [ "$code" != "$want" ]; then echo "url status: $code, waiting for $want"; exit 1; fi; printf '%s' "$body" | grep -qF -- ${shquote(check.body_contains)} && { echo ${shquote(`url status ${want}, body contains ${JSON.stringify(check.body_contains)}`)}; exit 0; }; echo ${shquote(`url status ${want}, waiting for body to contain ${JSON.stringify(check.body_contains)}`)}; exit 1`,
      met_example: `${want}\n${check.body_contains}`,
      human: `${check.url} responds with status ${want} and body containing ${JSON.stringify(check.body_contains)}`,
    },
  }
}

/**
 * A state comparison over file age: no wall-clock literal the agent authored,
 * and it cannot silently expire — it either observes enough quiet or the
 * trigger times out visibly. A missing file reads as mtime 0 (quiet forever),
 * which the arm-time live probe turns into an immediate "already met" refusal,
 * so a typo'd path is caught at arm time, not after a silent instant fire.
 */
const fileQuiet = (check: Schema.Schema.Type<typeof FileQuiet>): CompiledCheck => {
  const bad = singleLine(check.path, "path")
  if (bad) return refuse(bad)
  return {
    ok: true,
    compiled: {
      observe: `stat -c %Y ${shquote(check.path)} 2>/dev/null || echo 0`,
      predicate: `age=$(( $(date +%s) - $(cat) )); [ "$age" -ge ${check.seconds} ] && { echo quiet: no write for $age s; exit 0; }; echo last write $age s ago, waiting for ${check.seconds} s of quiet; exit 1`,
      met_example: "1",
      human: `${check.path} unwritten for ${check.seconds} s`,
    },
  }
}

const portOpen = (check: Schema.Schema.Type<typeof PortOpen>): CompiledCheck => {
  const bad = singleLine(check.host, "host")
  if (bad) return refuse(bad)
  if (/\s/.test(check.host) || check.host.includes("/"))
    return refuse("host must be a bare hostname or IP address (no scheme, path, or spaces)")
  if (!Number.isInteger(check.port) || check.port < 1 || check.port > 65535)
    return refuse(`port must be an integer between 1 and 65535 (got ${check.port})`)
  const target = formatHostPort(check.host, check.port)
  return {
    ok: true,
    compiled: {
      observe: `nc -z -w 5 ${shquote(check.host)} ${check.port} >/dev/null 2>&1 && echo open || echo closed`,
      predicate: `[ "$(cat)" = open ] && { echo ${shquote(`port ${target} open`)}; exit 0; }; echo ${shquote(`waiting for ${target} to accept connections`)}; exit 1`,
      met_example: "open",
      human: `${target} accepts TCP connections`,
    },
  }
}

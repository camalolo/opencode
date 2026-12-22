import { Deferred, Effect, Stream } from "effect"
import os from "os"
import { createWriteStream } from "node:fs"
import { readFile, readdir, readlink } from "node:fs/promises"
import * as Tool from "./tool"
import path from "path"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { InstanceState } from "@/effect/instance-state"
import { lazy } from "@/util/lazy"
import { Language, type Node } from "web-tree-sitter"

import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { SessionTmp } from "@opencode-ai/core/session-temp"
import { fileURLToPath } from "url"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Shell } from "@opencode-ai/core/shell"
import { Systemd } from "@/util/systemd"
import { ShellID } from "./shell/id"
import type { SpawnedHandle } from "@opencode-ai/core/cross-spawn-spawner"

import * as Truncate from "./truncate"
import { Plugin } from "@/plugin"
import { ChildProcess } from "effect/unstable/process"
import { ChildProcessSpawner } from "effect/unstable/process/ChildProcessSpawner"
import { ShellPrompt, type Parameters } from "./shell/prompt"
import { BashArity } from "@/permission/arity"

export { Parameters } from "./shell/prompt"

const MAX_METADATA_LENGTH = 30_000
const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const FILES = new Set([
  ...CWD,
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  "cat",
  // Leave PowerShell aliases out for now. Common ones like cat/cp/mv/rm/mkdir
  // already hit the entries above, and alias normalization should happen in one
  // place later so we do not risk double-prompting.
  "get-content",
  "set-content",
  "add-content",
  "copy-item",
  "move-item",
  "remove-item",
  "new-item",
  "rename-item",
])
const CMD_FILES = new Set([
  "copy",
  "del",
  "dir",
  "erase",
  "md",
  "mkdir",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
  "type",
])
const FLAGS = new Set(["-destination", "-literalpath", "-path"])
const SWITCHES = new Set(["-confirm", "-debug", "-force", "-nonewline", "-recurse", "-verbose", "-whatif"])

type Part = {
  type: string
  text: string
}

type Scan = {
  dirs: Set<string>
  patterns: Set<string>
  always: Set<string>
}

type Chunk = {
  text: string
  size: number
}

const resolveWasm = (asset: string) => {
  if (asset.startsWith("file://")) return fileURLToPath(asset)
  if (asset.startsWith("/") || /^[a-z]:/i.test(asset)) return asset
  const url = new URL(asset, import.meta.url)
  return fileURLToPath(url)
}

function parts(node: Node) {
  const out: Part[] = []
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i)
    if (!child) continue
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const item = child.child(j)
        if (!item || item.type === "command_argument_sep" || item.type === "redirection") continue
        out.push({ type: item.type, text: item.text })
      }
      continue
    }
    if (
      child.type !== "command_name" &&
      child.type !== "command_name_expr" &&
      child.type !== "word" &&
      child.type !== "string" &&
      child.type !== "raw_string" &&
      child.type !== "concatenation"
    ) {
      continue
    }
    out.push({ type: child.type, text: child.text })
  }
  return out
}

function source(node: Node) {
  return (node.parent?.type === "redirected_statement" ? node.parent.text : node.text).trim()
}

function commands(node: Node) {
  return node.descendantsOfType("command").filter((child): child is Node => Boolean(child))
}

function unquote(text: string) {
  if (text.length < 2) return text
  const first = text[0]
  const last = text[text.length - 1]
  if ((first === '"' || first === "'") && first === last) return text.slice(1, -1)
  return text
}

function home(text: string) {
  if (text === "~") return os.homedir()
  if (text.startsWith("~/") || text.startsWith("~\\")) return path.join(os.homedir(), text.slice(2))
  return text
}

function envValue(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function auto(key: string, cwd: string, shell: string) {
  const name = key.toUpperCase()
  if (name === "HOME") return os.homedir()
  if (name === "PWD") return cwd
  if (name === "PSHOME") return path.dirname(shell)
}

function expand(text: string, cwd: string, shell: string) {
  const out = unquote(text)
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => envValue(key) || "")
    .replace(/\$(HOME|PWD|PSHOME)(?=$|[\\/])/gi, (_, key: string) => auto(key, cwd, shell) || "")
  return home(out)
}

function provider(text: string) {
  const match = text.match(/^([A-Za-z]+)::(.*)$/)
  if (match) {
    if (match[1].toLowerCase() !== "filesystem") return
    return match[2]
  }
  const prefix = text.match(/^([A-Za-z]+):(.*)$/)
  if (!prefix) return text
  if (prefix[1].length === 1) return text
  return
}

function dynamic(text: string, ps: boolean) {
  if (text.startsWith("(") || text.startsWith("@(")) return true
  if (text.includes("$(") || text.includes("${") || text.includes("`")) return true
  if (ps) return /\$(?!env:)/i.test(text)
  return text.includes("$")
}

function prefix(text: string) {
  const match = /[?*[]/.exec(text)
  if (!match) return text
  if (match.index === 0) return
  return text.slice(0, match.index)
}

function pathArgs(list: Part[], ps: boolean, cmd = false) {
  if (!ps) {
    return list
      .slice(1)
      .filter(
        (item) =>
          !item.text.startsWith("-") &&
          !(cmd && item.text.startsWith("/")) &&
          !(list[0]?.text === "chmod" && item.text.startsWith("+")),
      )
      .map((item) => item.text)
  }

  const out: string[] = []
  let want = false
  for (const item of list.slice(1)) {
    if (want) {
      out.push(item.text)
      want = false
      continue
    }
    if (item.type === "command_parameter") {
      const flag = item.text.toLowerCase()
      if (SWITCHES.has(flag)) continue
      want = FLAGS.has(flag)
      continue
    }
    out.push(item.text)
  }
  return out
}

function preview(text: string) {
  if (text.length <= MAX_METADATA_LENGTH) return text
  return "...\n\n" + text.slice(-MAX_METADATA_LENGTH)
}

// One-line correction for the recurring Windows/Git Bash mistakes. Only shown
// when the command failed, so it cannot add noise to successful calls.
export function shellHint(input: {
  command: string
  output: string
  exit: number | null
  platform: NodeJS.Platform
}) {
  if (input.exit === 0) return
  if (input.platform !== "win32") return
  if (input.output.includes("Python was not found")) {
    return "hint: `python` is the Microsoft Store alias on this host; use `py -3` or a virtualenv's `Scripts/python.exe`."
  }
  if (input.output.includes("C:/Program Files/Git/")) {
    return "hint: MSYS converted a /flag argument into a path; double the slash (`//flag`) or prefix the command with `MSYS_NO_PATHCONV=1`."
  }
  if (/[A-Z][A-Za-z]+-[A-Z][A-Za-z]+: command not found/.test(input.output)) {
    return "hint: this is Git Bash, not PowerShell; run PowerShell cmdlets via `powershell -NoProfile -Command '<script>'`."
  }
  if (
    /[A-Za-z]:\\/.test(input.command) &&
    /No such file or directory|unexpected EOF|cannot open file|can't open file/i.test(input.output)
  ) {
    return "hint: backslashes are escape characters in bash; write Windows paths with forward slashes (`E:/path`)."
  }
  if (
    /is not recognized as the name of a cmdlet/i.test(input.output) &&
    /powershell|pwsh/i.test(input.command) &&
    /\$[_?A-Za-z]/.test(input.command) &&
    /-Command\s+"/.test(input.command)
  ) {
    return "hint: bash expanded `$...` inside the double-quoted PowerShell script; use single quotes or a temp .ps1 file."
  }
  return
}

function tail(text: string, maxLines: number, maxBytes: number) {
  const lines = text.split("\n")
  if (lines.length <= maxLines && Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return {
      text,
      cut: false,
    }
  }

  const out: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const size = Buffer.byteLength(lines[i], "utf-8") + (out.length > 0 ? 1 : 0)
    if (bytes + size > maxBytes) {
      if (out.length === 0) {
        const buf = Buffer.from(lines[i], "utf-8")
        let start = buf.length - maxBytes
        if (start < 0) start = 0
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
        out.unshift(buf.subarray(start).toString("utf-8"))
      }
      break
    }
    out.unshift(lines[i])
    bytes += size
  }
  return {
    text: out.join("\n"),
    cut: true,
  }
}

// The output streams of a command stay open as long as any process holds
// their write end, so a command that exits while a child inherited stdout
// still looks "running" until the stream closes. These helpers inspect the
// process tree on Linux so stalled or orphaned calls can name the survivors.
type ProcInfo = { ppid: number; state: string; ticks: number }

async function procTable() {
  const table = new Map<number, ProcInfo>()
  if (process.platform !== "linux") return table
  const entries = await readdir("/proc").catch(() => [] as string[])
  await Promise.all(
    entries.map(async (entry) => {
      if (!/^\d+$/.test(entry)) return
      const stat = await readFile(`/proc/${entry}/stat`, "utf8").catch(() => "")
      const close = stat.lastIndexOf(")")
      if (close < 0) return
      const fields = stat.slice(close + 2).split(" ")
      const ppid = Number(fields[1])
      if (!Number.isFinite(ppid)) return
      table.set(Number(entry), {
        ppid,
        state: fields[0] ?? "?",
        ticks: Number(fields[11] ?? 0) + Number(fields[12] ?? 0),
      })
    }),
  )
  return table
}

function descendants(table: Map<number, ProcInfo>, root: number) {
  const children = new Map<number, number[]>()
  for (const [pid, info] of table) {
    const list = children.get(info.ppid)
    if (list) list.push(pid)
    else children.set(info.ppid, [pid])
  }
  const out = [root]
  for (let i = 0; i < out.length; i++) {
    for (const child of children.get(out[i]) ?? []) out.push(child)
  }
  return out
}

async function cmdline(pid: number) {
  const raw = await readFile(`/proc/${pid}/cmdline`).catch(() => Buffer.alloc(0))
  return raw.toString("utf8").split("\0").filter(Boolean).join(" ").slice(0, 100) || "?"
}

async function cpuTicks(root: number) {
  if (process.platform !== "linux") return undefined
  const table = await procTable()
  const live = descendants(table, root).filter((pid) => table.has(pid))
  if (live.length === 0) return undefined
  return live.reduce((sum, pid) => sum + (table.get(pid)?.ticks ?? 0), 0)
}

async function pipeInodes(pid: number) {
  const out = new Set<string>()
  if (process.platform !== "linux") return out
  for (const fd of ["1", "2"]) {
    const link = await readlink(`/proc/${pid}/fd/${fd}`).catch(() => "")
    if (link.startsWith("pipe:[")) out.add(link)
  }
  return out
}

async function pipeHolders(inodes: Set<string>) {
  const out: Array<{ pid: number; cmd: string }> = []
  if (process.platform !== "linux" || inodes.size === 0) return out
  const entries = await readdir("/proc").catch(() => [] as string[])
  await Promise.all(
    entries.map(async (entry) => {
      if (!/^\d+$/.test(entry)) return
      const fds = await readdir(`/proc/${entry}/fd`).catch(() => [] as string[])
      for (const fd of fds) {
        const link = await readlink(`/proc/${entry}/fd/${fd}`).catch(() => "")
        if (!inodes.has(link)) continue
        out.push({ pid: Number(entry), cmd: await cmdline(Number(entry)) })
        return
      }
    }),
  )
  return out.toSorted((a, b) => a.pid - b.pid)
}

async function processReport(root: number) {
  if (process.platform !== "linux") return [] as string[]
  const table = await procTable()
  const live = descendants(table, root).filter((pid) => table.has(pid))
  if (live.length === 0) return []
  const lines = ["processes still running in the command's process tree:"]
  for (const pid of live.slice(0, 12)) {
    const info = table.get(pid)!
    lines.push(`  pid ${pid} state=${info.state} cpu=${(info.ticks / 100).toFixed(2)}s ${await cmdline(pid)}`)
  }
  if (live.length > 12) lines.push(`  ... and ${live.length - 12} more`)
  return lines
}

const parse = Effect.fn("ShellTool.parse")(function* (command: string, ps: boolean) {
  const tree = yield* Effect.promise(() => parser().then((p) => (ps ? p.ps : p.bash).parse(command)))
  if (!tree) throw new Error("Failed to parse command")
  return tree
})

const ask = Effect.fn("ShellTool.ask")(function* (ctx: Tool.Context, scan: Scan, input: { command: string }) {
  if (scan.dirs.size > 0) {
    const directories = Array.from(scan.dirs)
    const globs = directories.map((dir) => {
      if (process.platform === "win32") return FSUtil.normalizePathPattern(path.join(dir, "*"))
      return path.join(dir, "*")
    })
    yield* ctx.ask({
      permission: "external_directory",
      patterns: globs,
      always: globs,
      metadata: {
        command: input.command,
        directories,
        patterns: globs,
      },
    })
  }

  if (scan.patterns.size === 0) return
  yield* ctx.ask({
    permission: ShellID.ToolID,
    patterns: Array.from(scan.patterns),
    always: Array.from(scan.always),
    metadata: {
      command: input.command,
    },
  })
})

type Command = { process: ChildProcess.Command; unit?: string }

const BASH_MEMORY_MAX = "OPENCODE_BASH_MEMORY_MAX"

// Commands run in their own memory-capped scope so a runaway build or test
// cannot eat the server's cgroup. The default cap is deliberately generous;
// change it with OPENCODE_BASH_MEMORY_MAX (e.g. "12G") in the server
// environment or opt out with OPENCODE_BASH_NO_SCOPE=1.
const BASH_MEMORY_MAX_DEFAULT = "6G"

function memoryMax() {
  const value = process.env[BASH_MEMORY_MAX]?.trim()
  if (!value) return BASH_MEMORY_MAX_DEFAULT
  if (!/^(infinity|\d+(\.\d+)?[KMGTPE]?)$/i.test(value)) return BASH_MEMORY_MAX_DEFAULT
  return value
}

function cmd(shell: string, command: string, cwd: string, env: NodeJS.ProcessEnv): Command {
  if (process.platform === "win32" && Shell.ps(shell)) {
    return {
      process: ChildProcess.make(shell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], {
        cwd,
        env,
        stdin: "ignore",
        detached: false,
      }),
    }
  }

  const scope =
    process.platform === "win32"
      ? undefined
      : Systemd.scope({
          prefix: "opencode-bash",
          properties: [`MemoryMax=${memoryMax()}`, "MemorySwapMax=0"],
          disabled: process.env.OPENCODE_BASH_NO_SCOPE === "1",
        })

  if (scope) {
    // systemd-run execs the payload, so the pid stays the shell's and the
    // existing process-group timeout/kill keeps working.
    return {
      process: ChildProcess.make(scope.argv[0], [...scope.argv.slice(1), shell, "-c", command], {
        cwd,
        env,
        stdin: "ignore",
        detached: true,
      }),
      unit: scope.unit,
    }
  }

  return {
    process: ChildProcess.make(command, [], {
      shell,
      cwd,
      env,
      stdin: "ignore",
      detached: process.platform !== "win32",
    }),
  }
}
const parser = lazy(async () => {
  const { Parser } = await import("web-tree-sitter")
  const { default: treeWasm } = await import("web-tree-sitter/tree-sitter.wasm" as string, {
    with: { type: "wasm" },
  })
  const treePath = resolveWasm(treeWasm)
  await Parser.init({
    locateFile() {
      return treePath
    },
  })
  const { default: bashWasm } = await import("tree-sitter-bash/tree-sitter-bash.wasm" as string, {
    with: { type: "wasm" },
  })
  const { default: psWasm } = await import("tree-sitter-powershell/tree-sitter-powershell.wasm" as string, {
    with: { type: "wasm" },
  })
  const bashPath = resolveWasm(bashWasm)
  const psPath = resolveWasm(psWasm)
  const [bashLanguage, psLanguage] = await Promise.all([Language.load(bashPath), Language.load(psPath)])
  const bash = new Parser()
  bash.setLanguage(bashLanguage)
  const ps = new Parser()
  ps.setLanguage(psLanguage)
  return { bash, ps }
})

export const ShellTool = Tool.define(
  ShellID.ToolID,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const spawner = yield* ChildProcessSpawner
    const fs = yield* FSUtil.Service
    const trunc = yield* Truncate.Service
    const plugin = yield* Plugin.Service
    const flags = yield* RuntimeFlags.Service
    const defaultTimeoutMs = flags.bashDefaultTimeoutMs ?? 2 * 60 * 1000

    const cygpath = Effect.fn("ShellTool.cygpath")(function* (shell: string, text: string) {
      const lines = yield* spawner
        .lines(ChildProcess.make(shell, ["-lc", 'cygpath -w -- "$1"', "_", text]))
        .pipe(Effect.catch(() => Effect.succeed([] as string[])))
      const file = lines[0]?.trim()
      if (!file) return
      return FSUtil.normalizePath(file)
    })

    const resolvePath = Effect.fn("ShellTool.resolvePath")(function* (text: string, root: string, shell: string) {
      if (process.platform === "win32") {
        if (Shell.posix(shell) && text.startsWith("/") && FSUtil.windowsPath(text) === text) {
          const file = yield* cygpath(shell, text)
          if (file) return file
        }
        return FSUtil.normalizePath(path.resolve(root, FSUtil.windowsPath(text)))
      }
      return path.resolve(root, text)
    })

    const argPath = Effect.fn("ShellTool.argPath")(function* (arg: string, cwd: string, ps: boolean, shell: string) {
      const text = ps ? expand(arg, cwd, shell) : home(unquote(arg))
      const file = text && prefix(text)
      if (!file || dynamic(file, ps)) return
      const next = ps ? provider(file) : file
      if (!next) return
      return yield* resolvePath(next, cwd, shell)
    })

    const collect = Effect.fn("ShellTool.collect")(function* (
      root: Node,
      cwd: string,
      ps: boolean,
      shell: string,
      instance: InstanceContext,
    ) {
      const scan: Scan = {
        dirs: new Set<string>(),
        patterns: new Set<string>(),
        always: new Set<string>(),
      }
      const shellKind = ShellID.toKind(Shell.name(shell))

      for (const node of commands(root)) {
        const command = parts(node)
        const tokens = command.map((item) => item.text)
        const cmd = ps || shellKind === "cmd" ? tokens[0]?.toLowerCase() : tokens[0]

        if (cmd && (FILES.has(cmd) || (shellKind === "cmd" && CMD_FILES.has(cmd)))) {
          for (const arg of pathArgs(command, ps, shellKind === "cmd")) {
            const resolved = yield* argPath(arg, cwd, ps, shell)
            yield* Effect.logInfo("resolved path", { arg, resolved })
            if (!resolved || containsPath(resolved, instance)) continue
            const dir = (yield* fs.isDir(resolved)) ? resolved : path.dirname(resolved)
            scan.dirs.add(dir)
          }
        }

        if (tokens.length && (!cmd || !CWD.has(cmd))) {
          scan.patterns.add(source(node))
          scan.always.add(BashArity.prefix(tokens).join(" ") + " *")
        }
      }

      return scan
    })

    const shellEnv = Effect.fn("ShellTool.shellEnv")(function* (ctx: Tool.Context, cwd: string) {
      const extra = yield* plugin.trigger(
        "shell.env",
        { cwd, sessionID: ctx.sessionID, callID: ctx.callID },
        { env: {} },
      )
      const tmp = SessionTmp.dir(Global.Path.tmp, ctx.sessionID)
      yield* fs.ensureDir(tmp).pipe(Effect.orDie)
      return {
        ...process.env,
        TMPDIR: tmp,
        TMP: tmp,
        TEMP: tmp,
        ...extra.env,
      }
    })

    const run = Effect.fn("ShellTool.run")(function* (
      input: {
        shell: string
        command: string
        cwd: string
        env: NodeJS.ProcessEnv
        timeout: number
        stallTimeout?: number
      },
      ctx: Tool.Context,
    ) {
      const limits = yield* trunc.limits()
      const command = cmd(input.shell, input.command, input.cwd, input.env)
      const startedAt = Date.now()
      const keep = limits.maxBytes * 2
      let full = ""
      let last = ""
      let lastOutputAt: number | undefined
      let seen = 0
      let stalled = false
      let orphanedStream = false
      const list: Chunk[] = []
      let used = 0
      let file = ""
      let sink: ReturnType<typeof createWriteStream> | undefined
      let cut = false
      let expired = false
      let aborted = false
      let killed = false
      let oom = false

      const closeSink = Effect.fnUntraced(function* () {
        const stream = sink
        if (!stream) return
        sink = undefined
        if (stream.destroyed || stream.closed) return
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              let settled = false
              const done = () => {
                if (settled) return
                settled = true
                stream.off("close", done)
                stream.off("error", done)
                stream.off("finish", done)
                resolve()
              }
              stream.once("close", done)
              stream.once("error", done)
              stream.once("finish", done)
              stream.end(done)
            }),
        ).pipe(Effect.catch(() => Effect.void))
      })

      yield* ctx.metadata({
        metadata: {
          output: "",
        },
      })

      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.addFinalizer(closeSink)
          const handle = (yield* spawner.spawn(command.process)) as SpawnedHandle
          const pid = Number(handle.pid)
          const pipes = yield* Effect.promise(() => pipeInodes(pid))
          const eof = yield* Deferred.make<void>()

          yield* Effect.forkScoped(
            Stream.runForEach(Stream.decodeText(handle.all), (chunk) => {
              lastOutputAt = Date.now()
              const size = Buffer.byteLength(chunk, "utf-8")
              seen += size
              list.push({ text: chunk, size })
              used += size
              while (used > keep && list.length > 1) {
                const item = list.shift()
                if (!item) break
                used -= item.size
                cut = true
              }

              last = preview(last + chunk)

              if (file) {
                sink?.write(chunk)
              } else {
                full += chunk
                if (Buffer.byteLength(full, "utf-8") > limits.maxBytes) {
                  return trunc.write(ctx.sessionID, full).pipe(
                    Effect.andThen((next) =>
                      Effect.sync(() => {
                        file = next
                        cut = true
                        sink = createWriteStream(next, { flags: "a" })
                        full = ""
                      }),
                    ),
                    Effect.andThen(
                      ctx.metadata({
                        metadata: {
                          output: last,
                        },
                      }),
                    ),
                  )
                }
              }

              return ctx.metadata({
                metadata: {
                  output: last,
                },
              })
            }).pipe(Effect.ensuring(Deferred.succeed(eof, undefined))),
          )

          const abort = Effect.callback<void>((resume) => {
            if (ctx.abort.aborted) return resume(Effect.void)
            const handler = () => resume(Effect.void)
            ctx.abort.addEventListener("abort", handler, { once: true })
            return Effect.sync(() => ctx.abort.removeEventListener("abort", handler))
          })

          const timeout = Effect.sleep(`${input.timeout + 100} millis`)

          const stall = yield* Deferred.make<void>()
          if (input.stallTimeout !== undefined) {
            const limit = input.stallTimeout
            yield* Effect.forkScoped(
              Effect.gen(function* () {
                let lastOutput = seen
                let lastCpu = yield* Effect.promise(() => cpuTicks(pid))
                let progressAt = Date.now()
                while (true) {
                  yield* Effect.sleep("1 seconds")
                  const cpu = yield* Effect.promise(() => cpuTicks(pid))
                  const grew = seen !== lastOutput
                  const busy = cpu !== undefined && lastCpu !== undefined && cpu > lastCpu
                  lastOutput = seen
                  lastCpu = cpu ?? lastCpu
                  if (grew || busy) {
                    progressAt = Date.now()
                    continue
                  }
                  if (Date.now() - progressAt >= limit) {
                    yield* Deferred.succeed(stall, undefined)
                    return
                  }
                }
              }),
            )
          }

          const exit = yield* Effect.raceAll([
            handle.exited.pipe(
              Effect.map(([code, signal]) =>
                signal === null ? { kind: "exit" as const, code } : { kind: "signal" as const, code },
              ),
            ),
            abort.pipe(Effect.map(() => ({ kind: "abort" as const, code: null }))),
            timeout.pipe(Effect.map(() => ({ kind: "timeout" as const, code: null }))),
            ...(input.stallTimeout === undefined
              ? []
              : [Deferred.await(stall).pipe(Effect.map(() => ({ kind: "stall" as const, code: null })))]),
          ])

          const abnormal = exit.kind === "abort" || exit.kind === "timeout" || exit.kind === "stall"
          const report = abnormal ? yield* Effect.promise(() => processReport(pid)) : ([] as string[])

          // Killing is best effort: the process may have exited between the
          // timeout firing and the kill (taskkill then reports "not found").
          // A failed kill must not replace the timeout/abort result, which
          // carries the only explanation the model gets.
          if (exit.kind === "abort") aborted = true
          if (exit.kind === "timeout") expired = true
          if (exit.kind === "stall") stalled = true
          if (abnormal) yield* handle.kill({ forceKillAfter: "3 seconds" }).pipe(Effect.ignore)
          if (abnormal && command.unit) Systemd.stop(command.unit)
          if (exit.kind === "signal") {
            killed = true
            if (command.unit) {
              oom = Systemd.result(command.unit) === "oom-kill"
              Systemd.discard(command.unit)
            }
          }

          // Let the output streams catch up, then stop waiting: a child that
          // inherited stdout must not keep the call open after the command ended.
          const closed = yield* Effect.raceAll([
            Deferred.await(eof).pipe(Effect.as(true)),
            Effect.sleep("2 seconds").pipe(Effect.as(false)),
          ])
          if (!closed) {
            orphanedStream = true
            const holders = yield* Effect.promise(() => pipeHolders(pipes))
            if (holders.length > 0) {
              report.push("processes still holding the command's output stream:")
              for (const item of holders.slice(0, 8)) report.push(`  pid ${item.pid} ${item.cmd}`)
              if (holders.length > 8) report.push(`  ... and ${holders.length - 8} more`)
            }
          }

          return { code: exit.kind === "exit" ? exit.code : null, report }
        }),
      ).pipe(Effect.orDie)

      const code = result.code

      const elapsed = Date.now() - startedAt
      const idle = lastOutputAt === undefined ? elapsed : Date.now() - lastOutputAt

      const meta: string[] = []
      if (expired) {
        if (lastOutputAt === undefined) {
          meta.push(
            `shell tool terminated command after exceeding timeout ${input.timeout} ms and it produced no output at all. If the command is genuinely silent that long, retry with a larger timeout value in milliseconds; otherwise it is probably stuck waiting on a lock, input, or a forked child that holds stdout. Do not pipe possibly-blocking commands through tail, head, or grep, which withhold output until exit: redirect to a file instead (command > /tmp/run.log 2>&1; echo exit=$?) and read the log in a follow-up call.`,
          )
        } else if (idle >= 10_000) {
          meta.push(
            `shell tool terminated command after exceeding timeout ${input.timeout} ms; it produced no new output for the last ${Math.round(idle / 1000)}s. If output was expected to keep arriving, the command is probably stuck on a lock, input, or a forked child holding stdout rather than being slow, so investigate before retrying with a larger timeout value in milliseconds.`,
          )
        } else {
          meta.push(
            `shell tool terminated command after exceeding timeout ${input.timeout} ms while output was still arriving. If this command is expected to take longer and is not waiting for interactive input, retry with a larger timeout value in milliseconds.`,
          )
        }
      }
      if (aborted) {
        meta.push(
          idle >= 10_000
            ? `User aborted the command; it produced no output for the last ${Math.round(idle / 1000)}s. Before rerunning it, check whether it is waiting on a lock, input, or a forked child holding stdout, and consider redirecting its output to a log file and bounding it with a timeout.`
            : "User aborted the command",
        )
      }
      if (stalled) {
        meta.push(
          `command was terminated after ${input.stallTimeout} ms without new output or CPU activity (stall timeout). It is probably stuck on a lock, input, or a forked child holding stdout. Raise or remove stallTimeout if it is expected to be idle that long.`,
        )
      }
      if (
        (expired || stalled || aborted) &&
        input.command.includes("|") &&
        !(expired && lastOutputAt === undefined)
      ) {
        meta.push(
          "the command contains a pipe; a filter such as tail, head, grep, wc, or sort withholds output until the command exits, so a slow command shows nothing while it runs. Redirect to a log file (`command > /tmp/run.log 2>&1; echo exit=$?`) and read the log in a follow-up call instead of piping.",
        )
      }
      if (orphanedStream) {
        meta.push(
          "the command exited but child processes still hold its output stream, so the call returned after a short grace period and output may be incomplete. Background processes must redirect their output (for example `command > /tmp/out.log 2>&1 &`) so they do not hold the shell tool's stream.",
        )
      }
      if (oom) {
        meta.push(
          `command was killed by the OOM killer inside its ${memoryMax()} memory-capped scope. Raise ${BASH_MEMORY_MAX} in the server environment or split the command. Scope: ${command.unit}.scope`,
        )
      } else if (killed) {
        meta.push("command was terminated by a signal")
      }
      const raw = list.map((item) => item.text).join("")
      const end = tail(raw, limits.maxLines, limits.maxBytes)
      if (end.cut) cut = true
      if (!file && end.cut) {
        file = yield* trunc.write(ctx.sessionID, raw)
      }

      let output = end.text
      if (!output) output = "(no output)"

      if (cut && file) {
        output = `...output truncated...\n\nFull output saved to: ${file}\n\n` + output
      }

      meta.push(...result.report)
      const hint = shellHint({ command: input.command, output: raw, exit: code, platform: process.platform })
      if (hint) meta.push(hint)
      if (meta.length > 0) {
        output += "\n\n<shell_metadata>\n" + meta.join("\n") + "\n</shell_metadata>"
      }
      return {
        title: input.command,
        metadata: {
          output: last || preview(output),
          exit: code,
          truncated: cut,
          ...(cut && file ? { outputPath: file } : {}),
        },
        output,
      }
    })

    return () =>
      Effect.gen(function* () {
        const cfg = yield* config.get()
        const shell = Shell.acceptable(cfg.shell)
        const name = Shell.name(shell)
        const limits = yield* trunc.limits()
        const prompt = ShellPrompt.render(name, process.platform, limits, defaultTimeoutMs)
        yield* Effect.logInfo("shell tool using shell", { shell })

        return {
          description: prompt.description,
          parameters: prompt.parameters,
          execute: (params: Parameters, ctx: Tool.Context) =>
            Effect.gen(function* () {
              const instanceCtx = yield* InstanceState.context
              const cwd = params.workdir
                ? yield* resolvePath(params.workdir, instanceCtx.directory, shell)
                : instanceCtx.directory
              if (params.timeout !== undefined && params.timeout < 0) {
                throw new Error(`Invalid timeout value: ${params.timeout}. Timeout must be a positive number.`)
              }
              const timeout = params.timeout ?? defaultTimeoutMs
              const ps = Shell.ps(shell)
              yield* Effect.scoped(
                Effect.gen(function* () {
                  const tree = yield* Effect.acquireRelease(parse(params.command, ps), (tree) =>
                    Effect.sync(() => tree.delete()),
                  )
                  const scan = yield* collect(tree.rootNode, cwd, ps, shell, instanceCtx)
                  if (!containsPath(cwd, instanceCtx)) scan.dirs.add(cwd)
                  yield* ask(ctx, scan, params)
                }),
              )

              return yield* run(
                {
                  shell,
                  command: params.command,
                  cwd,
                  env: yield* shellEnv(ctx, cwd),
                  timeout,
                  stallTimeout: params.stallTimeout,
                },
                ctx,
              )
            }),
        }
      })
  }),
)

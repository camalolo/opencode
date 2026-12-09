import fs from "node:fs"

// Run one command inside a transient systemd user scope so its memory is
// accounted and capped separately from the opencode service. Scopes are
// siblings of opencode.service, so a runaway child cannot consume the
// server's own cgroup budget. Fail-open: without a usable user systemd
// (containers, desktops) callers spawn exactly as before.
const usable = new Map<string, boolean>()

export type Scope = {
  unit: string
  argv: string[]
}

export function scope(input: {
  prefix: string
  properties: string[]
  disabled?: boolean
  collect?: boolean
  bindToOwner?: boolean
}): Scope | undefined {
  if (input.disabled) return undefined
  const properties = [...input.properties]
  // A scope is a sibling of the server's own unit, so nothing stops it when the
  // server dies. BindsTo makes systemd stop it when the owning unit stops —
  // crash, SIGKILL or `systemctl restart` included — without the restart
  // propagation PartOf would add. Callers that can leave durable work behind
  // (e.g. background jobs from the shell tool) must not opt in.
  const owner = input.bindToOwner ? ownerUnit() : undefined
  if (owner) properties.push(`BindsTo=${owner}`)
  if (!available(properties)) return undefined
  const unit = `${input.prefix}-${crypto.randomUUID()}`
  return {
    unit,
    argv: [
      "systemd-run",
      "--user",
      "--quiet",
      "--scope",
      ...(input.collect ? ["--collect"] : []),
      ...properties.flatMap((property) => ["-p", property]),
      "--unit",
      unit,
      "--",
    ],
  }
}

// The .service unit this process lives under (e.g. `opencode.service`). The
// user manager is excluded so terminal/dev launches stay unbound; binding to
// it would only fire at logout, after opencode is already gone.
function ownerUnit() {
  if (process.platform !== "linux") return undefined
  try {
    return unitFromCgroup(fs.readFileSync("/proc/self/cgroup", "utf8"))
  } catch {
    // no /proc access — fail open, spawn without a binding
    return undefined
  }
}

export function unitFromCgroup(content: string) {
  const components = content.split("\n").flatMap((line) => line.slice(line.lastIndexOf(":") + 1).split("/"))
  for (let index = components.length - 1; index >= 0; index--) {
    const name = components[index]
    if (!name.endsWith(".service") || name.startsWith("user@")) continue
    return name
  }
  return undefined
}

// Fire-and-forget cleanup for aborted commands: systemd stops every process
// left in the scope, including children that escaped the process group.
export function stop(unit: string) {
  Bun.spawn(["systemctl", "--user", "stop", `${unit}.scope`], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  })
}

// Why a scope ended: "oom-kill" means the kernel killed a process in it for
// exceeding its memory cap. Only readable while the unit is loaded — failed
// scopes keep their record, successful ones disappear on their own.
export function result(unit: string) {
  try {
    const out = Bun.spawnSync(["systemctl", "--user", "show", `${unit}.scope`, "-p", "Result", "--value"], {
      stdin: "ignore",
      stderr: "ignore",
    })
    if (out.exitCode !== 0) return undefined
    return out.stdout.toString().trim() || undefined
  } catch {
    return undefined
  }
}

// Failed transient scopes stay loaded until reset; clear ours after reading
// the result so a crashing command cannot accumulate units.
export function discard(unit: string) {
  void (async () => {
    const stopped = Bun.spawn(["systemctl", "--user", "stop", `${unit}.scope`], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    })
    await stopped.exited
    Bun.spawn(["systemctl", "--user", "reset-failed", `${unit}.scope`], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    })
  })().catch(() => {})
}

// Probe with the exact properties the caller will use, so a property the
// local systemd rejects falls back to a plain spawn instead of failing every
// command. systemd-run execs the payload in place; the caller's pid stays.
function available(properties: string[]) {
  const key = properties.join("\n")
  const cached = usable.get(key)
  if (cached !== undefined) return cached
  const ok = process.platform === "linux" && probe(properties)
  usable.set(key, ok)
  return ok
}

function probe(properties: string[]) {
  try {
    return (
      Bun.spawnSync([
        "systemd-run",
        "--user",
        "--quiet",
        "--scope",
        "--collect",
        ...properties.flatMap((property) => ["-p", property]),
        "true",
      ]).exitCode === 0
    )
  } catch {
    return false
  }
}

export * as Systemd from "./systemd"

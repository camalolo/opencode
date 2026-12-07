// Aggregate the CPU profile windows written by the in-process sampler
// (OPENCODE_CPU_PROFILE_DIR) into per-function self/inclusive time.
// Usage: node cpu-report.mjs [dir] [hours=24] [topN=30] [--stacks]
//   dir    default ~/.local/share/opencode/log/cpuprofile
//   hours  only windows overlapping the last N hours (0 = all)
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
const positional = args.filter((arg) => !arg.startsWith("--"))
const dir = positional[0] || path.join(os.homedir(), ".local/share/opencode/log/cpuprofile")
const hours = Number(positional[1] || 24)
const top = Number(positional[2] || 30)
const since = hours > 0 ? Date.now() - hours * 3_600_000 : 0

let names
try {
  names = fs.readdirSync(dir).filter((name) => name.startsWith("cpu-") && name.endsWith(".json")).sort()
} catch (error) {
  console.error(`cannot read ${dir}: ${error.message}`)
  process.exit(1)
}

const functions = new Map()
const stacks = new Map()
let files = 0
let samples = 0
let intervalMs = 1
let start = Infinity
let end = -Infinity

for (const name of names) {
  let data
  try {
    data = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))
  } catch {
    continue
  }
  const from = Date.parse(data.start)
  const to = Date.parse(data.end)
  if (Number.isFinite(from) && Number.isFinite(to) && to < since) continue
  files++
  samples += data.samples || 0
  intervalMs = data.intervalMs || intervalMs
  start = Math.min(start, Number.isFinite(from) ? from : start)
  end = Math.max(end, Number.isFinite(to) ? to : end)
  for (const fn of data.functions || []) {
    const key = `${fn.name}\t${fn.url}\t${fn.line}`
    const known = functions.get(key) || { ...fn, self: 0, total: 0, windows: 0 }
    known.self += fn.self
    known.total += fn.total
    known.windows++
    functions.set(key, known)
  }
  for (const item of data.stacks || []) {
    stacks.set(item.stack, (stacks.get(item.stack) || 0) + item.samples)
  }
}

if (files === 0) {
  console.log(`no windows in ${dir} for the last ${hours}h`)
  process.exit(0)
}

const cpuMs = samples * intervalMs
const spanMs = Math.max(1, end - start)
console.log(`== ${dir}`)
console.log(
  `   ${files} windows, ${samples} samples (${(cpuMs / 1000).toFixed(0)}s CPU) over ${(spanMs / 3_600_000).toFixed(1)}h`,
)

console.log("\n   self%     self_s   total_s  windows  function  location")
const rows = [...functions.values()].sort((a, b) => b.self - a.self).slice(0, top)
for (const fn of rows) {
  const location = fn.url ? `${fn.url.replace(os.homedir(), "~")}:${fn.line}` : "(native)"
  console.log(
    (100 * fn.self / samples).toFixed(1).padStart(8),
    (fn.self * intervalMs / 1000).toFixed(1).padStart(10),
    (fn.total * intervalMs / 1000).toFixed(1).padStart(9),
    String(fn.windows).padStart(8),
    " ",
    fn.name,
    location,
  )
}

if (flag("--stacks")) {
  console.log("\n   stack (outermost > leaf)  samples")
  for (const [stack, count] of [...stacks.entries()].sort((a, b) => b[1] - a[1]).slice(0, top)) {
    console.log(String(count).padStart(8), " ", stack)
  }
}

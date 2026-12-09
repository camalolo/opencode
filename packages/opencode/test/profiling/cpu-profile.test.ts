import { describe, expect, it } from "bun:test"
import { mkdtemp, readdir, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CpuProfile } from "@/profiling/cpu-profile"

const frame = (name: string, line: number) => ({ name, sourceURL: "/src/app.ts", line })

describe("cpu profile", () => {
  it("attributes self samples to the leaf frame and inclusive samples to the stack", () => {
    const bucket = CpuProfile.empty(1000)
    CpuProfile.aggregate(bucket, {
      interval: 0.001,
      traces: [
        { timestamp: 1, frames: [frame("inner", 10), frame("outer", 20)] },
        { timestamp: 2, frames: [frame("inner", 10), frame("outer", 20)] },
        { timestamp: 3, frames: [frame("other", 30)] },
      ],
    })

    expect(bucket.samples).toBe(3)
    const payload = CpuProfile.payload(bucket)
    expect(payload.functions).toEqual([
      { name: "inner", url: "/src/app.ts", line: 10, self: 2, total: 2 },
      { name: "other", url: "/src/app.ts", line: 30, self: 1, total: 1 },
      { name: "outer", url: "/src/app.ts", line: 20, self: 0, total: 2 },
    ])
    expect(payload.stacks).toEqual([
      { stack: "outer > inner", samples: 2 },
      { stack: "other", samples: 1 },
    ])
  })

  it("counts recursive functions once per sample and ignores frames without a known line", () => {
    const bucket = CpuProfile.empty(1000)
    CpuProfile.aggregate(bucket, {
      interval: 0.001,
      traces: [{ timestamp: 1, frames: [{ name: "loop", sourceURL: "/src/app.ts", line: 4294967295 }, frame("loop", 0)] }],
    })

    expect([...bucket.functions.values()]).toEqual([
      { name: "loop", url: "/src/app.ts", line: 0, self: 1, total: 1 },
    ])
  })

  it("samples at full rate while work happens and near-idle otherwise", () => {
    expect(CpuProfile.cadence(false)).toBe(0.001)
    expect(CpuProfile.cadence(true)).toBe(0.5)
    expect(CpuProfile.payload(CpuProfile.empty(1000, CpuProfile.cadence(true))).intervalMs).toBe(500)
  })

  it("keeps window boundaries on schedule so a window equal to the drain interval still repeats", () => {
    expect(CpuProfile.schedule(1000, 900, 999)).toBeUndefined()
    expect(CpuProfile.schedule(1000, 900, 1000)).toBe(1900)
    expect(CpuProfile.schedule(1000, 900, 1001)).toBe(1900)
    expect(CpuProfile.schedule(1000, 60, 1000)).toBe(1060)
    expect(CpuProfile.schedule(1060, 60, 1120)).toBe(1180)
    expect(CpuProfile.schedule(1000, 900, 5000)).toBe(5500)
  })

  it("writes a window file and prunes files older than the retention", async () => {
    const directory = await mkdtemp(join(tmpdir(), "cpu-profile-"))
    const old = join(directory, "cpu-20250101T000000Z.json")
    await writeFile(old, "{}")
    const stale = new Date(Date.now() - 3 * 86_400_000)
    await utimes(old, stale, stale)

    const bucket = CpuProfile.empty(Date.now())
    CpuProfile.aggregate(bucket, { interval: 0.001, traces: [{ timestamp: 1, frames: [frame("hot", 1)] }] })
    await CpuProfile.write(directory, bucket, { keepDays: 1, maxBytes: 1024 * 1024 })

    const files = await readdir(directory)
    expect(files.some((file) => file.startsWith("cpu-2025"))).toBe(false)
    expect(files.filter((file) => file.endsWith(".json"))).toHaveLength(1)
  })
})

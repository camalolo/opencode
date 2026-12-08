import path from "node:path"
import { expect } from "bun:test"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import type { ConfigMCPV1 } from "@opencode-ai/core/v1/config/mcp"
import { Effect } from "effect"
import { InstanceStore } from "@/project/instance-store"
import { MCP } from "../../src/mcp/index"
import { testInstanceStoreLayer, tmpdirScoped } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(MCP.node))
const fixture = path.join(import.meta.dir, "../fixture/mcp-pool-stdio.ts")
const cwd = path.dirname(fixture)

function local(pidFile: string, overrides: Partial<ConfigMCPV1.Local> = {}): ConfigMCPV1.Info {
  return {
    type: "local",
    command: [process.execPath, fixture],
    cwd,
    pool: true,
    environment: { MCP_POOL_PID_FILE: pidFile },
    ...overrides,
  }
}

const config = (mcp: Record<string, ConfigMCPV1.Info>) => ({ mcp })

function readPids(file: string) {
  return Effect.promise(async () => {
    const text = await Bun.file(file)
      .text()
      .catch(() => "")
    return text.split("\n").filter(Boolean).map(Number)
  })
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function waitForExit(pid: number) {
  return pollWithTimeout(
    Effect.promise(async () => (alive(pid) ? undefined : true)),
    `shared mcp process ${pid} did not exit`,
  )
}

it.effect("shares one local server between directories", () =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    const pidFile = path.join(root, "pids")
    const a = yield* tmpdirScoped({ config: config({ pooled: local(pidFile) }) })
    const b = yield* tmpdirScoped({ config: config({ pooled: local(pidFile) }) })
    const store = yield* InstanceStore.Service
    const mcp = yield* MCP.Service

    const toolsA = yield* store.provide({ directory: a }, mcp.tools())
    const toolsB = yield* store.provide({ directory: b }, mcp.tools())

    expect(Object.keys(toolsA)).toEqual(["pooled_where"])
    expect(Object.keys(toolsB)).toEqual(["pooled_where"])
    expect(toolsA.pooled_where.def.description).toBe(cwd)
    expect(toolsA.pooled_where.client).toBe(toolsB.pooled_where.client)
    expect(yield* readPids(pidFile)).toHaveLength(1)

    const pid = (yield* readPids(pidFile))[0]
    yield* store.disposeDirectory(a)
    expect(Object.keys(yield* store.provide({ directory: b }, mcp.tools()))).toEqual(["pooled_where"])
    yield* store.disposeDirectory(b)
    yield* waitForExit(pid)
  }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
)

it.effect("keeps local servers per directory without a fixed cwd", () =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    const pidFile = path.join(root, "pids")
    const a = yield* tmpdirScoped({ config: config({ pooled: local(pidFile, { cwd: undefined }) }) })
    const b = yield* tmpdirScoped({ config: config({ pooled: local(pidFile, { cwd: undefined }) }) })
    const store = yield* InstanceStore.Service
    const mcp = yield* MCP.Service

    const toolsA = yield* store.provide({ directory: a }, mcp.tools())
    const toolsB = yield* store.provide({ directory: b }, mcp.tools())

    expect(toolsA.pooled_where.def.description).toBe(a)
    expect(toolsB.pooled_where.def.description).toBe(b)
    expect(yield* readPids(pidFile)).toHaveLength(2)
  }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
)

it.effect("does not share servers with different settings", () =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    const a = yield* tmpdirScoped({ config: config({ pooled: local(path.join(root, "a.pids")) }) })
    const b = yield* tmpdirScoped({ config: config({ pooled: local(path.join(root, "b.pids")) }) })
    const store = yield* InstanceStore.Service
    const mcp = yield* MCP.Service

    yield* store.provide({ directory: a }, mcp.tools())
    yield* store.provide({ directory: b }, mcp.tools())

    expect(yield* readPids(path.join(root, "a.pids"))).toHaveLength(1)
    expect(yield* readPids(path.join(root, "b.pids"))).toHaveLength(1)
  }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
)

it.effect("disconnecting one directory keeps the shared server for the others", () =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    const pidFile = path.join(root, "pids")
    const a = yield* tmpdirScoped({ config: config({ pooled: local(pidFile) }) })
    const b = yield* tmpdirScoped({ config: config({ pooled: local(pidFile) }) })
    const store = yield* InstanceStore.Service
    const mcp = yield* MCP.Service

    yield* store.provide({ directory: a }, mcp.tools())
    yield* store.provide({ directory: b }, mcp.tools())
    const pid = (yield* readPids(pidFile))[0]
    expect(yield* store.provide({ directory: a }, mcp.status())).toMatchObject({ pooled: { status: "connected" } })

    yield* store.provide({ directory: a }, mcp.disconnect("pooled"))

    expect(alive(pid)).toBe(true)
    expect(yield* readPids(pidFile)).toHaveLength(1)
    expect(Object.keys(yield* store.provide({ directory: b }, mcp.tools()))).toEqual(["pooled_where"])

    yield* store.disposeDirectory(b)
    yield* waitForExit(pid)
  }).pipe(Effect.provide(testInstanceStoreLayer), Effect.provide(AppNodeBuilder.build(CrossSpawnSpawner.node))),
)

import { describe, expect, test } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { Database } from "@opencode-ai/core/database/database"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { ReadState } from "../../src/tool/read-state"
import { SessionID } from "../../src/session/schema"
import { testSessionSeed, tmpdir } from "../fixture/fixture"

const sessionID = SessionID.make("ses_test-read-state")
const filepath = "/tmp/opencode/read-state-fixture.txt"

const layers = (filename: string) =>
  LayerNode.compile(LayerNode.group([ReadState.node, testSessionSeed(sessionID)]), [
    [Database.node, Database.layerFromPath(filename)],
  ])

const run = <A, E>(filename: string, effect: Effect.Effect<A, E, ReadState.Service>) =>
  Effect.runPromise(effect.pipe(Effect.provide(layers(filename))))

const mark = (filename: string, id: SessionID, file: string) =>
  run(
    filename,
    Effect.gen(function* () {
      yield* (yield* ReadState.Service).markRead(id, file)
    }),
  )

const hasRead = (filename: string, id: SessionID, file: string) =>
  run(
    filename,
    Effect.gen(function* () {
      return yield* (yield* ReadState.Service).hasRead(id, file)
    }),
  )

describe("ReadState", () => {
  test("remembers reads across a fresh database layer", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "read-state.db")

    await mark(filename, sessionID, filepath)

    expect(await hasRead(filename, sessionID, filepath)).toBe(true)
  })

  test("does not report other files or other sessions as read", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "read-state.db")

    await mark(filename, sessionID, filepath)

    expect(await hasRead(filename, sessionID, "/tmp/opencode/never-read.txt")).toBe(false)
    expect(await hasRead(filename, SessionID.make("ses_test-other"), filepath)).toBe(false)
  })

  test("marking a read twice is idempotent", async () => {
    await using tmp = await tmpdir()
    const filename = path.join(tmp.path, "read-state.db")

    await mark(filename, sessionID, filepath)
    await mark(filename, sessionID, filepath)

    expect(await hasRead(filename, sessionID, filepath)).toBe(true)
  })
})

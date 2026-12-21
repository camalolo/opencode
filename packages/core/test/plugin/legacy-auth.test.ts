import { describe, expect } from "bun:test"
import path from "node:path"
import { Effect, Layer, Schema } from "effect"
import { AppNodeBuilder } from "@opencode-ai/core/effect/app-node-builder"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Config } from "@opencode-ai/core/config"
import { Credential } from "@opencode-ai/core/credential"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Integration } from "@opencode-ai/core/integration"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { LegacyAuthPlugin } from "@opencode-ai/core/plugin/legacy-auth"
import { testEffect } from "../lib/effect"
import { tmpdir } from "../fixture/tmpdir"
import { host } from "./host"

const it = testEffect(Layer.empty)
const decode = Schema.decodeUnknownSync(Config.Info)

const config = Config.Service.of({
  entries: () =>
    Effect.succeed([
      new Config.Document({
        type: "document",
        info: decode({ providers: { camalolo: {} } }),
      }),
    ]),
})

const modelsDev = ModelsDev.Service.of({
  get: () =>
    Effect.succeed({
      openai: { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], models: {} },
    }),
  refresh: () => Effect.void,
})

function harness(data: string) {
  return AppNodeBuilder.build(LayerNode.group([Credential.node, FSUtil.node, Global.node]), [
    [Global.node, Global.layerWith({ data, tmp: data })],
  ])
}

const withAuth = <A, E, R>(
  auth: string | undefined,
  body: (dir: string) => Effect.Effect<A, E, R | Credential.Service>,
) =>
  Effect.acquireUseRelease(
    Effect.promise(() => tmpdir()),
    (tmp) =>
      Effect.gen(function* () {
        if (auth !== undefined) yield* Effect.promise(() => Bun.write(path.join(tmp.path, "auth.json"), auth))
        return yield* body(tmp.path).pipe(Effect.provide(harness(tmp.path)))
      }),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

describe("LegacyAuthPlugin", () => {
  it.effect("imports legacy api keys for configured and models.dev providers", () =>
    withAuth(
      JSON.stringify({
        camalolo: { type: "api", key: "legacy-key", metadata: { region: "us" } },
        openai: { type: "api", key: "openai-key" },
        "custom-integration": { type: "api", key: "search-key" },
        anthropic: { type: "oauth", refresh: "refresh", access: "access", expires: 1 },
      }),
      () =>
        Effect.gen(function* () {
          const credentials = yield* Credential.Service
          yield* LegacyAuthPlugin.effect(host()).pipe(
            Effect.provideService(Config.Service, config),
            Effect.provideService(ModelsDev.Service, modelsDev),
          )

          const camalolo = yield* credentials.list(Integration.ID.make("camalolo"))
          expect(camalolo).toHaveLength(1)
          expect(camalolo[0]?.label).toBe("default")
          expect(camalolo[0]?.value).toEqual({ type: "key", key: "legacy-key", metadata: { region: "us" } })

          const openai = yield* credentials.list(Integration.ID.make("openai"))
          expect(openai[0]?.value).toEqual({ type: "key", key: "openai-key" })

          expect(yield* credentials.list(Integration.ID.make("custom-integration"))).toEqual([])
          expect(yield* credentials.list(Integration.ID.make("anthropic"))).toEqual([])
        }),
    ),
  )

  it.effect("never overwrites an existing credential", () =>
    withAuth(JSON.stringify({ camalolo: { type: "api", key: "legacy-key" } }), () =>
      Effect.gen(function* () {
        const credentials = yield* Credential.Service
        yield* credentials.create({
          integrationID: Integration.ID.make("camalolo"),
          label: "Console",
          value: Credential.Key.make({ type: "key", key: "existing-key" }),
        })

        yield* LegacyAuthPlugin.effect(host()).pipe(
          Effect.provideService(Config.Service, config),
          Effect.provideService(ModelsDev.Service, modelsDev),
        )

        const imported = yield* credentials.list(Integration.ID.make("camalolo"))
        expect(imported).toHaveLength(1)
        expect(imported[0]?.label).toBe("Console")
        expect(imported[0]?.value).toEqual({ type: "key", key: "existing-key" })
      }),
    ),
  )

  it.effect("ignores missing or invalid auth files", () =>
    Effect.forEach([undefined, "{not json"], (content) =>
      withAuth(content, () =>
        Effect.gen(function* () {
          const credentials = yield* Credential.Service
          yield* LegacyAuthPlugin.effect(host()).pipe(
            Effect.provideService(Config.Service, config),
            Effect.provideService(ModelsDev.Service, modelsDev),
          )
          expect(yield* credentials.all()).toEqual([])
        }),
      ),
    ),
  )
})

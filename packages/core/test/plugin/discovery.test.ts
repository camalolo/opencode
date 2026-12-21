import { describe, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/unstable/http"
import { Catalog } from "@opencode-ai/core/catalog"
import { Config } from "@opencode-ai/core/config"
import { ConfigProviderPlugin } from "@opencode-ai/core/config/plugin/provider"
import { Credential } from "@opencode-ai/core/credential"
import { Integration } from "@opencode-ai/core/integration"
import { ModelV2 } from "@opencode-ai/core/model"
import { ModelsDev } from "@opencode-ai/core/models-dev"
import { PluginV2 } from "@opencode-ai/core/plugin"
import { PluginHost } from "@opencode-ai/core/plugin/host"
import { DiscoveryPlugin } from "@opencode-ai/core/plugin/discovery"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const decode = Schema.decodeUnknownSync(Config.Info)

function config(document: Config.Info) {
  return Config.Service.of({
    entries: () =>
      Effect.succeed([
        new Config.Document({
          type: "document",
          info: document,
        }),
      ]),
  })
}

function modelsDev(data: Record<string, ModelsDev.Provider> = {}) {
  return ModelsDev.Service.of({
    get: () => Effect.succeed(data),
    refresh: () => Effect.void,
  })
}

function mockHttp(body: string) {
  const requests: Array<{ url: string; authorization: string | undefined }> = []
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push({ url: request.url, authorization: request.headers.authorization as string | undefined })
      return HttpClientResponse.fromWeb(request, new Response(body, { status: 200 }))
    }),
  )
  return { http, requests }
}

const endpoint = {
  object: "list",
  data: [
    {
      id: "hybrid-fast",
      name: "Hybrid Fast Remote",
      release_date: "2026-12-14",
      input_modalities: ["text", "image", "pdf"],
      reasoning_levels: ["low", "high"],
      context_length: 1_000_000,
      limit: { context: 900_000, output: 131_072 },
      cost: { input: 0.042, output: 0.184, cache_read: 0.041, cache_write: 0 },
      capabilities: { reasoning: { supported: true, effort: ["low", "high"] } },
    },
    {
      id: "hybrid",
      name: "Hybrid Remote",
      input_modalities: ["text", "image/jpeg"],
      pricing: { input_per_1m: 0.1, output_per_1m: 0.2, cached_input_per_1m: 0.05 },
    },
    {
      id: "speech",
      output_modalities: ["audio"],
    },
    {
      id: "retired",
      active: false,
    },
  ],
}

describe("DiscoveryPlugin", () => {
  it.effect("registers discovered models with mapped metadata and sends the credential key", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)
      const credentials = yield* Credential.Service
      const providerID = ProviderV2.ID.make("camalolo")
      const document = decode({
        providers: {
          camalolo: {
            name: "Inference Proxy",
            discover: true,
            api: {
              type: "aisdk",
              package: "@ai-sdk/openai-compatible",
              url: "https://inference.test/api/v1",
              settings: {},
            },
          },
        },
      })
      yield* credentials.create({
        integrationID: Integration.ID.make("camalolo"),
        value: Credential.Key.make({ type: "key", key: "secret" }),
      })
      const { http, requests } = mockHttp(JSON.stringify(endpoint))

      yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provideService(Config.Service, config(document)))
      yield* DiscoveryPlugin.effect(host).pipe(
        Effect.provideService(Config.Service, config(document)),
        Effect.provideService(ModelsDev.Service, modelsDev()),
        Effect.provideService(HttpClient.HttpClient, http),
      )

      expect(requests).toEqual([{ url: "https://inference.test/api/v1/models", authorization: "Bearer secret" }])

      const fast = yield* catalog.model.get(providerID, ModelV2.ID.make("hybrid-fast"))
      expect(fast).toMatchObject({
        id: "hybrid-fast",
        providerID: "camalolo",
        name: "Hybrid Fast Remote",
        api: {
          id: "hybrid-fast",
          type: "aisdk",
          package: "@ai-sdk/openai-compatible",
          url: "https://inference.test/api/v1",
        },
        capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
        time: { released: Date.parse("2026-12-14") },
        cost: [{ input: 0.042, output: 0.184, cache: { read: 0.041, write: 0 } }],
        limit: { context: 1_000_000, output: 131_072 },
        enabled: true,
        status: "active",
      })
      expect(fast?.variants).toEqual([
        expect.objectContaining({ id: "low", body: { reasoning_effort: "low" } }),
        expect.objectContaining({ id: "high", body: { reasoning_effort: "high" } }),
      ])
      expect(fast?.variants.map((variant) => variant.headers)).toEqual([{}, {}])

      const hybrid = yield* catalog.model.get(providerID, ModelV2.ID.make("hybrid"))
      expect(hybrid?.capabilities.input).toEqual(["text", "image"])
      expect(hybrid?.cost).toEqual([{ input: 0.1, output: 0.2, cache: { read: 0.05, write: 0 } }])
      expect(hybrid?.variants).toEqual([])

      expect(yield* catalog.model.get(providerID, ModelV2.ID.make("speech"))).toBeUndefined()
      expect(yield* catalog.model.get(providerID, ModelV2.ID.make("retired"))).toBeUndefined()
    }),
  )

  it.effect("keeps config-declared models ahead of discovered ones", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)
      const providerID = ProviderV2.ID.make("camalolo")
      const document = decode({
        providers: {
          camalolo: {
            discover: true,
            api: {
              type: "aisdk",
              package: "@ai-sdk/openai-compatible",
              url: "https://inference.test/api/v1",
            },
            models: {
              "hybrid-fast": { name: "Declared Fast" },
            },
          },
        },
      })
      const { http } = mockHttp(JSON.stringify(endpoint))

      yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provideService(Config.Service, config(document)))
      yield* DiscoveryPlugin.effect(host).pipe(
        Effect.provideService(Config.Service, config(document)),
        Effect.provideService(ModelsDev.Service, modelsDev()),
        Effect.provideService(HttpClient.HttpClient, http),
      )

      const declared = yield* catalog.model.get(providerID, ModelV2.ID.make("hybrid-fast"))
      expect(declared?.name).toBe("Declared Fast")
      expect(declared?.variants).toEqual([])
      expect((yield* catalog.model.get(providerID, ModelV2.ID.make("hybrid")))?.name).toBe("Hybrid Remote")
    }),
  )

  it.effect("falls back to models.dev metadata for the base URL and skips non-openai-compatible providers", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)
      const document = decode({
        providers: {
          acme: { discover: true },
          other: {
            discover: false,
            api: { type: "aisdk", package: "@ai-sdk/anthropic", url: "https://anthropic.test/v1" },
          },
        },
      })
      const { http, requests } = mockHttp(JSON.stringify(endpoint))
      const data: Record<string, ModelsDev.Provider> = {
        acme: {
          id: "acme",
          name: "Acme",
          env: [],
          npm: "@ai-sdk/openai-compatible",
          api: "https://acme.test/v1",
          models: {},
        },
      }

      yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provideService(Config.Service, config(document)))
      yield* DiscoveryPlugin.effect(host).pipe(
        Effect.provideService(Config.Service, config(document)),
        Effect.provideService(ModelsDev.Service, modelsDev(data)),
        Effect.provideService(HttpClient.HttpClient, http),
      )

      expect(requests).toEqual([{ url: "https://acme.test/v1/models", authorization: undefined }])
      expect(yield* catalog.model.get(ProviderV2.ID.make("acme"), ModelV2.ID.make("hybrid"))).toBeDefined()
      expect(yield* catalog.model.get(ProviderV2.ID.make("other"), ModelV2.ID.make("hybrid"))).toBeUndefined()
    }),
  )

  it.effect("ignores endpoints that fail or return non-JSON", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const plugin = yield* PluginV2.Service
      const host = yield* PluginHost.make(plugin)
      const providerID = ProviderV2.ID.make("camalolo")
      const document = decode({
        providers: {
          camalolo: {
            discover: true,
            api: {
              type: "aisdk",
              package: "@ai-sdk/openai-compatible",
              url: "https://inference.test/api/v1",
            },
          },
        },
      })
      const http = HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("forbidden", { status: 403 }))),
      )

      yield* ConfigProviderPlugin.Plugin.effect(host).pipe(Effect.provideService(Config.Service, config(document)))
      yield* DiscoveryPlugin.effect(host).pipe(
        Effect.provideService(Config.Service, config(document)),
        Effect.provideService(ModelsDev.Service, modelsDev()),
        Effect.provideService(HttpClient.HttpClient, http),
      )

      expect(yield* catalog.model.get(providerID, ModelV2.ID.make("hybrid"))).toBeUndefined()
      expect(yield* catalog.provider.get(providerID)).toBeDefined()
    }),
  )
})

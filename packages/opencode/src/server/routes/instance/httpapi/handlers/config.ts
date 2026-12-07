import { Config } from "@/config/config"
import { Provider } from "@/provider/provider"
import * as InstanceState from "@/effect/instance-state"
import { Effect } from "effect"
import { HttpServerResponse } from "effect/unstable/http"
import { HttpApiBuilder } from "effect/unstable/httpapi"
import { InstanceHttpApi } from "../api"
import { markInstanceForDisposal } from "../lifecycle"

export const configHandlers = HttpApiBuilder.group(InstanceHttpApi, "config", (handlers) =>
  Effect.gen(function* () {
    const providerSvc = yield* Provider.Service
    const configSvc = yield* Config.Service

    // PERF: the public provider list is the models.dev catalog plus connected
    // providers (several MB of JSON); building it validates and deep-copies
    // every model. Serve memoized bytes while the provider revision is
    // unchanged. The same Uint8Array is reused so the compression middleware
    // memoizes the compressed form too.
    let providerCache: { revision: number; json: Uint8Array } | undefined

    const get = Effect.fn("ConfigHttpApi.get")(function* () {
      return yield* configSvc.get()
    })

    const update = Effect.fn("ConfigHttpApi.update")(function* (ctx) {
      yield* configSvc.update(ctx.payload)
      yield* markInstanceForDisposal(yield* InstanceState.context)
      return ctx.payload
    })

    const providers = Effect.fn("ConfigHttpApi.providers")(function* () {
      const revision = yield* providerSvc.revision()
      if (providerCache?.revision === revision) {
        return HttpServerResponse.uint8Array(providerCache.json, { contentType: "application/json" })
      }
      const all = yield* providerSvc.list()
      const result = {
        providers: Object.values(all).map(Provider.toPublicInfo),
        default: Provider.defaultModelIDs(all),
      }
      const json = new TextEncoder().encode(JSON.stringify(result))
      providerCache = { revision, json }
      return HttpServerResponse.uint8Array(json, { contentType: "application/json" })
    })

    return handlers.handle("get", get).handle("update", update).handleRaw("providers", providers)
  }),
)

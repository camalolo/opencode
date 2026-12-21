import path from "node:path"
import { Effect, Option, Schema } from "effect"
import { Config } from "../config"
import { Credential } from "../credential"
import { FSUtil } from "../fs-util"
import { Global } from "../global"
import { Integration } from "../integration"
import { ModelsDev } from "../models-dev"
import { define } from "./internal"

const LegacyKey = Schema.Struct({
  type: Schema.Literal("api"),
  key: Schema.String,
  metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
})
const decodeJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)
const decodeKey = Schema.decodeUnknownOption(LegacyKey)

export const LegacyAuthPlugin = define<
  Config.Service | Credential.Service | FSUtil.Service | Global.Service | ModelsDev.Service
>({
  id: "legacy-auth",
  effect: Effect.fn(function* () {
    const config = yield* Config.Service
    const credentials = yield* Credential.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const modelsDev = yield* ModelsDev.Service
    const text = yield* fs.readFileStringSafe(path.join(global.data, "auth.json")).pipe(Effect.orDie)
    if (text === undefined) return
    const input = Option.getOrUndefined(decodeJson(text))
    if (!isRecord(input)) return

    const configProviders = (yield* config.entries()).flatMap((entry) =>
      entry.type === "document" ? Object.keys(entry.info.providers ?? {}) : [],
    )
    const modelsDevProviders = yield* modelsDev.get()
    const known = new Set([...Object.keys(modelsDevProviders), ...configProviders])

    for (const [id, raw] of Object.entries(input)) {
      const value = Option.getOrUndefined(decodeKey(raw))
      if (!value) continue
      const integrationID = Integration.ID.make(id.replace(/\/+$/, ""))
      if (!integrationID || !known.has(integrationID)) continue
      if ((yield* credentials.list(integrationID)).length > 0) continue
      yield* credentials.create({
        integrationID,
        value: Credential.Key.make({ type: "key", key: value.key, metadata: value.metadata }),
      })
    }
  }),
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

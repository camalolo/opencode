import { ConfigV1 } from "@opencode-ai/core/v1/config/config"
import { EventV2 } from "@opencode-ai/core/event"
import { EventManifest } from "@/event-manifest"
import { InstanceDisposed } from "@/server/event"
import "@opencode-ai/core/account"
import "@/server/event"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/unstable/httpapi"
import { described } from "./metadata"

const GlobalHealth = Schema.Struct({
  healthy: Schema.Literal(true),
  version: Schema.String,
})

const SyncEventSchemas = EventManifest.Latest.values()
  .flatMap((definition) => {
    if (!definition.durable) return []
    return [
      Schema.Struct({
        type: Schema.Literal("sync"),
        id: EventV2.ID,
        syncEvent: Schema.Struct({
          type: Schema.Literal(EventV2.versionedType(definition.type, definition.durable.version)),
          id: EventV2.ID,
          seq: Schema.Finite,
          aggregateID: Schema.String,
          data: definition.data,
        }),
      }).annotate({ identifier: `SyncEvent.${definition.type}` }),
    ]
  })
  .toArray()

const GlobalEventSchema = Schema.Struct({
  directory: Schema.String,
  project: Schema.optional(Schema.String),
  workspace: Schema.optional(Schema.String),
  payload: Schema.Union([
    ...EventManifest.Latest.values()
      .map((definition) =>
        Schema.Struct({ id: EventV2.ID, type: Schema.Literal(definition.type), properties: definition.data }),
      )
      .toArray(),
    InstanceDisposed,
    ...SyncEventSchemas,
  ]),
}).annotate({ identifier: "GlobalEvent" })

export const GlobalUpgradeInput = Schema.Struct({
  target: Schema.optional(Schema.String),
})

const GlobalUpgradeResult = Schema.Union([
  Schema.Struct({
    success: Schema.Literal(true),
    version: Schema.String,
  }),
  Schema.Struct({
    success: Schema.Literal(false),
    error: Schema.String,
  }),
])

export const GlobalDeployQuery = Schema.Struct({
  timeout: Schema.optional(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0)),
  ),
})

const GlobalDeployStartResult = Schema.Struct({
  started: Schema.Boolean,
  reason: Schema.optional(Schema.String),
}).annotate({ identifier: "GlobalDeployStartResult" })

const GlobalDeployStatus = Schema.Struct({
  // "resume" is the post-restart boot phase: the new server process is up but
  // still restoring sessions the deploy interrupted; announced by DeployResume.
  // "restore" is the HEAD~1 rewind step of POST /global/restore.
  phase: Schema.Literals(["idle", "restore", "resume", "pull", "install", "build", "manifest", "drain", "restart"]),
  startedAt: Schema.optional(Schema.Finite),
  error: Schema.optional(Schema.String),
  activeSessions: Schema.optional(Schema.Array(Schema.String)),
}).annotate({ identifier: "GlobalDeployStatus" })

export const GlobalRetentionQuery = Schema.Struct({
  days: Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(36500)),
})

export const GlobalRetentionStartInput = Schema.Struct({
  days: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(36500)),
})

const GlobalRetentionPreview = Schema.Struct({
  days: Schema.Finite,
  candidates: Schema.Finite,
}).annotate({ identifier: "GlobalRetentionPreview" })

const GlobalRetentionStartResult = Schema.Struct({
  started: Schema.Boolean,
  reason: Schema.optional(Schema.String),
  candidates: Schema.optional(Schema.Finite),
}).annotate({ identifier: "GlobalRetentionStartResult" })

const GlobalRetentionStatus = Schema.Struct({
  running: Schema.Boolean,
  days: Schema.optional(Schema.Finite),
  startedAt: Schema.optional(Schema.Finite),
  finishedAt: Schema.optional(Schema.Finite),
  candidates: Schema.optional(Schema.Finite),
  deleted: Schema.optional(Schema.Finite),
  error: Schema.optional(Schema.String),
}).annotate({ identifier: "GlobalRetentionStatus" })

export const GlobalPaths = {
  health: "/global/health",
  event: "/global/event",
  config: "/global/config",
  dispose: "/global/dispose",
  upgrade: "/global/upgrade",
  deploy: "/global/deploy",
  restore: "/global/restore",
  retention: "/global/session-retention",
  retentionStatus: "/global/session-retention/status",
} as const

export const GlobalApi = HttpApi.make("global").add(
  HttpApiGroup.make("global")
    .add(
      HttpApiEndpoint.get("health", GlobalPaths.health, {
        success: described(GlobalHealth, "Health information"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.health",
          summary: "Get health",
          description: "Get health information about the OpenCode server.",
        }),
      ),
      HttpApiEndpoint.get("event", GlobalPaths.event, {
        success: GlobalEventSchema,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.event",
          summary: "Get global events",
          description: "Subscribe to global events from the OpenCode system using server-sent events.",
        }),
      ),
      HttpApiEndpoint.get("configGet", GlobalPaths.config, {
        success: described(ConfigV1.Info, "Get global config info"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.get",
          summary: "Get global configuration",
          description: "Retrieve the current global OpenCode configuration settings and preferences.",
        }),
      ),
      HttpApiEndpoint.patch("configUpdate", GlobalPaths.config, {
        payload: ConfigV1.Info,
        success: described(ConfigV1.Info, "Successfully updated global config"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.config.update",
          summary: "Update global configuration",
          description: "Update global OpenCode configuration settings and preferences.",
        }),
      ),
      HttpApiEndpoint.post("dispose", GlobalPaths.dispose, {
        success: described(Schema.Boolean, "Global disposed"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.dispose",
          summary: "Dispose instance",
          description: "Clean up and dispose all OpenCode instances, releasing all resources.",
        }),
      ),
      HttpApiEndpoint.post("upgrade", GlobalPaths.upgrade, {
        payload: [HttpApiSchema.NoContent, GlobalUpgradeInput],
        success: described(GlobalUpgradeResult, "Upgrade result"),
        error: HttpApiError.BadRequest,
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.upgrade",
          summary: "Upgrade opencode",
          description: "Upgrade opencode to the specified version or latest if not specified.",
        }),
      ),
      HttpApiEndpoint.get("deployStatus", GlobalPaths.deploy, {
        success: described(GlobalDeployStatus, "Self-deploy status"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.deploy.status",
          summary: "Get deploy status",
          description: "Get the current phase of a self-deploy (pull, build, restart).",
        }),
      ),
      HttpApiEndpoint.post("deployStart", GlobalPaths.deploy, {
        query: GlobalDeployQuery,
        success: described(GlobalDeployStartResult, "Self-deploy started"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.deploy.start",
          summary: "Start self-deploy",
          description:
            "Pull, rebuild the web UI, then restart the server via the configured restart command. Sessions mid-turn are interrupted immediately and resumed after the restart with a deploy notice; the timeout query parameter is accepted for compatibility but no longer used.",
        }),
      ),
      HttpApiEndpoint.post("deployRestore", GlobalPaths.restore, {
        success: described(GlobalDeployStartResult, "Self-restore started"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.restore.start",
          summary: "Restore previous commit",
          description:
            "Undo the last deploy pull by resetting the source checkout to HEAD~1 (history kept, so the next deploy pull fast-forwards back), rebuild the web UI from the restored commit, then restart via the configured restart command. Sessions mid-turn are interrupted and resumed after the restart, same as deploy.",
        }),
      ),
      HttpApiEndpoint.get("retentionPreview", GlobalPaths.retention, {
        query: GlobalRetentionQuery,
        success: described(GlobalRetentionPreview, "Sessions that would be deleted"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.retention.preview",
          summary: "Preview old sessions",
          description:
            "Count whole sessions (parent session and its children) whose newest activity anywhere is older than the given number of days. Read-only.",
        }),
      ),
      HttpApiEndpoint.post("retentionStart", GlobalPaths.retention, {
        payload: GlobalRetentionStartInput,
        success: described(GlobalRetentionStartResult, "Session prune started"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.retention.start",
          summary: "Delete old sessions",
          description:
            "Delete every session the preview would report, in the background. Sessions with a pending sleep are never deleted. Poll the status endpoint for progress.",
        }),
      ),
      HttpApiEndpoint.get("retentionStatus", GlobalPaths.retentionStatus, {
        success: described(GlobalRetentionStatus, "Session prune status"),
      }).annotateMerge(
        OpenApi.annotations({
          identifier: "global.retention.status",
          summary: "Get session prune status",
          description: "Get progress of the running (or last) background session prune.",
        }),
      ),
    )
    .annotateMerge(OpenApi.annotations({ title: "global", description: "Global server routes." })),
)

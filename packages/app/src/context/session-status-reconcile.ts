import { retry } from "@opencode-ai/core/util/retry"
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client"
import { batch } from "solid-js"
import { produce, reconcile } from "solid-js/store"
import type { ServerSession } from "./server-session"

// Re-fetch one directory's turn statuses into the shared store and drop the
// directory's statuses the server no longer reports. A page that loads (or
// resyncs) while a turn is already running missed the session.status busy
// event, so without this the chat renders idle until an unrelated reconnect.
// The delete is scoped to the directory: other directories' statuses are
// owned by their own bootstraps and reconciles.
export async function reconcileDirectoryStatus(input: {
  client: OpencodeClient
  directory: string
  session: Pick<ServerSession, "get" | "set" | "resolve">
  protocol?: Promise<"v1" | "v2">
}) {
  if ((await input.protocol) !== "v1") return
  const response = await retry(() => input.client.session.status({ directory: input.directory }))
  const statuses = response.data ?? {}
  input.session.set(
    "session_status",
    produce((draft) => {
      for (const sessionID of Object.keys(draft)) {
        if (statuses[sessionID]) continue
        if (input.session.get(sessionID)?.directory !== input.directory) continue
        delete draft[sessionID]
      }
    }),
  )
  batch(() => {
    for (const [sessionID, status] of Object.entries(statuses)) {
      input.session.set("session_status", sessionID, reconcile(status))
    }
  })
  await Promise.all(Object.keys(statuses).map((sessionID) => input.session.resolve(sessionID).catch(() => undefined)))
}

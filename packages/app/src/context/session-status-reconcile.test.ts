import { describe, expect, test } from "bun:test"
import type { OpencodeClient, Session } from "@opencode-ai/sdk/v2/client"
import { createStore } from "solid-js/store"
import type { ServerSession } from "./server-session"
import { reconcileDirectoryStatus } from "./session-status-reconcile"

const session = (id: string, directory = "/repo"): Session => ({
  id,
  slug: id,
  projectID: "project",
  directory,
  title: id,
  version: "1",
  time: { created: 1, updated: 1 },
})

// Minimal shared-store fixture: the reconcile only touches session_status and
// reads info for the directory-scoped delete filter.
function fixture() {
  const [data, setData] = createStore<{
    info: Record<string, Session | undefined>
    session_status: Record<string, { type: string } & Record<string, unknown>>
  }>({ info: {}, session_status: {} })
  const resolved: string[] = []
  const store = {
    get: (sessionID: string) => data.info[sessionID],
    resolve: async (sessionID: string) => {
      resolved.push(sessionID)
    },
    set: setData,
  } as unknown as Pick<ServerSession, "get" | "set" | "resolve">
  return { data, setData, resolved, store }
}

function statusClient(response: Record<string, unknown>) {
  const requests: unknown[] = []
  const client = {
    session: {
      status: async (parameters: unknown) => {
        requests.push(parameters)
        return { data: response }
      },
    },
  } as unknown as OpencodeClient
  return { requests, client }
}

describe("reconcileDirectoryStatus", () => {
  test("seeds the directory's turn statuses", async () => {
    const ctx = fixture()
    const { requests, client } = statusClient({ ses_busy: { type: "busy" } })
    ctx.setData("info", "ses_busy", session("ses_busy"))

    await reconcileDirectoryStatus({
      client,
      directory: "/repo",
      session: ctx.store,
      protocol: Promise.resolve("v1"),
    })

    expect(requests).toEqual([{ directory: "/repo" }])
    expect(ctx.data.session_status.ses_busy).toEqual({ type: "busy" })
    expect(ctx.resolved).toEqual(["ses_busy"])
  })

  test("drops only this directory's stale statuses and keeps other directories' statuses", async () => {
    const ctx = fixture()
    const { client } = statusClient({})
    ctx.setData("info", "ses_stale", session("ses_stale"))
    ctx.setData("info", "ses_other", session("ses_other", "/elsewhere"))
    ctx.setData("session_status", "ses_stale", { type: "busy" })
    ctx.setData("session_status", "ses_other", { type: "busy" })
    ctx.setData("session_status", "ses_unknown", { type: "busy" })

    await reconcileDirectoryStatus({
      client,
      directory: "/repo",
      session: ctx.store,
      protocol: Promise.resolve("v1"),
    })

    expect(ctx.data.session_status.ses_stale).toBeUndefined()
    expect(ctx.data.session_status.ses_other).toEqual({ type: "busy" })
    expect(ctx.data.session_status.ses_unknown).toEqual({ type: "busy" })
  })

  test("replaces a stale status shape with the server's response", async () => {
    const ctx = fixture()
    const { client } = statusClient({ ses_retry: { type: "retry", attempt: 2, next: 10 } })
    ctx.setData("info", "ses_retry", session("ses_retry"))
    ctx.setData("session_status", "ses_retry", { type: "busy" })

    await reconcileDirectoryStatus({
      client,
      directory: "/repo",
      session: ctx.store,
      protocol: Promise.resolve("v1"),
    })

    expect(ctx.data.session_status.ses_retry).toEqual({ type: "retry", attempt: 2, next: 10 })
  })

  test("does nothing on the v2 protocol", async () => {
    const ctx = fixture()
    const { requests, client } = statusClient({ ses_busy: { type: "busy" } })

    await reconcileDirectoryStatus({
      client,
      directory: "/repo",
      session: ctx.store,
      protocol: Promise.resolve("v2"),
    })

    expect(requests).toEqual([])
    expect(ctx.data.session_status.ses_busy).toBeUndefined()
  })
})

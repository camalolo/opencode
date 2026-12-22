import type { SessionApi } from "@opencode-ai/client/promise"
import { normalizeSessionInfo } from "@/utils/session"
import type { OpencodeClient } from "@opencode-ai/sdk/v2/client"

export async function loadRootSessions(input: { api: Pick<SessionApi, "list">; directory: string; limit: number }) {
  const data: ReturnType<typeof normalizeSessionInfo>[] = []
  let cursor: string | undefined
  for (;;) {
    const result = await input.api.list({
      directory: input.directory,
      parentID: null,
      limit: input.limit,
      order: "desc",
      ...(cursor ? { cursor } : {}),
    })
    data.push(...result.data.map(normalizeSessionInfo).filter((session) => !session.unattended))
    if (data.length >= input.limit) {
      return { data: data.slice(0, input.limit), limit: input.limit, limited: true } as const
    }
    const next = result.cursor?.next
    if (result.data.length === 0 || !next) return { data, limit: input.limit, limited: true } as const
    cursor = next
  }
}

export async function loadRootSessionsV1(input: { client: OpencodeClient; directory: string; limit: number }) {
  try {
    const result = await input.client.session.list({ directory: input.directory, roots: true, limit: input.limit })
    return {
      data: (result.data ?? []).filter((session) => !session.unattended),
      limit: input.limit,
      limited: true,
    } as const
  } catch {
    const result = await input.client.session.list({ directory: input.directory, roots: true })
    return {
      data: (result.data ?? []).filter((session) => !session.unattended),
      limit: input.limit,
      limited: false,
    } as const
  }
}

export function estimateRootSessionTotal(input: { count: number; limit: number; limited: boolean }) {
  if (!input.limited) return input.count
  if (input.count < input.limit) return input.count
  return input.count + 1
}

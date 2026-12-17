export * as SessionTmp from "./session-temp"

import path from "path"

export const SESSIONS_DIRECTORY = "sessions"

const SESSION_SEGMENT = /^ses_[A-Za-z0-9_-]+$/

export function sessionsDir(root: string) {
  return path.join(root, SESSIONS_DIRECTORY)
}

export function glob(root: string) {
  return path.join(sessionsDir(root), "*")
}

export function dir(root: string, sessionID: string) {
  if (!SESSION_SEGMENT.test(sessionID)) throw new Error(`Invalid session ID for temp directory: ${sessionID}`)
  return path.join(sessionsDir(root), sessionID)
}

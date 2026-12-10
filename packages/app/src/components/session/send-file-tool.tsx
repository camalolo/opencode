import { createMemo, Show } from "solid-js"
import { ToolRegistry, type ToolProps } from "@opencode-ai/session-ui/message-part"
import { GenericTool } from "@opencode-ai/session-ui/basic-tool"
import { AttachmentCardV2 } from "@opencode-ai/session-ui/v2/attachment-card-v2"
import { typeLabel } from "@opencode-ai/session-ui/message-file"
import { useSDK } from "@/context/sdk"
import { useServerSDK } from "@/context/server-sdk"

type SendFileMetadata = {
  path?: string
  filename?: string
  mime?: string
  size?: number
  download?: boolean
}

let downloadNonce = 0

// The endpoint answers with Content-Disposition: attachment, so the download
// attribute is only a hint; auth rides the ?auth_token= query credential the
// endpoint accepts (same base64 user:pass format as Basic auth).
export function sendFileDownloadUrl(input: {
  server: { url: string; username?: string; password?: string }
  directory: string
  path: string
}) {
  const url = new URL("/file/download", input.server.url)
  url.searchParams.set("directory", input.directory)
  url.searchParams.set("path", input.path)
  // Unique per request so a repeat download of the same file is not mistaken
  // for the previous one; browsers can suppress a second navigation to an
  // already-downloaded URL. The server ignores unknown query params.
  url.searchParams.set("nonce", `${Date.now().toString(36)}${(downloadNonce++).toString(36)}`)
  if (input.server.password) {
    url.searchParams.set("auth_token", btoa(`${input.server.username ?? "opencode"}:${input.server.password}`))
  }
  return url.toString()
}

// Programmatic download used for the auto-download on completion, where no user
// gesture is available. Explicit clicks render a real anchor instead: browsers
// can treat a script-triggered click as an automatic download and suppress
// repeat downloads, while a real navigation is always honoured.
export function downloadSendFile(input: {
  server: { url: string; username?: string; password?: string }
  directory: string
  path: string
  filename: string
}) {
  const anchor = document.createElement("a")
  anchor.href = sendFileDownloadUrl(input)
  anchor.download = input.filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  const units = ["KB", "MB", "GB", "TB"]
  let value = bytes
  let unit = -1
  do {
    value /= 1024
    unit++
  } while (value >= 1024 && unit < units.length - 1)
  return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${units[unit]}`
}

export function SendFileTool(props: ToolProps) {
  const sdk = useSDK()
  const serverSDK = useServerSDK()
  const metadata = createMemo(() => (props.metadata ?? {}) as SendFileMetadata)
  const ready = createMemo(
    () => props.status === "completed" && metadata().download === true && !!metadata().path && !!metadata().filename,
  )

  const href = createMemo(() => {
    const meta = metadata()
    if (!meta.path) return undefined
    return sendFileDownloadUrl({
      server: serverSDK().server.http,
      directory: sdk().directory,
      path: meta.path,
    })
  })

  const label = createMemo(() => {
    const meta = metadata()
    if (!meta.filename) return ""
    const size = meta.size ? ` \u00B7 ${formatSize(meta.size)}` : ""
    return `${typeLabel(meta.filename, meta.mime ?? "", "FILE")}${size}`
  })

  return (
    <Show when={ready()} fallback={<GenericTool tool={props.tool} status={props.status} input={props.input} />}>
      <AttachmentCardV2
        href={href()}
        download={metadata().filename}
        title={metadata().filename ?? ""}
        hover={metadata().path}
        clickable
      >
        {label()}
      </AttachmentCardV2>
    </Show>
  )
}

ToolRegistry.register({ name: "send_file_to_user", render: SendFileTool })

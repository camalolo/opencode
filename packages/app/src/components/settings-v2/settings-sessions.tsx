import { ButtonV2 } from "@opencode-ai/ui/v2/button-v2"
import { Dialog, DialogHeader, DialogTitle } from "@opencode-ai/ui/v2/dialog-v2"
import { SelectV2 } from "@opencode-ai/ui/v2/select-v2"
import { useDialog } from "@opencode-ai/ui/context/dialog"
import { Show, createEffect, onCleanup, onMount, type Component } from "solid-js"
import { createStore } from "solid-js/store"
import { useLanguage } from "@/context/language"
import { usePlatform } from "@/context/platform"
import { useServer, type ServerConnection } from "@/context/server"
import { authTokenFromCredentials } from "@/utils/server"
import { SettingsListV2 } from "./parts/list"
import { SettingsRowV2 } from "./parts/row"
import "./settings-v2.css"

type RetentionStatus = {
  running: boolean
  days?: number
  startedAt?: number
  finishedAt?: number
  candidates?: number
  deleted?: number
  error?: string
}

type RetentionStart = {
  started: boolean
  reason?: string
  candidates?: number
}

// Age presets offered in the picker; the server validates the range.
const AGE_OPTIONS = [7, 30, 90, 180, 365].map((days) => ({ value: String(days), label: `${days}d` }))

function errorMessage(error: unknown) {
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string")
    return error.message
  return
}

function createRetentionApi(input: {
  server: () => ServerConnection.HttpBase | undefined
  fetch: typeof globalThis.fetch
}) {
  const request = async <T,>(path: string, init?: { method?: "POST"; body?: unknown }): Promise<T> => {
    const server = input.server()
    if (!server) throw new Error("No server connection")
    const headers: Record<string, string> = {}
    if (server.password)
      headers.Authorization = `Basic ${authTokenFromCredentials({ username: server.username, password: server.password })}`
    if (init?.body !== undefined) headers["Content-Type"] = "application/json"
    const response = await input.fetch(new URL(path, server.url), {
      method: init?.method,
      headers,
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    })
    const payload: unknown = await response.json().catch(() => undefined)
    if (!response.ok) throw payload
    return payload as T
  }

  return {
    preview: (days: number) =>
      request<{ days: number; candidates: number }>(`/global/session-retention?days=${days}`),
    start: (days: number) =>
      request<RetentionStart>("/global/session-retention", { method: "POST", body: { days } }),
    status: () => request<RetentionStatus>("/global/session-retention/status"),
  }
}

export const SettingsSessions: Component = () => {
  const language = useLanguage()
  const server = useServer()
  const platform = usePlatform()
  const dialog = useDialog()
  const api = createRetentionApi({
    server: () => server.current?.http,
    fetch: (platform.fetch ?? globalThis.fetch).bind(globalThis),
  })

  const [state, setState] = createStore({
    days: 30,
    preview: 0,
    previewLoading: true,
    previewError: undefined as string | undefined,
    status: undefined as RetentionStatus | undefined,
    error: undefined as string | undefined,
  })

  let timer: ReturnType<typeof setInterval> | undefined
  const stopPolling = () => {
    if (timer === undefined) return
    clearInterval(timer)
    timer = undefined
  }
  const refreshStatus = async () => {
    const status = await api.status().catch(() => undefined)
    if (!status) return
    const wasRunning = state.status?.running === true
    setState("status", status)
    if (status.running) return
    stopPolling()
    if (wasRunning) void loadPreview(state.days)
  }
  const startPolling = () => {
    stopPolling()
    timer = setInterval(() => void refreshStatus(), 1000)
  }
  onCleanup(stopPolling)

  const loadPreview = async (days: number) => {
    setState({ previewLoading: true, previewError: undefined })
    try {
      const result = await api.preview(days)
      setState({ preview: result.candidates, previewLoading: false })
    } catch (error) {
      setState({
        previewLoading: false,
        previewError: errorMessage(error) ?? language.t("common.requestFailed"),
      })
    }
  }

  createEffect(() => {
    const days = state.days
    void loadPreview(days)
  })

  onMount(() => {
    void refreshStatus().then(() => {
      if (state.status?.running) startPolling()
    })
  })

  const start = async () => {
    setState("error", undefined)
    try {
      const result = await api.start(state.days)
      if (!result.started) {
        setState("error", result.reason ?? language.t("common.requestFailed"))
        return
      }
      void refreshStatus()
      startPolling()
    } catch (error) {
      setState("error", errorMessage(error) ?? language.t("common.requestFailed"))
    }
  }

  const confirm = () => {
    void dialog.push(() => (
      <Dialog fit>
        <DialogHeader>
          <DialogTitle>{language.t("settings.sessions.confirm.title")}</DialogTitle>
        </DialogHeader>
        <div class="flex flex-col gap-4 px-5 pb-4">
          <span class="text-[13px] text-v2-text-text-base">
            {language.plural("settings.sessions.confirm.message", state.preview)}
          </span>
          <div class="flex justify-end gap-2">
            <ButtonV2 variant="ghost-muted" size="small" onClick={() => dialog.close()}>
              {language.t("common.cancel")}
            </ButtonV2>
            <ButtonV2
              variant="danger"
              size="small"
              onClick={() => {
                dialog.close()
                void start()
              }}
            >
              {language.t("common.delete")}
            </ButtonV2>
          </div>
        </div>
      </Dialog>
    ))
  }

  const selected = () => AGE_OPTIONS.find((option) => option.value === String(state.days)) ?? AGE_OPTIONS[1]
  const running = () => state.status?.running === true

  const previewText = () => {
    if (state.previewLoading) return language.t("common.loading")
    if (state.previewError) return state.previewError
    if (state.preview === 0) return language.t("settings.sessions.none")
    return language.plural("settings.sessions.preview", state.preview)
  }

  const statusText = () => {
    const status = state.status
    if (!status) return undefined
    if (status.running)
      return language.t("settings.sessions.progress", {
        deleted: status.deleted ?? 0,
        total: status.candidates ?? 0,
      })
    if (!status.finishedAt) return undefined
    if (status.error) return language.t("settings.sessions.failed")
    if (!status.deleted) return language.t("settings.sessions.none")
    return language.plural("settings.sessions.done", status.deleted)
  }

  return (
    <>
      <div class="settings-v2-tab-header">
        <h2 class="settings-v2-tab-title">{language.t("settings.sessions.title")}</h2>
        <p class="m-0 mt-2 text-[13px] leading-5 text-v2-text-text-muted">
          {language.t("settings.sessions.description")}
        </p>
      </div>
      <div class="settings-v2-tab-body">
        <section class="settings-v2-section">
          <SettingsListV2>
            <SettingsRowV2 title={language.t("settings.sessions.age")} description={previewText()}>
              <SelectV2
                appearance="inline"
                options={AGE_OPTIONS}
                current={selected()}
                value={(option) => option.value}
                label={(option) => option.label}
                onSelect={(option) => option && setState("days", Number(option.value))}
                placement="bottom-end"
                gutter={6}
                disabled={running()}
              />
            </SettingsRowV2>
            <SettingsRowV2 title={language.t("settings.sessions.action")} description={statusText() ?? ""}>
              <ButtonV2
                variant="danger"
                size="small"
                disabled={state.previewLoading || state.preview === 0 || running()}
                onClick={confirm}
              >
                {language.t("common.delete")}
              </ButtonV2>
            </SettingsRowV2>
          </SettingsListV2>
          <Show when={state.error}>
            <span class="text-[13px] text-v2-state-fg-danger">{state.error}</span>
          </Show>
        </section>
      </div>
    </>
  )
}

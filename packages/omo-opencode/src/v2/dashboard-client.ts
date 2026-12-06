import type { Plugin } from "@opencode/plugin/tui"
import { log } from "../shared/logger"
import { dashboardChannel, type DashboardSnapshot } from "./dashboard-channel"
import { dashboardLabel } from "./dashboard-label"
import type { DashboardViewState } from "./dashboard-view"

export type NativeDashboardState =
  | Exclude<DashboardViewState, { readonly kind: "ready" }>
  | { readonly kind: "ready"; readonly snapshot: DashboardSnapshot }

// Covers the ~2 s plugin boot window after a server start, when the channel answers 503/400.
const RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000] as const
// After the budget is spent, one slow probe at a time: a session whose tasks never change gets no event to reload on.
const RECOVERY_INTERVAL_MS = 30_000

// Names the failure class (client reason, declared error tag, RPC error type) without echoing server text.
function failureReason(error: unknown): string {
  const reason =
    error instanceof Error
      ? error.name === "ClientError"
        ? error.message
        : error.name
      : typeof error === "object" && error !== null && "type" in error && typeof error.type === "string"
        ? error.type
        : "Unknown error"
  return dashboardLabel(reason).slice(0, 80) || "Unknown error"
}

export function createDashboardClient(
  context: Pick<Plugin.Context, "client" | "data">,
  publish: (state: NativeDashboardState | null) => void,
) {
  const rpc = context.client.rpc(dashboardChannel)
  const lifetime = new AbortController()
  let sessionID: string | undefined
  let directory: string | undefined
  // Identity of the current selection: bumps on select, delete and dispose, never per request.
  let generation = 0
  let disposed = false
  let shown: DashboardSnapshot | undefined
  let failures = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let flight: { readonly turn: number; again: boolean; done: Promise<void> } | undefined
  const cancelRetry = (): void => {
    clearTimeout(retry)
    retry = undefined
  }
  const forget = (): void => {
    generation++
    shown = undefined
    failures = 0
    cancelRetry()
  }
  const loadOnce = async (turn: number): Promise<void> => {
    const id = sessionID
    const location = id ? context.data.session.get(id)?.location : undefined
    if (!id || !location) {
      publish(null)
      return
    }
    try {
      const snapshot = await rpc.get({ sessionID: id }, { location, signal: lifetime.signal })
      if (disposed || turn !== generation || sessionID !== id) return
      if (context.data.session.get(id)?.location.directory !== location.directory) return
      failures = 0
      shown = snapshot === null || snapshot.sessionID !== id ? undefined : snapshot
      publish(shown === undefined ? null : { kind: "ready", snapshot: shown })
    } catch (error) {
      if (disposed || turn !== generation) return
      log("[v2] dashboard load failed", { sessionID: id, attempt: failures, error })
      // Until the budget is spent the sidebar keeps its loading state; a good snapshot stays visible throughout.
      if (shown === undefined && failures === RETRY_DELAYS_MS.length)
        publish({ kind: "error", message: failureReason(error) })
      const delay = RETRY_DELAYS_MS[failures] ?? RECOVERY_INTERVAL_MS
      failures++
      retry = setTimeout(() => {
        retry = undefined
        void refresh()
      }, delay)
    }
  }
  // Single flight per selection: invalidations during a load collapse into one trailing load.
  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    if (flight?.turn === generation) {
      flight.again = true
      return flight.done
    }
    const current = { turn: generation, again: false, done: Promise.resolve() }
    flight = current
    current.done = (async () => {
      do {
        current.again = false
        cancelRetry()
        await loadOnce(current.turn)
      } while (current.again && !disposed && current.turn === generation)
      if (flight === current) flight = undefined
    })()
    return current.done
  }
  const offChanged = rpc.events.on("changed", (event) => {
    if (disposed || !sessionID) return
    const location = context.data.session.get(sessionID)?.location
    if (!location || event.location.directory !== location.directory) return
    if (event.data.sessionIDs !== undefined && !event.data.sessionIDs.includes(sessionID)) return
    void refresh()
  })
  const offConnected = context.data.on("server.connected", () => {
    void refresh()
  })
  const offDeleted = context.data.on("session.deleted", (event) => {
    if (event.data.sessionID !== sessionID) return
    forget()
    sessionID = undefined
    directory = undefined
    publish(null)
  })
  const actionOptions = (id: string) => {
    const location = context.data.session.get(id)?.location
    if (disposed || id !== sessionID || !location || location.directory !== directory)
      throw new Error("Dashboard session changed; reopen the dashboard")
    return { location, signal: lifetime.signal }
  }
  return {
    refresh,
    cancelTask: (input: { readonly sessionID: string; readonly taskID: string }) =>
      rpc.cancelTask(input, actionOptions(input.sessionID)),
    retryTask: (input: { readonly sessionID: string; readonly taskID: string }) =>
      rpc.retryTask(input, actionOptions(input.sessionID)),
    stopMonitor: (input: { readonly sessionID: string; readonly monitorID: string }) =>
      rpc.stopMonitor(input, actionOptions(input.sessionID)),
    select: (id: string | undefined): Promise<void> => {
      const nextDirectory = id ? context.data.session.get(id)?.location.directory : undefined
      if (disposed || (id === sessionID && nextDirectory === directory)) return Promise.resolve()
      forget()
      sessionID = id
      directory = nextDirectory
      publish(id && directory ? { kind: "loading" } : null)
      return refresh()
    },
    dispose: (): void => {
      disposed = true
      forget()
      lifetime.abort()
      offChanged()
      offConnected()
      offDeleted()
    },
  }
}

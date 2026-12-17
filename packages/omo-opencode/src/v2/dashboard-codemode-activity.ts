import { isRecord } from "../shared/record-type-guard"
import { log } from "../shared/logger"
import { EXECUTION_ENDED } from "./session-tracker"
import type { V2Event, V2PluginContext } from "./context-types"

export function createDashboardCodeModeActivity(context: V2PluginContext) {
  const pending = new Map<string, object>()
  const active = new Map<string, { parentID: string; name: string; ordinal: number }>()
  const listeners = new Set<(parentID: string) => void>()
  let disposed = false
  const notify = (parentID: string) => {
    for (const listener of listeners) listener(parentID)
  }
  return {
    observe(event: V2Event) {
      if (disposed || !isRecord(event.data) || typeof event.data.sessionID !== "string") return
      const id = event.data.sessionID
      if (EXECUTION_ENDED.has(event.type) || event.type === "session.deleted") {
        pending.delete(id)
        const previous = active.get(id)
        active.delete(id)
        if (previous) notify(previous.parentID)
        return
      }
      if (event.type !== "session.execution.started") return
      const token = {}
      pending.set(id, token)
      void context.session
        .get({ sessionID: id })
        .then((session) => {
          if (disposed || pending.get(id) !== token) return
          pending.delete(id)
          const marker = session.metadata?.codemodeAgent
          if (
            session.parentID === undefined ||
            !isRecord(marker) ||
            marker.childID !== id ||
            typeof marker.structured !== "boolean" ||
            marker.closed === true ||
            session.location.directory !== context.location.directory ||
            session.location.workspaceID !== context.location.workspaceID
          )
            return
          const occupied = new Set(
            [...active.values()].filter((entry) => entry.parentID === session.parentID).map((entry) => entry.ordinal),
          )
          let ordinal = active.get(id)?.ordinal ?? 1
          if (!active.has(id)) while (occupied.has(ordinal)) ordinal++
          active.set(id, {
            parentID: session.parentID,
            ordinal,
            name: `${session.agent?.toLowerCase() ?? "agent"} / worker ${ordinal}`,
          })
          notify(session.parentID)
        })
        .catch((error: unknown) => {
          if (pending.get(id) === token) pending.delete(id)
          if (!(error instanceof Error)) throw error
          if (!disposed) log("[v2] dashboard could not resolve active session", { sessionID: id })
        })
    },
    rows(parentID: string) {
      return [...active].flatMap(([sessionId, info]) =>
        info.parentID === parentID ? [{ name: info.name, status: "busy" as const, sessionId }] : [],
      )
    },
    onChange(listener: (parentID: string) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    dispose() {
      disposed = true
      pending.clear()
      active.clear()
      listeners.clear()
    },
  }
}

import type { PluginInput } from "@opencode-ai/plugin"
import type { BackgroundManager } from "../../features/background-agent"

import {
  clearContinuationMarker,
  isContinuationBlocked,
  readContinuationMarker,
  setContinuationMarkerSource,
} from "../../features/run-continuation-state"
import { resolveSessionEventID } from "../../shared/event-session-id"
import { log } from "../../shared/logger"

const HOOK_NAME = "stop-continuation-guard"

type StopContinuationBackgroundManager = Pick<BackgroundManager, "getAllDescendantTasks" | "cancelTask">

export interface StopContinuationGuard {
  event: (input: { event: { type: string; properties?: unknown } }) => Promise<void>
  "chat.message": (input: { sessionID?: string }) => Promise<void>
  stop: (sessionID: string) => void
  pause: (sessionID: string) => void
  resumePause: (sessionID: string) => void
  isStopped: (sessionID: string) => boolean
  clear: (sessionID: string) => void
}

export function createStopContinuationGuardHook(
  ctx: PluginInput,
  options?: {
    backgroundManager?: StopContinuationBackgroundManager
  },
): StopContinuationGuard {
  const readStopState = (sessionID: string) => readContinuationMarker(ctx.directory, sessionID)?.sources.stop?.state

  const stop = (sessionID: string): void => {
    setContinuationMarkerSource(ctx.directory, sessionID, "stop", "stopped", "continuation stopped")
    log(`[${HOOK_NAME}] Continuation stopped for session`, { sessionID })

    const backgroundManager = options?.backgroundManager
    if (!backgroundManager) {
      return
    }

    const cancellableTasks = backgroundManager
      .getAllDescendantTasks(sessionID)
      .filter((task) => task.status === "running" || task.status === "pending")

    if (cancellableTasks.length === 0) {
      return
    }

    void Promise.allSettled(
      cancellableTasks.map(async (task) => {
        await backgroundManager.cancelTask(task.id, {
          source: "stop-continuation",
          reason: "Continuation stopped via /stop-continuation",
          abortSession: task.status === "running",
          skipNotification: true,
        })
      }),
    ).then((results) => {
      const cancelledCount = results.filter((result) => result.status === "fulfilled").length
      const failedCount = results.length - cancelledCount
      log(`[${HOOK_NAME}] Cancelled background tasks for stopped session`, {
        sessionID,
        cancelledCount,
        failedCount,
      })
    })
  }

  const isStopped = (sessionID: string): boolean => isContinuationBlocked(ctx.directory, sessionID)

  const clear = (sessionID: string): void => {
    if (!isStopped(sessionID)) return
    setContinuationMarkerSource(ctx.directory, sessionID, "stop", "idle")
    log(`[${HOOK_NAME}] Continuation guard cleared for session`, { sessionID })
  }

  const event = async ({ event }: { event: { type: string; properties?: unknown } }): Promise<void> => {
    const props = event.properties as Record<string, unknown> | undefined

    if (event.type === "session.deleted") {
      const sessionID = resolveSessionEventID(props)
      if (sessionID) {
        clearContinuationMarker(ctx.directory, sessionID)
        log(`[${HOOK_NAME}] Session deleted: cleaned up`, { sessionID })
      }
    }
  }

  const chatMessage = async ({ sessionID }: { sessionID?: string }): Promise<void> => {
    // The chat adapter applies controls only after it verifies the original user input.
    void sessionID
  }

  return {
    event,
    "chat.message": chatMessage,
    stop,
    pause: (sessionID) => {
      if (isStopped(sessionID)) return
      setContinuationMarkerSource(ctx.directory, sessionID, "stop", "paused", "continuation paused")
    },
    resumePause: (sessionID) => {
      if (readStopState(sessionID) === "paused") clear(sessionID)
    },
    isStopped,
    clear,
  }
}

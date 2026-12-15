import { isProviderExhaustionFallbackEligible } from "@oh-my-opencode/model-core"
import type { ToolContextWithMetadata, OpencodeClient } from "./types"
import type { SessionMessage } from "./executor-types"
import { getDefaultSyncPollTimeoutMs, getTimingConfig } from "./timing"
import { getTerminalSessionError, isSessionComplete } from "./sync-session-turns"
import { log } from "../../shared/logger"
import { shouldRetryError } from "../../shared/model-error-classifier"
import { normalizeSDKResponse } from "../../shared"
import { MIN_SESSION_GONE_POLLS } from "../../features/background-agent/session-existence"
import { formatDeletedSyncSessionError, isSyncSessionDeleted } from "./sync-session-existence"
import { latestAssistantText } from "./sync-session-latest-text"

export { isSessionComplete } from "./sync-session-turns"

const ACTIVE_SESSION_STATUSES = new Set(["busy", "retry", "running"])
const CHILD_WAKE_GRACE_MS = 5_000
const MAX_NON_ACTIVE_STATUS_STALENESS_POLLS = 10
const INACTIVITY_TIMEOUT_PREFIX = "Poll inactivity timeout reached"
const NO_PROGRESS_TIMEOUT_PREFIX = "Poll no-progress timeout reached"

export function isSyncPollTimeout(pollResult: string | null): pollResult is string {
  return (
    pollResult !== null &&
    (pollResult.startsWith(INACTIVITY_TIMEOUT_PREFIX) || pollResult.startsWith(NO_PROGRESS_TIMEOUT_PREFIX))
  )
}

function wait(milliseconds: number): Promise<void> {
  const sharedBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
  const typedArray = new Int32Array(sharedBuffer)
  const result = Atomics.waitAsync(typedArray, 0, 0, milliseconds)
  return result.async ? result.value.then(() => undefined) : Promise.resolve()
}

async function abortSyncSession(client: OpencodeClient, sessionID: string, reason: string): Promise<void> {
  log("[task] Aborting sync session", { sessionID, reason })
  try {
    await client.session.abort({
      path: { id: sessionID },
    })
  } catch (error) {
    log("[task] Failed to abort sync session", { sessionID, reason, error: String(error) })
  }
}

function isActiveSessionStatus(status: { type: string } | undefined): boolean {
  return status !== undefined && ACTIVE_SESSION_STATUSES.has(status.type)
}

function hasMessagesAfterAnchor(
  messages: SessionMessage[],
  anchorMessageID: string | undefined,
  anchorMessageCount: number | undefined,
): boolean {
  if (anchorMessageID !== undefined) {
    const anchorIndex = messages.findIndex((message) => message.info?.id === anchorMessageID)
    return anchorIndex === -1 || anchorIndex < messages.length - 1
  }
  return anchorMessageCount === undefined || messages.length > anchorMessageCount
}

function getRetryStatusError(status: SessionStatusSnapshot | undefined): string | null {
  if (status?.type !== "retry") return null

  const retryMessage = status.message?.trim()
  if (!retryMessage) return null
  const errorInfo = { message: retryMessage }
  if (!shouldRetryError(errorInfo) && !isProviderExhaustionFallbackEligible(errorInfo)) return null

  return `Subagent entered retry status: ${retryMessage}`
}

async function fetchSessionMessages(client: OpencodeClient, sessionID: string): Promise<SessionMessage[]> {
  const messagesResult = await client.session.messages({ path: { id: sessionID }, query: { limit: 100 } })
  const rawData = (messagesResult as { data?: unknown })?.data ?? messagesResult
  return Array.isArray(rawData) ? (rawData as SessionMessage[]) : []
}

function getMessagesAfterAnchor(
  messages: SessionMessage[],
  anchorMessageID: string | undefined,
  anchorMessageCount: number | undefined,
): SessionMessage[] {
  // fetchSessionMessages reads only the newest page, so a full-history anchor count
  // cannot index into it once the session is longer than that page. Prefer the anchor ID.
  if (anchorMessageID !== undefined) {
    const anchorIndex = messages.findIndex((message) => message.info?.id === anchorMessageID)
    return anchorIndex === -1 ? messages : messages.slice(anchorIndex + 1)
  }
  return anchorMessageCount === undefined ? messages : messages.slice(anchorMessageCount)
}

function getSessionProgressSignature(observedMessages: SessionMessage[]): string | null {
  if (observedMessages.length === 0) {
    return null
  }

  let partCount = 0
  let partTextLength = 0
  let partStateLength = 0
  let lastPartSignature = ""

  for (const message of observedMessages) {
    for (const part of message.parts ?? []) {
      const text = part.text ?? ""
      const output = part.state?.output ?? ""
      const error = part.state?.error ?? ""

      partCount++
      partTextLength += text.length
      partStateLength += output.length + error.length
      lastPartSignature = [
        part.type ?? "",
        part.tool ?? "",
        part.state?.status ?? "",
        text.length,
        output.length,
        error.length,
      ].join(":")
    }
  }

  const lastMessage = observedMessages[observedMessages.length - 1]
  const lastInfo = lastMessage?.info
  return [
    observedMessages.length,
    lastInfo?.id ?? "",
    lastInfo?.role ?? "",
    lastInfo?.finish ?? "",
    partCount,
    partTextLength,
    partStateLength,
    lastPartSignature,
  ].join("|")
}

function hasRunningToolPart(observedMessages: SessionMessage[]): boolean {
  return observedMessages.some((message) =>
    (message.parts ?? []).some((part) => part.type === "tool" && part.state?.status === "running"),
  )
}
const DEFAULT_MAX_ASSISTANT_TURNS = 300

type SessionStatusSnapshot = {
  type: string
  attempt?: number
  message?: string
  next?: number
  updatedAt?: string | number
  revision?: string | number
  messageCount?: string | number
}

export async function pollSyncSession(
  ctx: ToolContextWithMetadata,
  client: OpencodeClient,
  input: {
    sessionID: string
    agentToUse: string
    toastManager: { removeTask: (id: string) => void } | null | undefined
    taskId: string | undefined
    anchorMessageCount?: number
    anchorMessageID?: string
    maxAssistantTurns?: number
    activeNoProgressTimeoutMs?: number
    hasActiveChildBackgroundTasks?: (sessionID: string) => boolean
    hasPendingParentWake?: (sessionID: string) => boolean
    childWakeGraceMs?: number
    /** Injectable clock (default Date.now). Tests drive a virtual clock so no poll result depends on wall time. */
    now?: () => number
    /** Injectable poll delay (default real timer wait). Tests advance the virtual clock here instead of sleeping. */
    sleep?: (ms: number) => Promise<void>
  },
  timeoutMs?: number,
): Promise<string | null> {
  const now = input.now ?? Date.now
  const sleep = input.sleep ?? wait
  const syncTiming = getTimingConfig()
  const maxPollTimeMs = Math.max(timeoutMs ?? getDefaultSyncPollTimeoutMs(), 50)
  const activeNoProgressTimeoutMs = Math.max(input.activeNoProgressTimeoutMs ?? 5 * 60 * 1000, 50)
  const maxTurns = input.maxAssistantTurns ?? DEFAULT_MAX_ASSISTANT_TURNS
  const pollStart = now()
  let inactiveStart = pollStart
  let activeNoProgressStart: number | undefined
  let lastProgressSignature: string | null = null
  let pollCount = 0
  let nonActivePollsSinceMessageFetch = 0
  let lastStatusRevision: string | undefined
  let hasFetchedNonActiveMessages = false
  let consecutiveDeletedChecks = 0
  let timeoutReason: "inactive" | "active_no_progress" | "missing_status_no_progress" | null = null
  let assistantTurnCount = 0
  let lastSeenAssistantId: string | undefined
  let lastObservedAssistantId: string | undefined
  let lastObservedMessageCount: number | undefined
  const childSettleMs = input.childWakeGraceMs ?? CHILD_WAKE_GRACE_MS
  let childWaitAssistantId: string | undefined
  let childSettleStartedAt = 0
  // A sync subagent can end its turn and then be re-woken by a parent-wake
  // notification once its background children finish. The task is only truly done
  // when no direct child work remains AND no wake is queued/in-flight for this
  // session. (Direct children only: a grandchild's completion wake is addressed to
  // its immediate parent, never to this session, so gating on grandchildren would
  // block on continuations this session can never receive.)
  // hasPendingParentWake bridges the notification dispatch window (debounce + queue +
  // promptAsync gate), which routinely exceeds a fixed grace; the settle window then
  // covers only the sub-second gap between a child reaching terminal status and the
  // wake being enqueued. Once a new turn appears the assistant id changes and we stop
  // waiting to evaluate it. The outer inactivity timeout remains the safety bound.
  const isAwaitingChildContinuation = (currentAssistantId: string | undefined): boolean => {
    const continuationOwed =
      (input.hasActiveChildBackgroundTasks?.(input.sessionID) ?? false) ||
      (input.hasPendingParentWake?.(input.sessionID) ?? false)
    if (continuationOwed) {
      childWaitAssistantId = currentAssistantId
      childSettleStartedAt = 0
      return true
    }
    if (childWaitAssistantId === undefined || currentAssistantId !== childWaitAssistantId) {
      return false
    }
    childSettleStartedAt ||= now()
    return now() - childSettleStartedAt < childSettleMs
  }

  log("[task] Starting poll loop", {
    sessionID: input.sessionID,
    agentToUse: input.agentToUse,
    maxTurns,
    maxPollTimeMs,
    activeNoProgressTimeoutMs,
  })

  while (true) {
    const inactiveElapsedMs = now() - inactiveStart
    if (activeNoProgressStart === undefined && inactiveElapsedMs >= maxPollTimeMs) {
      timeoutReason = "inactive"
      break
    }

    if (ctx.abort?.aborted) {
      let finalMessages: SessionMessage[] | null = null
      const abortFetchAttempts = 3
      for (let attempt = 1; attempt <= abortFetchAttempts; attempt++) {
        try {
          finalMessages = await fetchSessionMessages(client, input.sessionID)
          break
        } catch (error) {
          const errorMessage = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
          log("[task] Final messages fetch failed after abort, retrying", {
            sessionID: input.sessionID,
            attempt,
            maxAttempts: abortFetchAttempts,
            error: errorMessage,
          })
          if (attempt < abortFetchAttempts) {
            await sleep(syncTiming.POLL_INTERVAL_MS)
          }
        }
      }

      if (finalMessages) {
        const hasNewMessages = hasMessagesAfterAnchor(finalMessages, input.anchorMessageID, input.anchorMessageCount)
        if (hasNewMessages && isSessionComplete(finalMessages)) {
          log("[task] Abort detected after session already completed", { sessionID: input.sessionID })
          return null
        }
      }

      log("[task] Aborted by user", { sessionID: input.sessionID })
      await abortSyncSession(client, input.sessionID, "parent_abort")
      if (input.toastManager && input.taskId) input.toastManager.removeTask(input.taskId)
      return `Task aborted.\n\nSession ID: ${input.sessionID}`
    }

    await sleep(syncTiming.POLL_INTERVAL_MS)
    pollCount++

    let sessionStatus: SessionStatusSnapshot | undefined
    let statusFetched = false
    try {
      const statusResult = await client.session.status()
      const allStatuses = normalizeSDKResponse(statusResult, {} as Record<string, SessionStatusSnapshot>)
      sessionStatus = allStatuses[input.sessionID]
      statusFetched = true
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      log("[task] Poll status fetch failed, checking messages", { sessionID: input.sessionID, error: errorMessage })
    }
    // Idle sessions are also absent from the status map, so absence alone is not terminal;
    // a session that the server repeatedly reports as not found is gone and can never finish.
    if (statusFetched && sessionStatus === undefined) {
      consecutiveDeletedChecks = (await isSyncSessionDeleted(client, input.sessionID))
        ? consecutiveDeletedChecks + 1
        : 0
      if (consecutiveDeletedChecks >= MIN_SESSION_GONE_POLLS) {
        log("[task] Poll stopped - session no longer exists", { sessionID: input.sessionID, pollCount })
        if (input.toastManager && input.taskId) input.toastManager.removeTask(input.taskId)
        return formatDeletedSyncSessionError(input.sessionID)
      }
    } else {
      consecutiveDeletedChecks = 0
    }

    const isActiveStatus = isActiveSessionStatus(sessionStatus)

    let messages: SessionMessage[]
    if (isActiveStatus) {
      try {
        messages = await fetchSessionMessages(client, input.sessionID)
      } catch (error) {
        const errorMessage = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        log("[task] Poll messages fetch failed, retrying", { sessionID: input.sessionID, error: errorMessage })
        continue
      }

      const observedMessages = getMessagesAfterAnchor(messages, input.anchorMessageID, input.anchorMessageCount)
      const progressSignature = getSessionProgressSignature(observedMessages)
      const hasProgress =
        (progressSignature !== null && progressSignature !== lastProgressSignature) ||
        hasRunningToolPart(observedMessages)
      if (progressSignature !== null) lastProgressSignature = progressSignature
      if (hasProgress) {
        inactiveStart = now()
        activeNoProgressStart = inactiveStart
      }

      if (pollCount % 10 === 0) {
        log("[task] Poll status", {
          sessionID: input.sessionID,
          pollCount,
          elapsed: Math.floor((now() - pollStart) / 1000) + "s",
          inactiveElapsed: Math.floor((now() - inactiveStart) / 1000) + "s",
          activeNoProgressElapsed:
            activeNoProgressStart === undefined
              ? undefined
              : Math.floor((now() - activeNoProgressStart) / 1000) + "s",
          sessionStatus: sessionStatus?.type ?? "not_in_status",
          statusAttempt: sessionStatus?.attempt,
          statusNext: sessionStatus?.next,
          statusMessage: sessionStatus?.message,
          hasProgress,
        })
      }

      const retryStatusError = getRetryStatusError(sessionStatus)
      if (retryStatusError) {
        log("[task] Poll detected retry status error", {
          sessionID: input.sessionID,
          retryAttempt: sessionStatus?.attempt,
          retryNext: sessionStatus?.next,
          retryMessage: sessionStatus?.message,
        })
        await abortSyncSession(client, input.sessionID, "retry_status_error")
        if (input.toastManager && input.taskId) input.toastManager.removeTask(input.taskId)
        return retryStatusError
      }

      activeNoProgressStart ??= now()
      if (now() - activeNoProgressStart >= activeNoProgressTimeoutMs) {
        timeoutReason = "active_no_progress"
        break
      }
    } else {
      nonActivePollsSinceMessageFetch++
      const statusRevision =
        sessionStatus && (sessionStatus.updatedAt ?? sessionStatus.revision ?? sessionStatus.messageCount)
      const statusChanged = statusRevision !== undefined && String(statusRevision) !== lastStatusRevision
      if (statusChanged) inactiveStart = now()
      if (
        hasFetchedNonActiveMessages &&
        !statusChanged &&
        nonActivePollsSinceMessageFetch < MAX_NON_ACTIVE_STATUS_STALENESS_POLLS
      ) {
        continue
      }
      lastStatusRevision = statusRevision === undefined ? lastStatusRevision : String(statusRevision)
      nonActivePollsSinceMessageFetch = 0
      hasFetchedNonActiveMessages = true

      try {
        messages = await fetchSessionMessages(client, input.sessionID)
      } catch (error) {
        const errorMessage = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
        log("[task] Poll messages fetch failed, retrying", { sessionID: input.sessionID, error: errorMessage })
        continue
      }

      const progressSignature = getSessionProgressSignature(
        getMessagesAfterAnchor(messages, input.anchorMessageID, input.anchorMessageCount),
      )
      const hasProgress = progressSignature !== null && progressSignature !== lastProgressSignature
      if (progressSignature !== null) lastProgressSignature = progressSignature
      if (hasProgress) inactiveStart = now()

      if (pollCount % 10 === 0) {
        log("[task] Poll status", {
          sessionID: input.sessionID,
          pollCount,
          elapsed: Math.floor((now() - pollStart) / 1000) + "s",
          inactiveElapsed: Math.floor((now() - inactiveStart) / 1000) + "s",
          sessionStatus: sessionStatus?.type ?? "not_in_status",
          hasProgress,
        })
      }

      if (sessionStatus === undefined && now() - inactiveStart >= activeNoProgressTimeoutMs) {
        timeoutReason = "missing_status_no_progress"
        break
      }
    }

    if (!hasMessagesAfterAnchor(messages, input.anchorMessageID, input.anchorMessageCount)) continue

    const currentAssistantId = [...messages].reverse().find((m) => m.info?.role === "assistant")?.info?.id
    const messageStateChanged =
      lastObservedMessageCount !== undefined &&
      (messages.length !== lastObservedMessageCount || currentAssistantId !== lastObservedAssistantId)
    lastObservedMessageCount = messages.length
    lastObservedAssistantId = currentAssistantId
    if (messageStateChanged) inactiveStart = now()

    const sessionError = getTerminalSessionError(messages)
    if (sessionError) {
      log("[task] Poll detected terminal session error", { sessionID: input.sessionID, sessionError })
      return sessionError
    }

    const lastAssistant = [...messages].reverse().find((m) => m.info?.role === "assistant")

    if (!isActiveStatus && isSessionComplete(messages)) {
      if (isAwaitingChildContinuation(currentAssistantId)) {
        continue
      }
      log("[task] Poll complete - terminal finish detected", { sessionID: input.sessionID, pollCount })
      break
    }

    if (lastAssistant?.info?.id && lastAssistant.info.id !== lastSeenAssistantId) {
      lastSeenAssistantId = lastAssistant.info.id
      assistantTurnCount++
      if (assistantTurnCount >= maxTurns) {
        log("[task] Max assistant turns reached, aborting to prevent infinite loop", {
          sessionID: input.sessionID,
          assistantTurnCount,
          maxTurns,
        })
        await abortSyncSession(client, input.sessionID, "max_turns_exceeded")
        if (input.toastManager && input.taskId) input.toastManager.removeTask(input.taskId)
        const abortLine = `Task aborted: subagent exceeded ${maxTurns} assistant turns without completing. This usually indicates an infinite tool-call loop. Session ID: ${input.sessionID}`
        const latestText = latestAssistantText(messages)
        return latestText ? `${abortLine}\n\nLatest assistant text before the abort:\n${latestText}` : abortLine
      }
    }

    if (isActiveStatus) continue

    const hasAssistantText = (lastAssistant?.parts ?? []).some((part) => {
      if (part.type !== "text" && part.type !== "reasoning") return false
      return (part.text ?? "").trim().length > 0
    })
    if (!lastAssistant?.info?.finish && hasAssistantText) {
      if (isAwaitingChildContinuation(lastAssistant?.info?.id)) continue
      log("[task] Poll complete - assistant text detected (fallback)", {
        sessionID: input.sessionID,
        pollCount,
      })
      break
    }
  }

  if (timeoutReason !== null) {
    // A parent-side poll budget says nothing about the child's health: leave it running
    // so the caller can hand it to the background manager instead of killing its work.
    log("[task] Poll timeout reached; leaving child session running", {
      sessionID: input.sessionID,
      pollCount,
      timeoutReason,
    })
  }

  if (timeoutReason === "active_no_progress") {
    return `${NO_PROGRESS_TIMEOUT_PREFIX} after ${activeNoProgressTimeoutMs}ms without message or part progress for active session ${input.sessionID}`
  }

  if (timeoutReason === "missing_status_no_progress") {
    return `${NO_PROGRESS_TIMEOUT_PREFIX} after ${activeNoProgressTimeoutMs}ms without message or part progress while OpenCode status was unavailable for session ${input.sessionID}`
  }

  return timeoutReason === "inactive"
    ? `${INACTIVITY_TIMEOUT_PREFIX} after ${maxPollTimeMs}ms without active OpenCode status for session ${input.sessionID}`
    : null
}

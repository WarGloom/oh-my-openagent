import {
  createInternalAgentTextPart,
  isAmbiguousPostDispatchPromptFailure,
  log,
  withInternalNoReplyMarker,
} from "../../shared"
import {
  dispatchInternalPrompt,
  isInternalPromptDispatchAccepted,
  isInternalPromptFenced,
} from "../../shared/prompt-async-gate"
import { getLiveParentPromptSelection } from "../../shared/session-model-state"
import { formatMonitorBatch } from "./envelope"
import { hasAcceptedMessageAfterDispatchedMonitorOutput } from "./output-injector-session-inspect"
import type { MonitorDelivery, MonitorOutputInjectorDeps } from "./output-injector-types"

const SAME_SOURCE_RETRY_MS = 2_000

function isClosedOrMissingSessionError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    if ("_tag" in error && (error._tag === "Session.ClosedError" || error._tag === "Session.NotFoundError")) {
      return true
    }
    if ("name" in error && (error.name === "Session.ClosedError" || error.name === "NotFoundError")) {
      return true
    }
    if ("data" in error && typeof error.data === "object" && error.data !== null && "message" in error.data) {
      return isClosedOrMissingSessionError(error.data.message)
    }
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : ""
  return (
    message.includes("Session is closed and read-only") ||
    message.includes("Session.ClosedError") ||
    message.includes("Session.NotFoundError") ||
    message.includes("Session not found")
  )
}

export async function dispatchMonitorDelivery(
  deps: MonitorOutputInjectorDeps,
  delivery: MonitorDelivery,
  shouldDispatch: () => boolean,
): Promise<number | "drop" | undefined> {
  const { sessionID, notices, forceActiveDispatch } = delivery
  const source = notices.map(({ batch }) => `monitor-output:${batch.monitorId}:batch-${batch.batchSeq}`).join("+")
  const shouldReply = notices.some((notice) => notice.shouldReply)
  const text = notices.map(({ record, batch }) => formatMonitorBatch(record, batch, record.counters)).join("\n\n")
  const part = createInternalAgentTextPart(text)
  const logDelivery = (message: string, fields?: Record<string, unknown>): void => {
    for (const { batch } of notices) {
      log(message, { sessionID, monitorId: batch.monitorId, batchSeq: batch.batchSeq, ...fields })
    }
  }

  try {
    const result = await (deps.dispatchInternalPrompt ?? dispatchInternalPrompt)({
      mode: "async",
      client: deps.client,
      sessionID,
      source,
      settleMs: 0,
      queueBehavior: "defer",
      postDispatchHoldMs: deps.postDispatchHoldMs,
      checkStatus: !forceActiveDispatch,
      checkToolState: !(forceActiveDispatch && deps.nativeSteerDelivery === true),
      shouldDispatch,
      input: {
        path: { id: sessionID },
        body: {
          noReply: !shouldReply,
          ...getLiveParentPromptSelection(sessionID),
          parts: [shouldReply ? part : withInternalNoReplyMarker(part)],
        },
        query: { directory: deps.directory },
      },
    })
    if (result.status === "failed") {
      if (isAmbiguousPostDispatchPromptFailure(result) &&
          await hasAcceptedMessageAfterDispatchedMonitorOutput(deps.client, deps.directory, delivery, deps.acceptedMessageSkewMs)) {
        logDelivery("[monitor] Treated failed monitor output prompt as accepted after observing session history:")
        return
      }
      throw result.error
    }
    if (
      result.status === "dispatched" &&
      typeof result.response === "object" &&
      result.response !== null &&
      "error" in result.response &&
      isClosedOrMissingSessionError(result.response.error)
    ) {
      logDelivery("[monitor] Dropped deferred monitor output because session is closed or missing:", {
        error: result.response.error,
      })
      return "drop"
    }
    if (result.status === "cancelled" && isInternalPromptFenced(sessionID)) {
      logDelivery("[monitor] Dropped deferred monitor output because session is fenced:")
      return "drop"
    }
    if (result.status === "reserved" && result.reservedBy === source) return SAME_SOURCE_RETRY_MS
    if (!isInternalPromptDispatchAccepted(result)) {
      logDelivery("[monitor] Deferred output injection skipped by promptAsync gate:", { status: result.status })
      return deps.pendingRetryMs
    }
    logDelivery("[monitor] Sent deferred monitor output:", { shouldReply, forceActiveDispatch })
  } catch (error) {
    if (isInternalPromptFenced(sessionID) || isClosedOrMissingSessionError(error)) {
      logDelivery("[monitor] Dropped deferred monitor output because session is closed or fenced:", { error })
      return "drop"
    }
    logDelivery("[monitor] Failed to send deferred monitor output:", { error })
    return deps.pendingRetryMs
  }
}

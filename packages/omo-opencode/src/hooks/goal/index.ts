import type { PluginInput } from "@opencode-ai/plugin"
import { OMO_INTERNAL_INITIATOR_MARKER } from "../../shared/internal-initiator-marker"
import { getLiveParentPromptSelection } from "../../shared/session-model-state"
import { normalizeSDKResponse } from "../../shared"
import { log } from "../../shared/logger"
import {
  extractSessionErrorInfo,
  getAbortWindowElapsedMs,
  getTranscriptContinuationSkipReason,
  isAbortSessionErrorName,
  type TranscriptContinuationSkipReason,
} from "../shared/idle-continuation-guards"
import { dispatchInternalPrompt, isInternalPromptDispatchAccepted } from "../shared/prompt-async-gate"
import type { MessageWithInfo } from "../todo-continuation-enforcer/types"
import { createGoalController, type GoalController } from "./controller"
import { buildContinuationPrompt } from "./prompt"
import type { Goal } from "./types"

export type GoalHookOptions = {
  readonly projectDir: string
  readonly autoStart?: boolean
  readonly ultrawork?: boolean
  readonly getSessionExists?: (sessionID: string) => Promise<boolean>
  readonly isContinuationStopped?: (sessionID: string) => boolean
  readonly hasMonitorWork?: (sessionID: string) => boolean
  readonly hasBackgroundWork?: (sessionID: string) => boolean
}

export type GoalHook = {
  readonly setGoal: (sessionID: string, objective: string) => Goal
  readonly getGoal: (sessionID: string) => Goal | null
  readonly pauseGoal: (sessionID: string) => Goal | null
  readonly resumeGoal: (sessionID: string) => Goal | null
  readonly clearGoal: (sessionID: string) => boolean
  readonly markComplete: (sessionID: string) => Goal | null
  readonly event: (input: { event: { type: string; properties?: unknown } }) => Promise<void>
}

const HOOK_NAME = "goal"

type IdleContinuationSkip =
  | { readonly reason: "abort-window"; readonly abortElapsedMs: number }
  | { readonly reason: "messages-fetch-failed"; readonly error: string }
  | { readonly reason: TranscriptContinuationSkipReason }

function getSessionIDFromEvent(properties: unknown): string | undefined {
  if (typeof properties === "object" && properties !== null) {
    const maybe = (properties as { sessionID?: string }).sessionID
    if (typeof maybe === "string") return maybe
    const maybeId = (properties as { id?: string }).id
    if (typeof maybeId === "string") return maybeId
  }
  return undefined
}

export function createGoalHook(ctx: PluginInput, options: GoalHookOptions): GoalHook {
  const controller: GoalController = createGoalController({ projectDir: options.projectDir })
  const inFlightContinuations = new Set<string>()
  const abortDetectedAt = new Map<string, number>()

  // Same skip predicates as todo-continuation-enforcer: an idle that follows a
  // user abort, an unanswered question, or a still-open assistant turn must not
  // receive an internal prompt. The goal stays active, so the user's next turn
  // resumes continuation.
  async function resolveIdleContinuationSkip(sessionID: string): Promise<IdleContinuationSkip | undefined> {
    const abortElapsedMs = getAbortWindowElapsedMs(abortDetectedAt.get(sessionID), Date.now())
    abortDetectedAt.delete(sessionID)
    if (abortElapsedMs !== undefined) {
      return { reason: "abort-window", abortElapsedMs }
    }

    let messages: MessageWithInfo[]
    try {
      const response = await ctx.client.session.messages({
        path: { id: sessionID },
        query: { directory: ctx.directory },
      })
      messages = normalizeSDKResponse(response, [] as MessageWithInfo[])
    } catch (error) {
      return { reason: "messages-fetch-failed", error: error instanceof Error ? error.message : String(error) }
    }

    const transcriptReason = getTranscriptContinuationSkipReason(messages)
    return transcriptReason === undefined ? undefined : { reason: transcriptReason }
  }

  // A running monitor, background task, or team member will wake this session
  // when it reports; an idle continuation meanwhile only produces "still waiting" turns.
  function hasPendingWork(sessionID: string): boolean {
    return options.hasMonitorWork?.(sessionID) === true || options.hasBackgroundWork?.(sessionID) === true
  }

  async function handleSessionIdle(sessionID: string): Promise<void> {
    const goal = controller.getGoal(sessionID)
    if (goal === null || goal.status !== "active") {
      return
    }
    if (options.isContinuationStopped?.(sessionID) || hasPendingWork(sessionID)) {
      return
    }
    if (inFlightContinuations.has(sessionID)) {
      return
    }
    inFlightContinuations.add(sessionID)
    try {
      const skip = await resolveIdleContinuationSkip(sessionID)
      if (skip !== undefined) {
        log(`[${HOOK_NAME}] Skipped idle continuation`, { sessionID, ...skip })
        return
      }
      const promptText = buildContinuationPrompt(goal)
      const promptInput = {
        path: { id: sessionID },
        body: { parts: [{ type: "text" as const, text: `${promptText}\n${OMO_INTERNAL_INITIATOR_MARKER}` }] },
      }
      const promptResult = await dispatchInternalPrompt({
        mode: "async",
        client: ctx.client,
        sessionID,
        source: `${HOOK_NAME}:idle-continuation`,
        settleMs: 150,
        queueBehavior: "defer",
        shouldDispatch: () => {
          if (options.isContinuationStopped?.(sessionID) || hasPendingWork(sessionID)) return false
          Object.assign(promptInput.body, getLiveParentPromptSelection(sessionID))
          return true
        },
        input: promptInput,
      })
      if (promptResult.status === "failed" && !isInternalPromptDispatchAccepted(promptResult)) {
        // Log only; the dispatch may still have been accepted by another route.
        // eslint-disable-next-line no-console
        console.warn(`[${HOOK_NAME}] Idle continuation dispatch failed`, promptResult.error)
      }
    } finally {
      inFlightContinuations.delete(sessionID)
    }
  }

  function handleSessionError(sessionID: string, error: unknown): void {
    const errorName = extractSessionErrorInfo(error)?.name
    if (!isAbortSessionErrorName(errorName)) {
      return
    }
    abortDetectedAt.set(sessionID, Date.now())
    log(`[${HOOK_NAME}] Abort detected via session.error`, { sessionID, errorName })
  }

  async function handleSessionDeleted(sessionID: string): Promise<void> {
    abortDetectedAt.delete(sessionID)
    controller.clearGoal(sessionID)
  }

  return {
    setGoal: controller.setGoal,
    getGoal: controller.getGoal,
    pauseGoal: controller.pauseGoal,
    resumeGoal: controller.resumeGoal,
    clearGoal: controller.clearGoal,
    markComplete: controller.markComplete,

    event: async (input) => {
      const { event } = input
      const sessionID = getSessionIDFromEvent(event.properties)
      if (sessionID === undefined) {
        return
      }
      switch (event.type) {
        case "session.idle":
          await handleSessionIdle(sessionID)
          break
        case "session.error":
          handleSessionError(sessionID, (event.properties as { error?: unknown }).error)
          break
        case "session.deleted":
          await handleSessionDeleted(sessionID)
          break
        default:
          break
      }
    },
  }
}

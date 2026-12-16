import {
  clearBoulderState, getBoulderWorks, getPlanProgress, getWorkForSession, normalizeSessionId, readBoulderState,
  resolveBoulderPlanPath,
} from "../features/boulder-state"
import { hasUnansweredQuestion } from "../hooks/todo-continuation-enforcer/pending-question-detection"
import { getActionableTodos } from "../hooks/todo-continuation-enforcer/todo"
import type { MessageWithInfo, Todo } from "../hooks/todo-continuation-enforcer/types"
import { normalizeSDKResponse } from "../shared/normalize-sdk-response"
import type { PluginContext } from "./types"
import { log } from "../shared"

type StopContinuationHooks = {
  readonly keywordDetector?: {
    readonly clearSession?: (sessionID: string) => void
  } | null
  readonly stopContinuationGuard?: {
    readonly stop?: (sessionID: string) => void
  } | null
  readonly todoContinuationEnforcer?: {
    readonly cancelCountdown: (sessionID: string) => void
  } | null
  readonly goal?: {
    readonly clearGoal: (sessionID: string) => boolean
  } | null
}

export function stopContinuation(args: {
  readonly directory: string
  readonly hooks: StopContinuationHooks
  readonly sessionID: string
}): void {
  const { directory, hooks, sessionID } = args
  hooks.keywordDetector?.clearSession?.(sessionID)
  hooks.stopContinuationGuard?.stop?.(sessionID)
  hooks.todoContinuationEnforcer?.cancelCountdown(sessionID)
  hooks.goal?.clearGoal(sessionID)
  const state = readBoulderState(directory)
  if (
    state &&
    getBoulderWorks(state).length === 1 &&
    state.session_ids.length === 1 &&
    state.session_ids[0] === normalizeSessionId(sessionID)
  ) {
    clearBoulderState(directory)
  }
  log("[stop-continuation] All continuation mechanisms stopped", { sessionID })
}

export async function canDeliverContinuationResume(args: {
  readonly client: PluginContext["client"]
  readonly directory: string
  readonly sessionID: string
  readonly hasActiveGoal: boolean
}): Promise<boolean> {
  const { client, directory, sessionID, hasActiveGoal } = args
  const path = { id: sessionID }
  try {
    const [todoResult, messageResult] = await Promise.all([
      client.session.todo({ path }),
      client.session.messages({ path, query: { directory } }),
    ])
    const messages = normalizeSDKResponse<MessageWithInfo[] | null>(messageResult, null)
    const todos = normalizeSDKResponse<Todo[] | null>(todoResult, null)
    if (!Array.isArray(messages) || !Array.isArray(todos) || hasUnansweredQuestion(messages)) return false
    if (getActionableTodos(todos).length > 0) return true
    if (todos.some((todo) => !["completed", "cancelled", "deleted"].includes(todo.status))) return false
    if (hasActiveGoal) return true
    const work = getWorkForSession(directory, sessionID)
    if (!work || work.status !== "active") return false
    const progress = getPlanProgress(resolveBoulderPlanPath(directory, work))
    return progress.total > progress.completed
  } catch (error) {
    log("[stop-continuation] Could not check work for resume delivery", {
      sessionID,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

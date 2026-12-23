import { join } from "node:path"
import {
  readFileAfterBackgroundWrites,
  removeFileInBackground,
  writeFileInBackground,
} from "../../shared/background-file-writes"
import { AGENT_USAGE_REMINDER_STORAGE } from "./constants"
import type { AgentUsageState } from "./types"

/** A tool call can finish after its session is deleted; its state must not recreate the file. */
const deletedSessions = new Set<string>()

function getStoragePath(sessionID: string): string {
  return join(AGENT_USAGE_REMINDER_STORAGE, `${sessionID}.json`)
}

export function loadAgentUsageState(sessionID: string): AgentUsageState | null {
  try {
    const content = readFileAfterBackgroundWrites(getStoragePath(sessionID))
    return content === null ? null : (JSON.parse(content) as AgentUsageState)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return null
  }
}

export function saveAgentUsageState(state: AgentUsageState): void {
  if (deletedSessions.has(state.sessionID)) return
  writeFileInBackground(getStoragePath(state.sessionID), JSON.stringify(state, null, 2))
}

export function clearAgentUsageState(sessionID: string): void {
  deletedSessions.add(sessionID)
  removeFileInBackground(getStoragePath(sessionID))
}

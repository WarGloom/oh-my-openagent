import { findNearestMessageWithFields, findNearestMessageWithFieldsFromSDK } from "../features/hook-message-injector"
import { getMessageDir } from "./opencode-message-dir"
import { hasNativeSdkStorage, isSqliteBackend } from "./opencode-storage-detection"
import { log } from "./logger"
import { getAgentConfigKey } from "./agent-display-names"
import type { PluginInput } from "@opencode-ai/plugin"

/** Only the 2.x client offers this; its `messages` call translates the whole conversation on every read. */
type NativeAgentReader = { readonly nativeAgent?: (sessionID: string) => Promise<string | undefined> }

async function readCallerAgent(client: PluginInput["client"], sessionID: string): Promise<string | undefined> {
  const native: PluginInput["client"]["session"] & NativeAgentReader = client.session
  if (hasNativeSdkStorage(client) && native.nativeAgent) return native.nativeAgent(sessionID)
  return (await findNearestMessageWithFieldsFromSDK(client, sessionID))?.agent
}

export async function isCallerOrchestrator(sessionID?: string, client?: PluginInput["client"]): Promise<boolean> {
  if (!sessionID) return false

  if (client && (hasNativeSdkStorage(client) || isSqliteBackend())) {
    try {
      return getAgentConfigKey((await readCallerAgent(client, sessionID)) ?? "") === "atlas"
    } catch (error) {
      log("[session-utils] SDK orchestrator check failed", { sessionID, error: String(error) })
      return false
    }
  }

  const messageDir = getMessageDir(sessionID)
  if (!messageDir) return false
  const nearest = findNearestMessageWithFields(messageDir)
  return getAgentConfigKey(nearest?.agent ?? "") === "atlas"
}

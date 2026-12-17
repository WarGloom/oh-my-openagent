import { log } from "../../shared/logger"
import { applySessionPromptParams } from "../../shared/session-prompt-params-helpers"
import { getTaskToastManager } from "../../features/task-toast-manager"
import type { ChatMessageHandlerOutput, ChatMessageInput } from "../../plugin/chat-message"
import type { ResolvedFallbackModel } from "./hook"

export async function applyFallbackToChatMessage(params: {
  input: ChatMessageInput
  output: ChatMessageHandlerOutput
  fallback: ResolvedFallbackModel
  toast?: (input: {
    title: string
    message: string
    variant?: "info" | "success" | "warning" | "error"
    duration?: number
  }) => void | Promise<void>
  onApplied?: (input: {
    sessionID: string
    providerID: string
    modelID: string
    variant?: string
  }) => void | Promise<void>
  lastToastKey: Map<string, string>
}): Promise<void> {
  const { input, output, toast, onApplied, lastToastKey } = params
  const { sessionID } = input
  if (!sessionID) return
  const loweredReasoning = applySessionPromptParams(sessionID, params.fallback)

  output.message["model"] = {
    providerID: params.fallback.providerID,
    modelID: params.fallback.modelID,
  }
  const variant = params.fallback.reasoning === undefined ? params.fallback.variant : loweredReasoning.variant
  if (variant !== undefined) {
    output.message["variant"] = variant
  } else {
    delete output.message["variant"]
  }

  if (toast) {
    const key = `${sessionID}:${params.fallback.providerID}/${params.fallback.modelID}:${variant ?? ""}`
    if (lastToastKey.get(sessionID) !== key) {
      lastToastKey.set(sessionID, key)
      const variantLabel = variant ? ` (${variant})` : ""
      await Promise.resolve(
        toast({
          title: "Model fallback",
          message: `Using ${params.fallback.providerID}/${params.fallback.modelID}${variantLabel}`,
          variant: "warning",
          duration: 5000,
        }),
      )
    }
  }

  if (onApplied) {
    await Promise.resolve(
      onApplied({
        sessionID,
        providerID: params.fallback.providerID,
        modelID: params.fallback.modelID,
        variant,
      }),
    )
  }

  const toastManager = getTaskToastManager()
  if (toastManager) {
    const variantLabel = variant ? ` (${variant})` : ""
    toastManager.updateTaskModelBySession(sessionID, {
      model: `${params.fallback.providerID}/${params.fallback.modelID}${variantLabel}`,
      type: "runtime-fallback",
    })
  }

  log("[model-fallback] Applied fallback model: " + JSON.stringify(params.fallback))
}

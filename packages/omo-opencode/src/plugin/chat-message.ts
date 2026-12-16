import type { OhMyOpenCodeConfig } from "../config"

import { updateSessionAgent } from "../features/claude-code-session-state"
import { isRuntimeFallbackRetryTextParts, isSyntheticOrInternalOnlyTextParts, log } from "../shared"
import { applyUltraworkModelOverrideOnMessage } from "./ultrawork-model-override"
import { clearSessionPromptParams, getSessionPromptParams } from "../shared/session-prompt-params-state"
import type { PluginContext } from "./types"
import { handleGoalMessage } from "./chat-message/loop-commands"
import { extractPromptText as extractGoalPromptText } from "./chat-message/prompt-text"
import { notifyWhenModelCacheIsMissing } from "./chat-message/model-cache-warning"
import { recordSessionModel, getStoredMainSessionModel } from "./chat-message/session-model"
import { runUlwExecuteHookIfApplicable } from "./chat-message/ulw-execute-message"
import { consumeNativeGoalCommandMarker } from "./command-execute-before"
import { parseContinuationControl } from "../features/run-continuation-state"
import { stopContinuation } from "./stop-continuation"
import type {
  ChatMessageHandlerOutput,
  ChatMessageHooks,
  ChatMessageInput,
  FirstMessageVariantGate,
} from "./chat-message/types"

export type { ChatMessageHandlerOutput, ChatMessageInput } from "./chat-message/types"

type PluginContextWithTui = {
  readonly client: {
    readonly tui: {
      readonly showToast: (input: {
        readonly body: {
          readonly title: string
          readonly message: string
          readonly variant: "warning"
          readonly duration: number
        }
      }) => Promise<unknown>
    }
  }
}

function isRuntimeFallbackEnabled(hooks: ChatMessageHooks, pluginConfig: OhMyOpenCodeConfig): boolean {
  return (
    hooks.runtimeFallback !== null &&
    hooks.runtimeFallback !== undefined &&
    (typeof pluginConfig.runtime_fallback === "boolean"
      ? pluginConfig.runtime_fallback
      : (pluginConfig.runtime_fallback?.enabled ?? false))
  )
}

async function runChatMessageHooks(args: {
  readonly input: ChatMessageInput
  readonly output: ChatMessageHandlerOutput
  readonly hooks: ChatMessageHooks
  readonly runtimeFallbackEnabled: boolean
}): Promise<void> {
  const { input, output, hooks, runtimeFallbackEnabled } = args
  if (!runtimeFallbackEnabled) {
    await hooks.modelFallback?.["chat.message"]?.(input, output)
  }
  recordSessionModel(input, output)
  await hooks.stopContinuationGuard?.["chat.message"]?.(input)
  await hooks.backgroundNotificationHook?.["chat.message"]?.(input, output)
  await hooks.runtimeFallback?.["chat.message"]?.(input, output)
  await hooks.keywordDetector?.["chat.message"]?.(input, output)
  await hooks.thinkMode?.["chat.message"]?.(input, output)
  await hooks.claudeCodeHooks?.["chat.message"]?.(input, output)
  await hooks.autoSlashCommand?.["chat.message"]?.(input, output)
  await hooks.noSisyphusGpt?.["chat.message"]?.(input, output)
  await hooks.noHephaestusNonGpt?.["chat.message"]?.(input, output)
  await hooks.hephaestusAgentsMdInjector?.["chat.message"]?.(input, output)
}

export function createChatMessageHandler(args: {
  ctx: PluginContext
  pluginConfig: OhMyOpenCodeConfig
  firstMessageVariantGate: FirstMessageVariantGate
  hooks: ChatMessageHooks
}): (input: ChatMessageInput, output: ChatMessageHandlerOutput) => Promise<void> {
  const { ctx, pluginConfig, firstMessageVariantGate, hooks } = args
  const pluginContext = ctx as PluginContextWithTui
  const runtimeFallbackEnabled = isRuntimeFallbackEnabled(hooks, pluginConfig)

  return async (input: ChatMessageInput, output: ChatMessageHandlerOutput): Promise<void> => {
    const nativeGoalCommand = consumeNativeGoalCommandMarker(output.parts)
    if (isSyntheticOrInternalOnlyTextParts(output.parts)) {
      if (isRuntimeFallbackRetryTextParts(output.parts)) {
        await hooks.runtimeFallback?.["chat.message"]?.(input, output)
      }
      log("[chat-message] Skipping synthetic/internal-only message", {
        sessionID: input.sessionID,
      })
      return
    }

    if (getSessionPromptParams(input.sessionID)?.reasoningResolved === true) {
      clearSessionPromptParams(input.sessionID)
    }

    if (input.agent) {
      updateSessionAgent(input.sessionID, input.agent)
    }

    const originalPromptText = extractGoalPromptText(output.parts)
    const { sessionID } = input
    const control =
      !nativeGoalCommand &&
      input.continuationControlAllowed !== false &&
      (output.message.role === undefined || output.message.role === "user") &&
      output.parts.every((part) => part.type === "text")
        ? parseContinuationControl(originalPromptText)
        : undefined
    const guard = hooks.stopContinuationGuard
    switch (control) {
      case "stop":
        stopContinuation({ directory: ctx.directory, hooks, sessionID })
        break
      case "pause":
      case "interrupt":
        guard?.pause(sessionID)
        hooks.todoContinuationEnforcer?.cancelCountdown(sessionID)
        break
      case "resume":
        guard?.clear(sessionID)
        hooks.todoContinuationEnforcer?.resumeInterrupted(sessionID)
        break
      case "continue":
        guard?.resumePause(sessionID)
        if (!guard?.isStopped(sessionID)) hooks.todoContinuationEnforcer?.resumeInterrupted(sessionID)
        break
      case "start":
      case undefined:
        break
    }

    const isFirstMessage = firstMessageVariantGate.shouldOverride(input.sessionID)
    if (isFirstMessage) {
      firstMessageVariantGate.markApplied(input.sessionID)
    }

    const storedMainSessionModel = getStoredMainSessionModel(input, isFirstMessage)
    if (storedMainSessionModel) {
      output.message.model = storedMainSessionModel.model
      if (storedMainSessionModel.variant && output.message["variant"] === undefined) {
        output.message["variant"] = storedMainSessionModel.variant
      }
    }

    await runChatMessageHooks({
      input,
      output,
      hooks,
      runtimeFallbackEnabled,
    })
    await runUlwExecuteHookIfApplicable(hooks, input, output)
    if (control === "start" && hooks.ulwExecute) {
      guard?.clear(sessionID)
      hooks.todoContinuationEnforcer?.resumeInterrupted(sessionID)
    }
    notifyWhenModelCacheIsMissing(pluginContext.client.tui)
    try {
      handleGoalMessage({
        hooks,
        input,
        output,
        isFirstMessage: isFirstMessage && control === undefined,
        pluginConfig,
        nativeGoalCommand,
        originalPromptText,
      })
    } catch (error) {
      log("[chat-message] Goal handling failed; continuing message", {
        sessionID: input.sessionID,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      })
    }
    await applyUltraworkModelOverrideOnMessage(
      pluginConfig,
      input.agent,
      output,
      pluginContext.client.tui,
      input.sessionID,
      pluginContext.client,
    )
  }
}

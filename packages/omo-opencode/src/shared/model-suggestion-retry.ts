import {
  parseModelSuggestion as parseModelSuggestionFromCore,
  type ModelSuggestionInfo,
} from "@oh-my-opencode/model-core"
import type { SessionPromptAsyncData, SessionPromptData } from "@opencode-ai/sdk"
import { log } from "./logger"
import { createPromptTimeoutContext, PROMPT_TIMEOUT_MS, type PromptRetryOptions } from "./prompt-timeout-context"
import {
  dispatchInternalPrompt,
  isInternalPromptDispatchAccepted,
  isInternalPromptFenced,
  releasePromptAsyncReservation,
} from "./prompt-async-gate"
import { isAmbiguousPostDispatchPromptFailure } from "./prompt-failure-classifier"

export type { ModelSuggestionInfo } from "@oh-my-opencode/model-core"
export { parseModelSuggestionFromCore as parseModelSuggestion }

type PromptAsyncArgs = Omit<SessionPromptAsyncData, "url" | "body"> & {
  readonly body: NonNullable<SessionPromptAsyncData["body"]>
  readonly signal?: AbortSignal
}
type PromptSyncArgs = Omit<SessionPromptData, "url" | "body"> & {
  readonly body: NonNullable<SessionPromptData["body"]>
  readonly signal?: AbortSignal
}

type PromptAsyncRetryClient = {
  readonly session?: {
    readonly status?: () => Promise<unknown>
    readonly messages?: (input: {
      readonly path: { readonly id: string }
      readonly query: { readonly directory: string; readonly limit?: number }
    }) => Promise<unknown>
    promptAsync?(input: PromptAsyncArgs): Promise<unknown>
  }
}

type PromptSyncRetryClient = {
  readonly session?: {
    readonly status?: () => Promise<unknown>
    readonly messages?: (input: {
      readonly path: { readonly id: string }
      readonly query: { readonly directory: string; readonly limit?: number }
    }) => Promise<unknown>
    prompt?(input: PromptSyncArgs): Promise<unknown>
  }
}

function extractMessage(error: unknown): string {
  if (typeof error === "string") return error
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null) {
    const obj = error as Record<string, unknown>
    if (typeof obj.message === "string") return obj.message
    try {
      return JSON.stringify(error)
    } catch (stringifyError) {
      stringifyError instanceof Error
      return ""
    }
  }
  return String(error)
}

function isAgentResolutionError(error: unknown): boolean {
  const message = extractMessage(error)
  return message.includes("Agent not found") || message.includes("agent.name")
}

function shouldReleaseReservationAfterFailedAsyncPrompt(error: unknown): boolean {
  return parseModelSuggestionFromCore(error) !== null || isAgentResolutionError(error)
}

function suggestionReplacesRequestedModel(
  suggestion: ModelSuggestionInfo,
  model: { providerID: string; modelID: string },
): boolean {
  return (
    suggestion.providerID === model.providerID &&
    suggestion.modelID === model.modelID &&
    suggestion.suggestion !== model.modelID
  )
}

function releaseReservationAfterFailedAsyncPrompt(sessionID: string, source: string, error: unknown): void {
  if (shouldReleaseReservationAfterFailedAsyncPrompt(error)) {
    releasePromptAsyncReservation(sessionID, source)
  }
}

async function dispatchAsyncPromptWithTimeout(
  client: PromptAsyncRetryClient,
  args: PromptAsyncArgs,
  timeoutMs: number,
  source: string,
  options: PromptRetryOptions,
): Promise<void> {
  const timeoutContext = createPromptTimeoutContext(args, timeoutMs)

  try {
    const promptResult = await dispatchInternalPrompt({
      mode: "async",
      client,
      sessionID: args.path.id,
      input: {
        ...args,
        signal: timeoutContext.signal,
      },
      source,
      settleMs: 0,
      ...(options.queueBehavior ? { queueBehavior: options.queueBehavior } : {}),
      ...(options.checkStatus !== undefined ? { checkStatus: options.checkStatus } : {}),
      ...(options.checkToolState !== undefined ? { checkToolState: options.checkToolState } : {}),
    })
    if (promptResult.status === "failed") {
      if (timeoutContext.wasTimedOut()) {
        throw new Error(`promptAsync timed out after ${timeoutMs}ms`)
      }
      if (isAmbiguousPostDispatchPromptFailure(promptResult)) {
        return
      }
      throw promptResult.error
    }
    if (!isInternalPromptDispatchAccepted(promptResult)) {
      throw new Error(`promptAsync skipped by gate: ${promptResult.status}`)
    }
    if (timeoutContext.wasTimedOut()) {
      throw new Error(`promptAsync timed out after ${timeoutMs}ms`)
    }
  } catch (error) {
    if (timeoutContext.wasTimedOut()) {
      throw new Error(`promptAsync timed out after ${timeoutMs}ms`)
    }
    throw error
  } finally {
    timeoutContext.cleanup()
  }
}

export async function promptWithModelSuggestionRetry(
  client: PromptAsyncRetryClient,
  args: PromptAsyncArgs,
  options: PromptRetryOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? PROMPT_TIMEOUT_MS

  try {
    await dispatchAsyncPromptWithTimeout(client, args, timeoutMs, "model-suggestion-retry", options)
  } catch (error) {
    if (isInternalPromptFenced(args.path.id)) throw error
    const suggestion = parseModelSuggestionFromCore(error)
    const requestedModel = args.body.model
    if (!suggestion || !requestedModel || !suggestionReplacesRequestedModel(suggestion, requestedModel)) {
      releaseReservationAfterFailedAsyncPrompt(args.path.id, "model-suggestion-retry", error)
      throw error
    }

    releasePromptAsyncReservation(args.path.id, "model-suggestion-retry")

    log("[model-suggestion-retry] Async model not found, retrying with suggestion", {
      original: `${suggestion.providerID}/${suggestion.modelID}`,
      suggested: suggestion.suggestion,
    })

    const retryArgs: PromptAsyncArgs = {
      ...args,
      body: {
        ...args.body,
        model: {
          providerID: requestedModel.providerID,
          modelID: suggestion.suggestion,
        },
      },
    }

    try {
      await dispatchAsyncPromptWithTimeout(client, retryArgs, timeoutMs, "model-suggestion-retry:retry", options)
    } catch (retryError) {
      releaseReservationAfterFailedAsyncPrompt(args.path.id, "model-suggestion-retry:retry", retryError)
      throw retryError
    }
  }
}

export async function promptSyncWithModelSuggestionRetry(
  client: PromptSyncRetryClient,
  args: PromptSyncArgs,
  options: PromptRetryOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? PROMPT_TIMEOUT_MS

  try {
    const timeoutContext = createPromptTimeoutContext(args, timeoutMs)
    try {
      const promptResult = await dispatchInternalPrompt({
        mode: "sync",
        client,
        sessionID: args.path.id,
        input: {
          ...args,
          signal: timeoutContext.signal,
        },
        source: "model-suggestion-retry:sync",
        dispatchTimeoutMs: timeoutMs,
        settleMs: 0,
        checkStatus: false,
        checkToolState: false,
        ...(options.queueBehavior ? { queueBehavior: options.queueBehavior } : {}),
      })
      if (promptResult.status === "failed") {
        if (timeoutContext.wasTimedOut()) {
          throw new Error(`prompt timed out after ${timeoutMs}ms`)
        }
        if (isAmbiguousPostDispatchPromptFailure(promptResult)) {
          return
        }
        throw promptResult.error
      }
      if (!isInternalPromptDispatchAccepted(promptResult)) {
        throw new Error(`prompt skipped by gate: ${promptResult.status}`)
      }
      if (timeoutContext.wasTimedOut()) {
        throw new Error(`prompt timed out after ${timeoutMs}ms`)
      }
    } catch (error) {
      if (timeoutContext.wasTimedOut()) {
        throw new Error(`prompt timed out after ${timeoutMs}ms`)
      }
      throw error
    } finally {
      timeoutContext.cleanup()
    }
  } catch (error) {
    if (isInternalPromptFenced(args.path.id)) throw error
    const requestedModel = args.body.model
    const suggestion = parseModelSuggestionFromCore(error)
    if (!suggestion || !requestedModel || !suggestionReplacesRequestedModel(suggestion, requestedModel)) {
      throw error
    }

    releasePromptAsyncReservation(args.path.id, "model-suggestion-retry:sync")

    log("[model-suggestion-retry] Model not found, retrying with suggestion", {
      original: `${suggestion.providerID}/${suggestion.modelID}`,
      suggested: suggestion.suggestion,
    })

    const retryArgs: PromptSyncArgs = {
      ...args,
      body: {
        ...args.body,
        model: {
          providerID: requestedModel.providerID,
          modelID: suggestion.suggestion,
        },
      },
    }

    const timeoutContext = createPromptTimeoutContext(retryArgs, timeoutMs)
    try {
      const promptResult = await dispatchInternalPrompt({
        mode: "sync",
        client,
        sessionID: retryArgs.path.id,
        input: {
          ...retryArgs,
          signal: timeoutContext.signal,
        },
        source: "model-suggestion-retry:sync-retry",
        dispatchTimeoutMs: timeoutMs,
        settleMs: 0,
        checkStatus: false,
        checkToolState: false,
        ...(options.queueBehavior ? { queueBehavior: options.queueBehavior } : {}),
      })
      if (promptResult.status === "failed") {
        if (timeoutContext.wasTimedOut()) {
          throw new Error(`prompt timed out after ${timeoutMs}ms`)
        }
        if (isAmbiguousPostDispatchPromptFailure(promptResult)) {
          return
        }
        throw promptResult.error
      }
      if (!isInternalPromptDispatchAccepted(promptResult)) {
        throw new Error(`prompt skipped by gate: ${promptResult.status}`)
      }
      if (timeoutContext.wasTimedOut()) {
        throw new Error(`prompt timed out after ${timeoutMs}ms`)
      }
    } catch (retryError) {
      if (timeoutContext.wasTimedOut()) {
        throw new Error(`prompt timed out after ${timeoutMs}ms`)
      }
      throw retryError
    } finally {
      timeoutContext.cleanup()
    }
  }
}

import type { Hooks } from "@opencode-ai/plugin"
import type { bindNativeExecutorRequirements } from "./native-executor-requirement"
import { getRuntimeFallbackErrorEvidence, getRuntimeFallbackRetryAfterMs } from "@oh-my-opencode/model-core"
import type { RuntimeFallbackHook } from "../hooks/runtime-fallback/types"
import type { NativeFallbackController } from "../hooks/runtime-fallback/native-controller"
import { classifyErrorType, extractErrorName, isRetryableError } from "../hooks/runtime-fallback/error-classifier"
import { SessionCategoryRegistry } from "../shared/session-category-registry"
import { filterProvidersServingModel } from "../features/background-agent/fallback-provider-model-filter"
import { log } from "../shared/logger"
import type { V2Event, V2ModelRef, V2PluginContext, V2SessionRequestKind, V2StructuredError } from "./context-types"
import { createNativeProgressWatchdog } from "./native-progress-watchdog"
import { recoverNativeFailure, recoveryMessageID, nativeRecoveryState } from "./native-recovery-state"
import { getDelegatedChildSessionBootstrap } from "../shared/delegated-child-session-bootstrap"
import { applySessionPromptParams } from "../shared/session-prompt-params-helpers"
import { z } from "zod"

const controllers = new WeakMap<Hooks, NativeFallbackController>()
const storedFallbackSchema = z.object({ original: z.string(), current: z.string(), resetAt: z.number().optional() })
const storedFallbackKey = (sessionID: string): string => `runtime-fallback:${sessionID}`

function isRateLimit(error: V2StructuredError): boolean {
  if (error.type === "provider.quota" || classifyErrorType(classifierError(error)) === "quota_exceeded") return false
  return (
    error.type === "provider.rate-limit" ||
    error.type === "rate_limit_error" ||
    /\brate_limit_error\b/i.test(getRuntimeFallbackErrorEvidence(classifierError(error)))
  )
}

export function bindNativeRuntimeFallback(hooks: Hooks, runtime: RuntimeFallbackHook | null): void {
  if (runtime?.native?.enabled) controllers.set(hooks, runtime.native)
}

function classifierError(error: V2StructuredError) {
  const names: Readonly<Record<string, string>> = {
    "provider.auth": "AI_LoadAPIKeyError",
    "provider.no-route": "ProviderModelNotFoundError",
    "provider.content-filter": "ContentFilterError",
    "provider.quota": "QuotaExceededError",
    "provider.chatgpt-limit": "UsageLimitError",
  }
  return {
    name: names[error.type] ?? error.type,
    data: {
      message: error.message,
      statusCode: error.status,
      responseBody: error.response?.body,
      retryAfterMs: error.retryAfterMs,
    },
  }
}

type RetryPayload = Parameters<Parameters<NativeFallbackController["recover"]>[1]>[0]

/**
 * The host model list decides availability (V1's connected-provider rule) and which variants a model
 * accepts. An empty list means unknown, so nothing is skipped and the variant is kept.
 */
async function hostModels(context: V2PluginContext) {
  const models = (await context.model.list()).data
  const modelsByProvider: Record<string, string[]> = {}
  for (const model of models) if (model.enabled) (modelsByProvider[model.providerID] ??= []).push(model.modelID)
  const connectedSet = new Set(Object.keys(modelsByProvider).map((provider) => provider.toLowerCase()))
  const isAvailable =
    models.length === 0
      ? undefined
      : ({ providerID, modelID }: { providerID: string; modelID: string }) =>
          connectedSet.has(providerID.toLowerCase()) &&
          filterProvidersServingModel({
            providers: [providerID],
            model: modelID,
            connectedSet,
            modelsByProvider,
            transformModelForProvider: (_provider, model) => model,
          }).length > 0
  const modelRef = (sessionID: string, payload: RetryPayload): V2ModelRef => {
    const { providerID, modelID } = payload.model
    const hostModel = models.find((model) => model.providerID === providerID && model.modelID === modelID)
    if (
      payload.variant === undefined ||
      !hostModel ||
      hostModel.variants.some((variant) => variant.id === payload.variant)
    ) {
      return { providerID, id: modelID, variant: payload.variant }
    }
    log("[runtime-fallback] Dropping variant the host model does not offer", {
      sessionID,
      model: `${providerID}/${modelID}`,
      variant: payload.variant,
    })
    return { providerID, id: modelID, variant: undefined }
  }
  return { models, isAvailable, modelRef }
}

export async function installNativeRuntimeFallback(
  context: V2PluginContext & Partial<Pick<ReturnType<typeof bindNativeExecutorRequirements>, "readRequiredModel">>,
  hooks: Hooks,
) {
  const controller = controllers.get(hooks)
  if (!controller) return undefined
  let disposed = false
  const compactionModels = new Map<string, V2ModelRef>()
  controller.setCurrentConnections(async () => {
    const connections = new Map<string, string>()
    try {
      const providers = (await context.provider.list()).data
      await Promise.all(
        providers.map(async (provider) => {
          try {
            const connection = await context.integration.connection?.active(provider.integrationID ?? provider.id)
            if (!connection) {
              // A provider configured with a static key, such as a local proxy, has no connection of its own.
              connections.set(provider.id, `provider:${provider.id}`)
              return
            }
            switch (connection.type) {
              case "credential":
                connections.set(provider.id, `credential:${connection.id}`)
                break
              case "env":
                connections.set(provider.id, `env:${connection.name}`)
                break
            }
          } catch {
            log("[runtime-fallback] Could not read active connection identity")
          }
        }),
      )
    } catch {
      log("[runtime-fallback] Could not read provider identities")
    }
    return connections
  })
  const storage = context.storage
  if (storage)
    controller.setFallbackStore({
      load: async (sessionID) => storedFallbackSchema.nullish().parse(await storage.get(storedFallbackKey(sessionID))) ?? undefined,
      save: (sessionID, record) => storage.set(storedFallbackKey(sessionID), record),
      remove: (sessionID) => storage.remove(storedFallbackKey(sessionID)),
    })
  const quotaRegistrations = await Promise.all(
    ["openai", "anthropic"].map((providerID) =>
      context.session.hook(
        "http.response",
        (event) => {
          if (!disposed) controller.observeQuota(event)
        },
        { providerID },
      ),
    ),
  )
  const watchdog = createNativeProgressWatchdog({
    context,
    timeouts: controller.timeouts(),
    stalledAgain: (sessionID) => {
      log("[runtime-fallback] Native watchdog observed a repeated stall; request continues", { sessionID })
      controller.notifyStalledAgain()
    },
    warn: (error) =>
      log("[runtime-fallback] Native watchdog failed", {
        error: error instanceof Error ? error.message : String(error),
      }),
  })
  const watchdogRegistration = await context.session.hook("model.request", (event) => {
    if (disposed) return
    if (event.kind === "compaction") {
      compactionModels.set(event.sessionID, event.model)
      return
    }
    if (event.kind !== "primary") return
    compactionModels.delete(event.sessionID)
    controller.capture(event.sessionID)
    watchdog.start(event.sessionID, controller.timeouts(`${event.model.providerID}/${event.model.id}`).firstProgressMs)
  })
  const promptRegistration = await context.session.hook("prompt", async (event) => {
    if (disposed) return
    const session = await context.session.get({ sessionID: event.sessionID })
    if (session.location.directory !== context.location.directory || !session.model) return
    if (session.parentID && (await context.readRequiredModel?.(event.sessionID)) !== undefined) return
    controller.capture(event.sessionID)
    const host = await hostModels(context)
    let model = session.model
    await controller.restorePrimary(
      {
        sessionID: event.sessionID,
        agent: session.agent,
        model: `${session.model.providerID}/${session.model.id}`,
        variant: session.model.variant === "default" ? undefined : session.model.variant,
      },
      async (payload) => {
        if (disposed) return
        model = host.modelRef(event.sessionID, payload)
        await context.session.switchModel({ sessionID: event.sessionID, model })
      },
    )
    const exhaustedUntil = await controller.exhaustedUntil(`${model.providerID}/${model.id}`)
    if (disposed || exhaustedUntil === undefined) return
    await recover(
      {
        sessionID: event.sessionID,
        userMessageID: event.messageID,
        agent: session.agent,
        model: `${model.providerID}/${model.id}`,
        variant: model.variant,
        knownExhausted: true,
        error: {
          type: "provider.quota",
          message: `Model quota was exhausted; next try at ${new Date(exhaustedUntil).toISOString()}.`,
          retryAfterMs: exhaustedUntil - Date.now(),
        },
      },
      async (next) => {
        if (disposed) return "declined"
        await context.session.switchModel({ sessionID: event.sessionID, model: next })
      },
    )
  })
  const recover = async (
    input: {
      sessionID: string
      userMessageID?: string
      agent: string | undefined
      model: string | undefined
      variant?: string
      kind?: V2SessionRequestKind
      error: V2StructuredError
      attempt?: number
      hostExhausted?: boolean
      knownExhausted?: boolean
      readonly onExhausted?: () => void
      readonly onProviderWindow?: (delay: number) => void
    },
    apply: (model: V2ModelRef) => Promise<void | "declined" | "duplicate">,
  ): Promise<boolean> => {
    // A compaction fails terminally only after the host ended its same-model retries.
    const compactionFailure = input.attempt === undefined && input.kind === "compaction"
    const compactionTransport = compactionFailure && input.error.type === "provider.transport"
    if (
      (input.kind !== undefined && input.kind !== "primary" && !compactionFailure) ||
      (isRateLimit(input.error) && !input.hostExhausted && !compactionFailure)
    )
      return false
    const classified = classifierError(input.error)
    const error = compactionTransport ? { ...classified, data: { ...classified.data, isRetryable: true } } : classified
    const errorType = classifyErrorType(error)
    const retryable = isRetryableError(error, controller.retryOnErrors)
    const details = {
      sessionID: input.sessionID,
      source: input.knownExhausted ? "prompt" : input.attempt === undefined ? "terminal" : "retry",
      attempt: input.attempt,
      model: input.model,
      error: {
        type: input.error.type,
        name: extractErrorName(error),
        classification: errorType,
        status: input.error.status,
        message: input.error.message.slice(0, 300),
      },
    }
    if (!retryable) {
      log("[runtime-fallback] Native recovery decision", { ...details, outcome: "declined as not retryable" })
      return false
    }
    // V1 session-status-handler.ts:142-159 gives non-quota errors one provider retry.
    // V2 increments attempt before the retry hook, so its first event has attempt 2.
    const immediate = errorType === "quota_exceeded" || errorType === "model_not_found"
    const retryAfterMs = getRuntimeFallbackRetryAfterMs(input.error)
    const { firstProgressMs } = controller.timeouts(input.model)
    // Reserve one second for retry dispatch and initial progress before the watchdog expires.
    if (
      input.onProviderWindow &&
      input.attempt !== undefined &&
      input.attempt <= 4 &&
      !immediate &&
      retryAfterMs !== undefined &&
      retryAfterMs <= 30_000 &&
      (firstProgressMs <= 0 || retryAfterMs < firstProgressMs - 1_000)
    ) {
      input.onProviderWindow(retryAfterMs)
      log("[runtime-fallback] Native recovery decision", {
        ...details,
        outcome: `waiting ${retryAfterMs} ms for provider retry window`,
      })
      return false
    }
    if (input.attempt !== undefined && input.attempt <= 2 && !immediate) {
      log("[runtime-fallback] Native recovery decision", { ...details, outcome: "left to V2's same-model retry" })
      return false
    }
    const host = await hostModels(context)
    if (errorType === "quota_exceeded" && input.model && !input.knownExhausted)
      await controller.recordExhaustedQuota(input.model, error, host.models)
    const requiredModel = await context.readRequiredModel?.(input.sessionID)
    if (disposed) return false
    if (requiredModel !== undefined) {
      input.onExhausted?.()
      log("[runtime-fallback] Native recovery decision", { ...details, outcome: "declined: required_model pin", requiredModel })
      return false
    }
    if (input.hostExhausted && isRateLimit(input.error) && !host.isAvailable) return false
    const userMessageID =
      input.attempt === undefined
        ? input.userMessageID
        : (await context.session.context({ sessionID: input.sessionID })).findLast((message) => message.type === "user")?.id
    if (disposed) return false
    let superseded = false
    const recovered = await controller.recover(
      {
        ...input,
        userMessageID,
        variant: input.variant === "default" ? undefined : input.variant,
        error,
        isAvailable: host.isAvailable,
      },
      async (payload) => {
        const model = host.modelRef(input.sessionID, payload)
        log("[runtime-fallback] Native recovery decision", {
          ...details,
          outcome: `fallback to ${model.providerID}/${model.id}`,
        })
        const outcome = await apply(model)
        if (outcome === "declined") {
          superseded = true
          return "declined"
        }
        if (outcome === "duplicate") return "duplicate"
        return { ...payload, variant: model.variant }
      },
    )
    if (!recovered)
      log("[runtime-fallback] Native recovery decision", {
        ...details,
        outcome: superseded ? "declined because the failed boundary moved" : "declined because no chain models remain",
      })
    return recovered
  }
  // One host admission switches the model and resumes only while the boundary is still the newest entry.
  const continueOnModel = async (sessionID: string, boundaryID: string, model: V2ModelRef) => {
    if (disposed) return "declined" as const
    const outcome = await context.experimental.session.continueAfterFailure({
      sessionID,
      boundaryID,
      id: recoveryMessageID(boundaryID),
      model,
      text: "Continue the existing task after the model failure. Preserve completed work.",
    })
    switch (outcome) {
      case "stale":
        return "declined" as const
      case "duplicate":
        return "duplicate" as const
      case "admitted":
        return undefined
      default:
        return outcome satisfies never
    }
  }
  const registration = await context.session.hook("retry", async (event) => {
    if (
      event.error.type === "provider.content-filter" &&
      (getDelegatedChildSessionBootstrap(event.sessionID) ||
        nativeRecoveryState.contentFilterHandoffs.has(event.sessionID))
    ) {
      const model = `${event.model.providerID}/${event.model.id}`
      const handoff = nativeRecoveryState.contentFilterHandoffs.get(event.sessionID)
      if (handoff) {
        if (handoff.to === model) event.decision = { retry: false }
        return
      }
      if (event.model.providerID !== "openai" && event.model.providerID !== "anthropic") return
      let pending = nativeRecoveryState.contentFilterPending.get(event.sessionID)
      if (!pending) {
        pending = (async () => {
          const requiredModel = await context.readRequiredModel?.(event.sessionID)
          if (disposed) return false
          if (requiredModel !== undefined) {
            log("[runtime-fallback] Native recovery decision", {
              sessionID: event.sessionID,
              source: "retry",
              error: { type: event.error.type },
              outcome: "declined: required_model pin",
              requiredModel,
            })
            return false
          }
          const host = await hostModels(context)
          if (disposed || !host.isAvailable) return false
          const target = await controller.contentFilterTarget({
            sessionID: event.sessionID,
            providerID: event.model.providerID === "openai" ? "openai" : "anthropic",
            failedModel: model,
            isAvailable: host.isAvailable,
            explicitReasoning: getDelegatedChildSessionBootstrap(event.sessionID)?.explicitReasoning,
          })
          if (!target) return false
          const current = await context.session.get({ sessionID: event.sessionID })
          if (
            disposed ||
            current.model?.providerID !== event.model.providerID ||
            current.model.id !== event.model.id ||
            current.location.directory !== context.location.directory
          )
            return false
          const next = host.modelRef(event.sessionID, target)
          if (event.exhausted) {
            if (!event.switchModel || !(await event.switchModel(next))) return false
          } else {
            await context.session.switchModel({ sessionID: event.sessionID, model: next })
          }
          nativeRecoveryState.contentFilterHandoffs.set(event.sessionID, {
            from: model,
            to: `${next.providerID}/${next.id}`,
          })
          if (target.reasoningEffort)
            applySessionPromptParams(event.sessionID, {
              providerID: next.providerID,
              modelID: next.id,
              reasoningEffort: target.reasoningEffort,
            })
          log("[runtime-fallback] Delegated content-filter handoff", {
            sessionID: event.sessionID,
            from: model,
            to: `${next.providerID}/${next.id}`,
          })
          return true
        })()
        nativeRecoveryState.contentFilterPending.set(event.sessionID, pending)
      }
      try {
        if (await pending) event.decision = { retry: true, delay: 0 }
      } finally {
        if (nativeRecoveryState.contentFilterPending.get(event.sessionID) === pending)
          nativeRecoveryState.contentFilterPending.delete(event.sessionID)
      }
      return
    }
    // A compaction the host will not retry fails the run, and a delegated child's parent hears of that failure before
    // the terminal fallback could continue it. Recover while the run is still active, so the host holds the parent
    // report until the continuation is admitted or the recovery ends.
    if (event.kind === "compaction" && !event.decision.retry) {
      const session = await context.session.get({ sessionID: event.sessionID })
      // A dedicated compaction model would not change when the selected session model changes.
      if (
        disposed ||
        session.location.directory !== context.location.directory ||
        !session.model ||
        session.model.providerID !== event.model.providerID ||
        session.model.id !== event.model.id
      )
        return
      const history = await context.session.context({ sessionID: event.sessionID })
      if (disposed) return
      await recover(
        {
          sessionID: event.sessionID,
          kind: "compaction",
          agent: session.agent,
          userMessageID: history.findLast((message) => message.type === "user")?.id,
          model: `${session.model.providerID}/${session.model.id}`,
          variant: session.model.variant,
          error: event.error,
        },
        async (model) =>
          (await context.experimental.session.recover({ sessionID: event.sessionID }, async ({ boundaryID }) =>
            (await continueOnModel(event.sessionID, boundaryID, model)) === undefined))
            ? undefined
            : "declined",
      )
      return
    }
    if ((event.kind === undefined || event.kind === "primary") && isRateLimit(event.error) && event.decision.retry)
      watchdog.defer(event.sessionID, event.decision.delay)
    if (event.exhausted && isRateLimit(event.error)) {
      if (!event.switchModel) return
      const session = await context.session.get({ sessionID: event.sessionID })
      if (session.model?.providerID !== event.model.providerID || session.model.id !== event.model.id) return
    }
    let exhausted = false
    const recovered = await recover(
      {
        sessionID: event.sessionID,
        kind: event.kind,
        agent: event.agent,
        model: `${event.model.providerID}/${event.model.id}`,
        variant: event.model.variant,
        error: event.error,
        attempt: event.attempt,
        hostExhausted: event.exhausted,
        onExhausted: () => {
          exhausted = true
        },
        onProviderWindow: event.decision.retry
          ? (delay) => {
              if (event.decision.retry && event.decision.delay < delay) event.decision = { retry: true, delay }
            }
          : undefined,
      },
      async (model) => {
        if (event.exhausted && isRateLimit(event.error)) {
          if (!event.switchModel || !(await event.switchModel(model))) return "declined"
          return
        }
        await context.session.switchModel({ sessionID: event.sessionID, model })
      },
    )
    if (recovered) event.decision = { retry: true, delay: 0 }
    else if (exhausted && !disposed && classifyErrorType(classifierError(event.error)) === "quota_exceeded")
      event.decision = { retry: false }
  })
  controller.activate()

  return {
    async beforeEvent(event: V2Event): Promise<boolean> {
      if (disposed) return true
      const watchdogDecision = watchdog.observe(event)
      if (watchdogDecision !== undefined) return watchdogDecision
      const data = event.data
      if (typeof data !== "object" || data === null || !("sessionID" in data) || typeof data.sessionID !== "string")
        return false
      const sessionID = data.sessionID
      if (
        event.type === "session.execution.succeeded" ||
        event.type === "session.execution.interrupted" ||
        event.type === "session.deleted"
      )
        compactionModels.delete(sessionID)
      if (event.type === "session.deleted") {
        controller.forget(sessionID)
        SessionCategoryRegistry.remove(sessionID)
        return false
      }
      if (event.type !== "session.execution.failed" || !("error" in data)) return false
      const error = data.error
      if (
        nativeRecoveryState.contentFilterHandoffs.has(sessionID) &&
        typeof error === "object" &&
        error !== null &&
        "type" in error &&
        error.type === "provider.content-filter"
      )
        return false
      if (
        typeof error !== "object" ||
        error === null ||
        !("type" in error) ||
        typeof error.type !== "string" ||
        !("message" in error) ||
        typeof error.message !== "string"
      )
        return false
      const kind = "kind" in error && typeof error.kind === "string" ? error.kind : undefined
      const compaction = kind === "compaction"
      if (kind !== undefined && kind !== "primary" && !compaction) return false
      const response = "response" in error ? error.response : undefined
      const failure = {
        type: error.type,
        message: error.message,
        status: "status" in error && typeof error.status === "number" ? error.status : undefined,
        response:
          typeof response === "object" && response !== null && "body" in response && typeof response.body === "string"
            ? { body: response.body }
            : undefined,
        retryAfterMs:
          "retryAfterMs" in error && typeof error.retryAfterMs === "number" ? error.retryAfterMs : undefined,
      }
      const session = await context.session.get({ sessionID })
      if (session.location.directory !== context.location.directory || disposed) return true
      const history = await context.session.context({ sessionID })
      const last = history.at(-1)
      if (!last || last.type !== "idle" || last.outcome !== "failed") {
        log("[runtime-fallback] Native terminal recovery skipped", {
          sessionID,
          reason: "newest history entry is not a failed idle",
          newestType: last?.type,
          newestOutcome: last?.type === "idle" ? last.outcome : undefined,
        })
        return false
      }
      const failureID = last.id
      const handled = await recoverNativeFailure(sessionID, failureID, async () => {
        if (disposed) return false
        const currentHistory = await context.session.context({ sessionID })
        if (disposed) return false
        const current = currentHistory.at(-1)
        if (!current || current.id !== failureID || current.type !== "idle" || current.outcome !== "failed") {
          log("[runtime-fallback] Native terminal recovery skipped", {
            sessionID,
            reason: "failed boundary is no longer newest",
          })
          return false
        }
        const currentSession = await context.session.get({ sessionID })
        if (disposed) return false
        // A dedicated compaction model would not change when the selected session model changes.
        if (compaction) {
          const served = compactionModels.get(sessionID)
          if (
            !served ||
            served.providerID !== currentSession.model?.providerID ||
            served.id !== currentSession.model.id
          )
            return false
        }
        const recovered = await recover(
          {
            sessionID,
            kind: compaction ? "compaction" : undefined,
            agent: currentSession.agent,
            userMessageID: currentHistory.findLast((message) => message.type === "user")?.id,
            model: currentSession.model && `${currentSession.model.providerID}/${currentSession.model.id}`,
            variant: currentSession.model?.variant,
            error: failure,
          },
          (model) => continueOnModel(sessionID, failureID, model),
        )
        return recovered
      })
      return handled
    },
    async dispose() {
      disposed = true
      watchdog.dispose()
      await watchdogRegistration.dispose()
      await promptRegistration.dispose()
      controller.dispose()
      for (const quotaRegistration of quotaRegistrations) await quotaRegistration.dispose()
      await registration.dispose()
    },
  }
}

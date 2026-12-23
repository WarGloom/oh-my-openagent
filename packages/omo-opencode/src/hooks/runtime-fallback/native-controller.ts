import { getRuntimeFallbackErrorEvidence } from "@oh-my-opencode/model-core"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { isRetryableError } from "./error-classifier"
import { flattenToFallbackModelStrings, normalizeFallbackModels } from "../../shared/model-resolver"
import type { FallbackModelObject, FallbackModels } from "../../config/schema/fallback-models"
import { parseModelString } from "../../shared/model-string-parser"
import { transformModelForProvider } from "../../shared/provider-model-id-transform"
import { log } from "../../shared/logger"
import { applySessionPromptParams } from "../../shared/session-prompt-params-helpers"
import { clearSessionPromptParams } from "../../shared/session-prompt-params-state"
import { HOOK_NAME } from "./constants"
import { getRawFallbackModels } from "./fallback-models"
import {
  areRuntimeModelsEquivalent,
  createFallbackState,
  isModelInCooldown,
  prepareFallback,
  stringifyRuntimeModelWithVariant,
} from "./fallback-state"
import { restoreFallbackState, snapshotFallbackState } from "./fallback-state-snapshot"
import { buildRetryModelPayload } from "./retry-model-payload"
import { resolveRuntimeModelSettings } from "./runtime-model-settings"
import { resolveFallbackBootstrapModel } from "./fallback-bootstrap-model"
import type { FallbackState, HookDeps } from "./types"
import { forgetNativeRecovery, nativeRecoveryState } from "../../v2/native-recovery-state"
import { showFallbackToast } from "./fallback-retry-dispatcher"
import { createNativeQuotaSignals, modelsSharingQuota, quotaResetMs } from "./native-quota-signals"
import { firstResponseOverrideMs } from "./timeout-config"
import { modelIdentity } from "./model-identity"

/** A shorter quota reset stays with the failed session, like any other short limit. */
const SHARED_QUOTA_RESET_MS = 15 * 60 * 1000

const nativeClients = new WeakSet<object>()
const nativeQuotaClients = new WeakMap<object, () => Promise<ReadonlySet<string>>>()

export async function getNativeUnavailableModels(client: object): Promise<ReadonlySet<string> | undefined> {
  return nativeQuotaClients.get(client)?.()
}

export function hasNativeRuntimeFallback(client: object): boolean {
  return nativeClients.has(client)
}

type RetryModel = NonNullable<ReturnType<typeof buildRetryModelPayload>>

/** The model native fallback last applied to a session, so task records report the model that answered. */
const nativeSessionModels = nativeRecoveryState.models

export function getNativeFallbackModel(sessionID: string): RetryModel | undefined {
  return nativeSessionModels.get(sessionID)
}

export type NativeFallbackInput = {
  readonly sessionID: string
  readonly userMessageID?: string
  readonly agent: string | undefined
  readonly model: string | undefined
  readonly variant?: string
  readonly error: unknown
  /** Host model availability; a model it rejects is skipped like an unreachable V1 fallback. */
  readonly isAvailable?: (model: { providerID: string; modelID: string }) => boolean
  /**
   * No request failed: a prompt found its model on a quota that another request exhausted. Without another model the
   * request still goes out, and its failure must be free to recover.
   */
  readonly knownExhausted?: boolean
  readonly onExhausted?: () => void
}

/** A native fallback that outlives the process, so the configured primary can return after a restart. */
export type NativeFallbackRecord = { readonly original: string; readonly current: string; readonly resetAt?: number }

export type NativeFallbackStore = {
  readonly load: (sessionID: string) => Promise<NativeFallbackRecord | undefined>
  readonly save: (sessionID: string, record: NativeFallbackRecord) => Promise<void>
  readonly remove: (sessionID: string) => Promise<void>
}

function nativeModelChain(
  config: Partial<FallbackModelObject> & { fallback_models?: FallbackModels; models?: FallbackModels },
) {
  const fallbacks = normalizeFallbackModels(config.fallback_models ?? config.models)
  if (!config.model) return fallbacks
  const entries = [
    { model: config.model, reasoning: config.reasoning ?? config.variant, reasoningEffort: config.reasoningEffort },
    ...(fallbacks ?? []),
  ]
  const models = flattenToFallbackModelStrings(entries) ?? []
  return entries.filter(
    (_entry, index) => models.findIndex((model) => areRuntimeModelsEquivalent(model, models[index])) === index,
  )
}

export function createNativeFallbackController(deps: HookDeps) {
  let active = false
  const quota = createNativeQuotaSignals(nativeRecoveryState.exhaustedQuotas)
  let currentConnections: () => Promise<ReadonlyMap<string, string>> = async () => new Map()
  let fallbackStore: NativeFallbackStore | undefined
  const saveStoredFallback = async (sessionID: string, state: FallbackState): Promise<void> => {
    const resetAt = state.modelCooldownUntil?.get(modelIdentity(state.originalModel) ?? state.originalModel)
    try {
      await fallbackStore?.save(sessionID, {
        original: state.originalModel,
        current: state.currentModel,
        ...(resetAt === undefined ? {} : { resetAt }),
      })
    } catch (error) {
      log(`[${HOOK_NAME}] Could not store the native fallback`, { sessionID, error: String(error) })
    }
  }
  const loadStoredFallback = async (sessionID: string): Promise<FallbackState | undefined> => {
    let record: NativeFallbackRecord | undefined
    try {
      record = await fallbackStore?.load(sessionID)
    } catch (error) {
      log(`[${HOOK_NAME}] Could not read the stored native fallback`, { sessionID, error: String(error) })
      return undefined
    }
    if (!record) return undefined
    const state = createFallbackState(record.original)
    state.currentModel = record.current
    if (record.resetAt !== undefined)
      state.modelCooldownUntil = new Map([[modelIdentity(record.original) ?? record.original, record.resetAt]])
    return state
  }
  const removeStoredFallback = async (sessionID: string): Promise<void> => {
    try {
      await fallbackStore?.remove(sessionID)
    } catch (error) {
      log(`[${HOOK_NAME}] Could not remove the stored native fallback`, { sessionID, error: String(error) })
    }
  }
  const unavailable = async (): Promise<ReadonlySet<string>> => {
    const connections = await currentConnections()
    const models = new Set<string>()
    for (const [provider, key] of connections) {
      for (const model of quota.unavailable(key)) if (model.startsWith(`${provider}/`)) models.add(model)
    }
    return models
  }
  const connectionOf = async (model: string): Promise<string | undefined> =>
    (await currentConnections()).get(model.slice(0, model.indexOf("/")))
  const promptParamSessions = nativeRecoveryState.promptParams
  // Native sessions can start outside OMO's model resolver; retain their untried configured primary.
  const snapshots = new Map<string, HookDeps["pluginConfig"]>()
  const capture = (sessionID: string) => {
    if (snapshots.has(sessionID)) return snapshots.get(sessionID)
    const categories = Object.fromEntries(
      Object.entries(deps.pluginConfig?.categories ?? {}).map(([key, value]) => [
        key,
        { ...value, fallback_models: nativeModelChain(value) },
      ]),
    )
    const config = deps.pluginConfig && {
      ...deps.pluginConfig,
      agents: Object.fromEntries(
        Object.entries(deps.pluginConfig.agents ?? {}).map(([key, value]) => [
          key,
          value && {
            ...value,
            fallback_models: nativeModelChain({
              ...value,
              fallback_models:
                value.fallback_models ??
                value.models ??
                (value.category ? categories[value.category]?.fallback_models : undefined),
            }),
          },
        ]),
      ),
      categories,
    }
    snapshots.set(sessionID, config)
    return config
  }

  return {
    capture: (sessionID: string): void => {
      capture(sessionID)
    },
    get enabled() {
      return deps.config.enabled
    },
    get retryOnErrors() {
      return deps.config.retry_on_errors
    },
    timeouts(model?: string) {
      return {
        firstProgressMs: firstResponseOverrideMs(deps.options?.config, model) ?? deps.config.first_progress_timeout_seconds * 1000,
        stallMs: deps.config.stall_timeout_seconds * 1000,
        hardMs: deps.config.hard_timeout_seconds * 1000,
      }
    },
    get active() {
      return active
    },
    activate() {
      active = true
      nativeClients.add(deps.ctx.client)
      nativeQuotaClients.set(deps.ctx.client, unavailable)
    },
    dispose() {
      active = false
      nativeClients.delete(deps.ctx.client)
      if (nativeQuotaClients.get(deps.ctx.client) === unavailable) nativeQuotaClients.delete(deps.ctx.client)
      quota.clear()
      snapshots.clear()
    },
    observeQuota: quota.observe,
    /** Keeps every session off the models that share an exhausted quota until its long reset. */
    async recordExhaustedQuota(
      model: string,
      error: unknown,
      hostModels: Parameters<typeof modelsSharingQuota>[2],
    ): Promise<void> {
      // Meridian can rotate Claude profiles without changing the host connection identity.
      if (
        model.startsWith("anthropic/") &&
        getRuntimeFallbackErrorEvidence(error).includes("claude usage quota exhausted.")
      ) return
      const resetMs = quotaResetMs(error)
      if (resetMs === undefined || resetMs <= SHARED_QUOTA_RESET_MS) return
      const reset = Date.now() + resetMs
      const connection = await connectionOf(model)
      if (!connection) return
      const models = modelsSharingQuota(error, model, hostModels)
      quota.exhaust(connection, models, reset)
      log(`[${HOOK_NAME}] Quota exhausted`, { models, until: new Date(reset).toISOString() })
    },
    async exhaustedUntil(model: string): Promise<number | undefined> {
      const connection = await connectionOf(model)
      return connection === undefined ? undefined : quota.exhaustedUntil(connection, model)
    },
    setCurrentConnections: (read: () => Promise<ReadonlyMap<string, string>>) => {
      currentConnections = read
    },
    setFallbackStore: (store: NativeFallbackStore) => {
      fallbackStore = store
    },
    notifyStalledAgain(): void {
      // Best effort, not awaited: a toast that never settles must not hold the watchdog.
      void deps.ctx.client.tui
        .showToast({
          body: {
            title: "Model Request Slow",
            message: "The model request is slow after one automatic resume. It is still running.",
            variant: "warning",
            duration: 8000,
          },
        })
        .catch(() => {})
    },
    forget(sessionID: string) {
      snapshots.delete(sessionID)
      deps.sessionStates.delete(sessionID)
      deps.sessionLastAccess.delete(sessionID)
      if (promptParamSessions.delete(sessionID)) clearSessionPromptParams(sessionID)
      forgetNativeRecovery(sessionID)
      void removeStoredFallback(sessionID)
    },
    async restorePrimary(
      input: { readonly sessionID: string; readonly agent?: string; readonly model: string; readonly variant?: string },
      apply: (model: RetryModel) => Promise<void>,
    ): Promise<void> {
      if (!nativeRecoveryState.states.has(input.sessionID)) {
        const stored = await loadStoredFallback(input.sessionID)
        if (stored && !nativeRecoveryState.states.has(input.sessionID)) nativeRecoveryState.states.set(input.sessionID, stored)
      }
      const state = nativeRecoveryState.states.get(input.sessionID)
      if (!state || nativeRecoveryState.inFlight.has(input.sessionID)) return
      const applied = nativeSessionModels.get(input.sessionID)
      if (
        !areRuntimeModelsEquivalent(state.currentModel, input.model) ||
        (applied && applied.variant !== input.variant)
      ) {
        const nextState = createFallbackState(stringifyRuntimeModelWithVariant(input.model, input.variant))
        nextState.modelCooldownUntil = state.modelCooldownUntil
        nativeRecoveryState.states.set(input.sessionID, nextState)
        nativeSessionModels.delete(input.sessionID)
        if (promptParamSessions.delete(input.sessionID)) clearSessionPromptParams(input.sessionID)
        await removeStoredFallback(input.sessionID)
        return
      }
      if (
        !deps.config.restore_primary_after_cooldown ||
        areRuntimeModelsEquivalent(state.currentModel, state.originalModel) ||
        state.pendingFallbackModel ||
        isModelInCooldown(state.originalModel, state, deps.config.cooldown_seconds)
      )
        return
      const settings = resolveRuntimeModelSettings(
        input.sessionID,
        input.agent ? getAgentConfigKey(input.agent) : undefined,
        capture(input.sessionID),
      )
      const payload = buildRetryModelPayload(state.originalModel, settings)
      if (!payload) return
      const blocked = await unavailable()
      if (
        nativeRecoveryState.inFlight.has(input.sessionID) ||
        nativeRecoveryState.states.get(input.sessionID) !== state ||
        blocked.has(`${payload.model.providerID}/${payload.model.modelID}`)
      )
        return
      nativeRecoveryState.inFlight.add(input.sessionID)
      try {
        await apply(payload)
        state.currentModel = state.originalModel
        state.fallbackIndex = -1
        state.attemptCount = 0
        deps.sessionStates.set(input.sessionID, state)
        nativeSessionModels.set(input.sessionID, payload)
        if (promptParamSessions.delete(input.sessionID)) clearSessionPromptParams(input.sessionID)
        await removeStoredFallback(input.sessionID)
      } finally {
        nativeRecoveryState.inFlight.delete(input.sessionID)
      }
    },
    async contentFilterTarget(input: {
      readonly sessionID: string
      readonly providerID: "openai" | "anthropic"
      readonly failedModel: string
      readonly isAvailable: (model: { providerID: string; modelID: string }) => boolean
      readonly explicitReasoning?: string
    }): Promise<RetryModel | undefined> {
      const target = input.providerID === "openai" ? "daybreak" : "mythos"
      const config = capture(input.sessionID)?.agents?.[target]
      const chain = config?.models
      const first = chain?.[0]
      if (
        !first ||
        chain?.some((entry) =>
          areRuntimeModelsEquivalent(typeof entry === "string" ? entry : entry.model, input.failedModel),
        )
      )
        return undefined
      const parsed = parseModelString(typeof first === "string" ? first : first.model)
      if (!parsed || parsed.providerID !== input.providerID) return undefined
      const modelID = transformModelForProvider(parsed.providerID, parsed.modelID)
      if (!input.isAvailable({ providerID: parsed.providerID, modelID })) return undefined
      if ((await unavailable()).has(`${parsed.providerID}/${modelID}`)) return undefined
      const model = buildRetryModelPayload(`${parsed.providerID}/${parsed.modelID}`, {
        reasoning:
          input.explicitReasoning ??
          (typeof first === "string" ? parsed.variant : (first.reasoning ?? first.variant ?? parsed.variant)),
        reasoningEffort: input.explicitReasoning
          ? undefined
          : typeof first === "string"
            ? undefined
            : first.reasoningEffort,
      })
      return model
    },
    async recover(
      input: NativeFallbackInput,
      apply: (model: RetryModel) => Promise<RetryModel | "declined" | "duplicate" | void>,
    ): Promise<boolean> {
      if (!deps.config.enabled || !isRetryableError(input.error, deps.config.retry_on_errors)) return false
      const blocked = await unavailable()
      if (deps.sessionRetryInFlight.has(input.sessionID) || nativeRecoveryState.inFlight.has(input.sessionID))
        return false
      const agent = input.agent ? getAgentConfigKey(input.agent) : undefined
      const pluginConfig = capture(input.sessionID)
      const allEntries = getRawFallbackModels(input.sessionID, agent, pluginConfig) ?? []
      const eligible = allEntries.filter((entry) => {
        const parsed = parseModelString(typeof entry === "string" ? entry : entry.model)
        if (!parsed) return true
        const modelID = transformModelForProvider(parsed.providerID, parsed.modelID)
        if (blocked.has(`${parsed.providerID}/${modelID}`)) return false
        if (!input.isAvailable || input.isAvailable({ providerID: parsed.providerID, modelID })) return true
        log(`[${HOOK_NAME}] Skipping fallback model unavailable on the host`, {
          sessionID: input.sessionID,
          model: typeof entry === "string" ? entry : entry.model,
        })
        return false
      })
      let state = nativeRecoveryState.states.get(input.sessionID) ?? deps.sessionStates.get(input.sessionID)
      const reportedModel = stringifyRuntimeModelWithVariant(input.model, input.variant)
      const currentModel =
        reportedModel ??
        state?.currentModel ??
        resolveFallbackBootstrapModel({
          sessionID: input.sessionID,
          source: "native",
          resolvedAgent: agent,
          pluginConfig,
        }) ??
        flattenToFallbackModelStrings(eligible)?.[0]
      if (!state) {
        state = createFallbackState(currentModel)
        deps.sessionStates.set(input.sessionID, state)
      } else if (reportedModel !== undefined && !areRuntimeModelsEquivalent(state.currentModel, reportedModel)) {
        state.currentModel = reportedModel
        state.pendingFallbackModel = undefined
      }
      nativeRecoveryState.states.set(input.sessionID, state)
      deps.sessionLastAccess.set(input.sessionID, Date.now())
      const resetMs = quotaResetMs(input.error)
      if (resetMs !== undefined) {
        const identity = modelIdentity(currentModel) ?? currentModel
        const deadlines = (state.modelCooldownUntil ??= new Map())
        deadlines.set(identity, Math.max(deadlines.get(identity) ?? 0, Date.now() + resetMs))
      }
      let pass = nativeRecoveryState.fallbackPasses.get(input.sessionID)
      if (!pass || (input.userMessageID !== undefined && input.userMessageID !== pass.userMessageID)) {
        pass = { userMessageID: input.userMessageID, attempted: [] }
        nativeRecoveryState.fallbackPasses.set(input.sessionID, pass)
      }
      if (pass.exhausted) {
        input.onExhausted?.()
        return false
      }
      if (!pass.attempted.some((model) => areRuntimeModelsEquivalent(model, state.currentModel)))
        pass.attempted.push(state.currentModel)
      const chainModels = flattenToFallbackModelStrings(allEntries) ?? []
      const chain = allEntries.map((entry, index) => ({ entry, model: chainModels[index] }))
      const start = chain.findIndex(({ model }) => areRuntimeModelsEquivalent(model, pass.attempted[0]))
      const ordered = [...chain.slice(start + 1), ...chain.slice(0, Math.max(0, start))]
      // Another path, such as a queued compaction recovery, can move the session back to an earlier chain entry.
      const moved = pass.lastSelected !== undefined && !areRuntimeModelsEquivalent(state.currentModel, pass.lastSelected)
      const cursor = moved
        ? ordered.findIndex(({ model }) => areRuntimeModelsEquivalent(model, state.currentModel))
        : ordered.findIndex(({ model }) => model === pass.lastSelected)
      const { attempted } = pass
      const entries = ordered.filter(
        ({ entry, model }, index) =>
          index > cursor && eligible.includes(entry) && !attempted.some((failed) => areRuntimeModelsEquivalent(model, failed)),
      )
      const snapshot = snapshotFallbackState(state)
      state.fallbackIndex = -1
      const selected = prepareFallback(input.sessionID, state, entries.map(({ model }) => model), deps.config)
      if (!selected.success || !selected.newModel) {
        restoreFallbackState(state, snapshot)
        if (!selected.maxAttemptsReached && !input.knownExhausted) pass.exhausted = true
        input.onExhausted?.()
        return false
      }
      const entry = entries[state.fallbackIndex]?.entry
      const entrySettings = typeof entry === "object" ? entry : undefined
      const runtimeSettings = resolveRuntimeModelSettings(input.sessionID, agent, pluginConfig)
      // Entry settings win over agent/category settings, as in V1 delegated fallback (applyFallbackEntrySettings).
      const payload = buildRetryModelPayload(selected.newModel, {
        reasoning: entrySettings?.reasoning ?? runtimeSettings.reasoning,
        reasoningEffort:
          entrySettings?.reasoning === undefined && runtimeSettings.reasoning === undefined
            ? (entrySettings?.reasoningEffort ?? runtimeSettings.reasoningEffort)
            : runtimeSettings.reasoningEffort,
      })
      if (!payload) {
        restoreFallbackState(state, snapshot)
        return false
      }
      deps.sessionRetryInFlight.add(input.sessionID)
      nativeRecoveryState.inFlight.add(input.sessionID)
      try {
        const applied = await apply(payload)
        // Only a new host admission spends a fallback attempt or emits a toast.
        if (applied === "declined" || applied === "duplicate") {
          restoreFallbackState(state, snapshot)
          return applied === "duplicate"
        }
        pass.lastSelected = selected.newModel
        state.pendingFallbackModel = undefined
        await saveStoredFallback(input.sessionID, state)
        nativeSessionModels.set(input.sessionID, applied ?? payload)
        const requestSettings = {
          reasoningEffort: payload.reasoningEffort,
          temperature: entrySettings?.temperature,
          top_p: entrySettings?.top_p,
          maxTokens: entrySettings?.maxTokens,
          thinking: entrySettings?.thinking,
        }
        if (Object.values(requestSettings).some((value) => value !== undefined)) {
          applySessionPromptParams(input.sessionID, {
            providerID: payload.model.providerID,
            modelID: payload.model.modelID,
            ...requestSettings,
          })
          promptParamSessions.add(input.sessionID)
        } else if (promptParamSessions.delete(input.sessionID)) {
          clearSessionPromptParams(input.sessionID)
        }
        await showFallbackToast(
          deps,
          input.sessionID,
          `Switched to ${selected.newModel.split("/").pop()} for next request`,
        )
        return true
      } catch (error) {
        restoreFallbackState(state, snapshot)
        throw error
      } finally {
        deps.sessionRetryInFlight.delete(input.sessionID)
        nativeRecoveryState.inFlight.delete(input.sessionID)
      }
    },
  }
}

export type NativeFallbackController = ReturnType<typeof createNativeFallbackController>

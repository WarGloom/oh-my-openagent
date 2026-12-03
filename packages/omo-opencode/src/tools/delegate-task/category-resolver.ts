import { recordJevRouting, type JevDecisionRecord } from "./jev-routing-ledger"
import type { ModelFallbackInfo } from "../../features/task-toast-manager/types"
import { getNativeUnavailableModels } from "../../hooks/runtime-fallback/native-controller"
import type { DelegateTaskArgs } from "./types"
import type { ModelRoutingContext } from "./executor-types"
import type { FallbackEntry } from "../../shared/model-requirements"
import { canonicalCategoryName } from "@oh-my-opencode/omo-config-core"
import { mergeCategories } from "../../shared/merge-categories"
import { SISYPHUS_JUNIOR_AGENT } from "./sisyphus-junior-agent"
import { resolveCategoryConfig } from "./categories"
import { builtinCategoryGateModels, categoryGateServedModels } from "./constants"
import { categoryResolutionError, type CategoryResolutionResult } from "./category-resolution-result"
import { resolveCategoryPromptAppendForModel } from "./category-prompt-append"
import { parseModelString } from "../../shared/model-string-parser"
import { CATEGORY_MODEL_REQUIREMENTS } from "../../shared/model-requirements"
import { normalizeFallbackModels, flattenToFallbackModelStrings } from "../../shared/model-resolver"
import { buildFallbackChainFromModels, findMostSpecificFallbackEntry } from "../../shared/fallback-chain-from-models"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { getAvailableModelsForDelegateTask } from "./available-models"
import { resolveModelForDelegateTask } from "./model-selection"
import type { DelegatedModelConfig } from "./types"
import { applyCategoryParams } from "./delegated-model-config"
import { applyFallbackEntrySettings } from "./fallback-entry-settings"
import { lowerReasoningForModel } from "../../shared/agent-variant"
import { distributeTaskModels } from "./models-distribution"
import { selectCategoryTierWithJev } from "./jev-routing"
import { beginJevDecision, jevConfigGeneration } from "./jev-routing-context"
import { log } from "../../shared/logger"

function getConfiguredModel(entry: string | { model: string } | undefined): string | undefined {
  return typeof entry === "string" ? entry : entry?.model
}

function fallbackEntryKey(entry: FallbackEntry): string {
  return `${entry.providers
    .map((provider) => provider.toLowerCase())
    .sort()
    .join(",")}/${entry.model.toLowerCase()}`
}

function resolveSisyphusJuniorOverride(agentOverrides: ModelRoutingContext["agentOverrides"]) {
  return (
    agentOverrides?.["sisyphus-junior"] ??
    Object.entries(agentOverrides ?? {}).find(([key]) => getAgentConfigKey(key) === "sisyphus-junior")?.[1]
  )
}

function mergeConfiguredAndRequiredFallbackChains(
  configuredFallbackChain: FallbackEntry[] | undefined,
  requiredFallbackChain: FallbackEntry[] | undefined,
): FallbackEntry[] | undefined {
  if (!configuredFallbackChain || configuredFallbackChain.length === 0) {
    return requiredFallbackChain
  }
  if (!requiredFallbackChain || requiredFallbackChain.length === 0) {
    return configuredFallbackChain
  }

  const seen = new Set<string>()
  const merged: FallbackEntry[] = []
  for (const entry of [...configuredFallbackChain, ...requiredFallbackChain]) {
    const key = fallbackEntryKey(entry)
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    merged.push(entry)
  }

  return merged
}

// 0.8: in 605 recorded explicit delegations Jev disagreed with at least this confidence 36 times (6%).
const JEV_OPINION_CONFIDENCE = 0.8

export async function resolveCategoryExecution(
  args: DelegateTaskArgs,
  executorCtx: ModelRoutingContext,
  inheritedModel: string | undefined,
  systemDefaultModel: string | undefined,
): Promise<CategoryResolutionResult> {
  const { client, sisyphusJuniorModel, agentOverrides } = executorCtx
  let userCategories = executorCtx.userCategories

  // A retired builtin name resolves to its replacement so third-party skills and AGENTS.md text
  // spawning the old category keep working; a user category of that name still wins over the alias.
  const enabledCategories = mergeCategories(userCategories)
  const routing = executorCtx.jevRouting
  let routingNotice: string | undefined
  let routingHint: Promise<string | undefined> | undefined
  let finishRoutingHint: CategoryResolutionResult["finishRoutingHint"]
  const decision = routing && routing.mode !== "off" ? beginJevDecision(args) : undefined
  const jevInput = {
    brief: args.prompt,
    description: args.description,
    directory: executorCtx.directory,
    onFallback: (reason: string, category: string) => {
      routingNotice = `Routing: Jev unavailable (${reason}); used default ${category}.`
    },
    config: routing,
    enabledCategories,
    modelRouting: args.model_routing,
    signal: executorCtx.abortSignal,
    decisionId: decision,
    parentSessionId: executorCtx.jevParentSessionID,
    surface: executorCtx.jevSurface,
    configGeneration: jevConfigGeneration(enabledCategories, {
      userCategories,
      juniorModel: sisyphusJuniorModel,
      juniorFallbackModels: resolveSisyphusJuniorOverride(agentOverrides)?.fallback_models,
    }),
    resolveDirectory: executorCtx.jevParentSessionID
      ? async () => {
          const signal = AbortSignal.any([
            AbortSignal.timeout(routing?.timeout_ms ?? 2000),
            ...(executorCtx.abortSignal ? [executorCtx.abortSignal] : []),
          ])
          const parent = await Promise.race([
            client.session.get({ path: { id: executorCtx.jevParentSessionID ?? "" } }),
            new Promise<never>((_, reject) => {
              if (signal.aborted) reject(signal.reason)
              else signal.addEventListener("abort", () => reject(signal.reason), { once: true })
            }),
          ])
          if (!parent.data?.directory) throw new RangeError("Parent session directory is unavailable")
          return parent.data.directory
        }
      : undefined,
    orchestratorCategory: executorCtx.jevOrchestratorCategory ?? args.category,
  }
  if (args.category === "auto") {
    const selected = await selectCategoryTierWithJev(jevInput)
    executorCtx.abortSignal?.throwIfAborted()
    if (!selected) return categoryResolutionError("Invalid Jev routing default for category auto")
    args.category = selected
  } else if (decision) {
    const requested = args.category
    const hint = Promise.withResolvers<string | undefined>()
    routingHint = hint.promise
    let opinion: string | undefined
    let hintStatus: "delivered" | "missed_budget" | "not_produced" | undefined
    let pendingDecision: JevDecisionRecord | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    const logHint = (status: JevDecisionRecord["hint_status"]) => {
      if (!pendingDecision) return
      void recordJevRouting({ ...pendingDecision, hint_status: status })
      pendingDecision = undefined
      clearTimeout(expiry)
    }
    finishRoutingHint = (status) => {
      hintStatus = status
      logHint(status)
    }
    queueMicrotask(() => {
      void selectCategoryTierWithJev({
        ...jevInput,
        observeDecision: (record) => {
          pendingDecision = record
          if (!opinion && !hintStatus) logHint("not_produced")
          else if (hintStatus) logHint(opinion ? hintStatus : "not_produced")
          else if (!executorCtx.trackHintDelivery) {
            expiry = setTimeout(() => logHint("produced"), 30_000)
            expiry.unref?.()
          }
        },
        onOpinion: ({ category, probability }) => {
          if (probability >= JEV_OPINION_CONFIDENCE)
            opinion = `Routing note: Jev rated this brief as "${category}" (${probability.toFixed(2)}); it ran as "${requested}" as requested. Omit category or pass category="auto" unless a rule, skill or roster fixes the category.`
        },
      })
        .catch((error: unknown) => {
          if (!executorCtx.abortSignal?.aborted)
            log("[jev-routing] observation failed", { error: error instanceof Error ? error.name : "unknown" })
        })
        .finally(() => hint.resolve(opinion))
    })
  }
  const requestedCategoryName = args.category!
  const categoryName =
    enabledCategories[requestedCategoryName] !== undefined
      ? requestedCategoryName
      : canonicalCategoryName(requestedCategoryName)
  const categoryExists = enabledCategories[categoryName] !== undefined

  if (!categoryExists) {
    const allCategoryNames = Object.keys(enabledCategories).join(", ")
    return categoryResolutionError(`Unknown category: "${categoryName}". Available: ${allCategoryNames}`)
  }

  const configuredCategory = userCategories?.[categoryName]
  if (configuredCategory?.models_distribution === "round_robin" && configuredCategory.models?.length) {
    if (executorCtx.jevSurface === "codemode")
      return categoryResolutionError("This category requires task round-robin dispatch. Use OMO task for this brief.")
    userCategories = {
      ...userCategories,
      [categoryName]: {
        ...configuredCategory,
        models: [...distributeTaskModels(`category:${categoryName}`, configuredCategory.models, "round_robin")],
      },
    }
  }

  const availableModels = new Set(
    [
      ...(executorCtx.routingAvailableModels ??
        (await getAvailableModelsForDelegateTask(client, Boolean(args.required_model)))),
    ].filter((model) => !args.required_model || model === args.required_model),
  )

  const resolved = resolveCategoryConfig(categoryName, {
    userCategories,
    inheritedModel,
    systemDefaultModel,
    availableModels,
    modelOverride: sisyphusJuniorModel,
  })

  if (!resolved) {
    const requirement = CATEGORY_MODEL_REQUIREMENTS[categoryName]
    const requiredModels = builtinCategoryGateModels(categoryName, requirement?.requiresModel)
    const requiredModel = requiredModels.length > 0 ? requiredModels.join('" or "') : undefined
    const allCategoryNames = Object.keys(enabledCategories).join(", ")
    const configuredModels = userCategories?.[categoryName]?.models

    if (configuredModels && availableModels.size > 0) {
      const configuredChain = configuredModels.map((entry) => getConfiguredModel(entry)).join(" -> ")
      return categoryResolutionError(
        `Configured model chain is unavailable for category "${categoryName}": ${configuredChain}`,
      )
    }

    if (categoryExists && requiredModel) {
      return categoryResolutionError(`Category "${categoryName}" requires model "${requiredModel}" which is not available.

To use this category:
1. Connect a provider with this model: ${requiredModel}
2. Or configure an alternative model in your .omo/omo.jsonc for this category

Available categories: ${allCategoryNames}`)
    }

    if (categoryExists && requirement?.requiresAnyModel && userCategories?.[categoryName] === undefined) {
      const chainModels = [...new Set(requirement.fallbackChain.map((entry) => entry.model))].join(", ")
      return categoryResolutionError(`Category "${categoryName}" has no available model: none of its fallback-chain models (${chainModels}) is available.

To use this category:
1. Connect a provider that serves one of: ${chainModels}
2. Or configure a model for this category in your .omo/omo.jsonc

Available categories: ${allCategoryNames}`)
    }

    return categoryResolutionError(`Unknown category: "${categoryName}". Available: ${allCategoryNames}`)
  }

  const requirement = CATEGORY_MODEL_REQUIREMENTS[args.category!]
  const hasCanonicalModels = resolved.config.models !== undefined
  const canonicalPrimaryEntry = resolved.config.models?.[0]
  const configuredPrimaryModel = getConfiguredModel(canonicalPrimaryEntry)
  const categoryResolvedModel = hasCanonicalModels ? configuredPrimaryModel : resolved.model
  const overrideModel = sisyphusJuniorModel
  const explicitCategoryModel = hasCanonicalModels ? configuredPrimaryModel : userCategories?.[args.category!]?.model
  const sisyphusJuniorFallbackModels =
    overrideModel && !explicitCategoryModel ? resolveSisyphusJuniorOverride(agentOverrides)?.fallback_models : undefined
  const normalizedConfiguredFallbackModels = normalizeFallbackModels(
    hasCanonicalModels ? resolved.config.models?.slice(1) : resolved.config.fallback_models,
  )
  const normalizedSisyphusJuniorFallbackModels = normalizeFallbackModels(sisyphusJuniorFallbackModels)
  let actualModel: string | undefined
  let modelInfo: ModelFallbackInfo | undefined
  let categoryModel: DelegatedModelConfig | undefined
  let isModelResolutionSkipped = false
  let fallbackEntry: FallbackEntry | undefined
  let matchedFallback = false

  if (!requirement) {
    // Precedence: explicit category model > sisyphus-junior default > category resolved model
    // This keeps `sisyphus-junior.model` useful as a global default while allowing
    // per-category overrides via `categories[category].model`.
    actualModel = explicitCategoryModel ?? overrideModel ?? categoryResolvedModel
    if (actualModel) {
      modelInfo =
        explicitCategoryModel || overrideModel
          ? { model: actualModel, type: "user-defined", source: "override" }
          : { model: actualModel, type: "system-default", source: "system-default" }
      const parsedModel = parseModelString(actualModel)
      const variantToUse = userCategories?.[args.category!]?.variant ?? resolved.config.variant
      categoryModel = parsedModel
        ? applyCategoryParams({ ...parsedModel, variant: variantToUse ?? parsedModel.variant }, resolved.config)
        : undefined
    }
  } else {
    // With no user model or fallback list, a gated category resolves from its builtin default and chain
    // alone, so it sees only the registry models that serve its gate exactly. A user override keeps the
    // whole registry: the user's own spelling of a model stays theirs.
    const builtinOnlyModels =
      explicitCategoryModel === undefined &&
      overrideModel === undefined &&
      (normalizedConfiguredFallbackModels?.length ?? 0) === 0
        ? categoryGateServedModels(categoryName, availableModels)
        : undefined
    const resolution = resolveModelForDelegateTask(
      {
        userModel: explicitCategoryModel ?? overrideModel,
        userFallbackModels: flattenToFallbackModelStrings(normalizedConfiguredFallbackModels),
        categoryDefaultModel: categoryResolvedModel,
        isUserConfiguredCategoryModel: hasCanonicalModels
          ? configuredPrimaryModel !== undefined
          : resolved.isUserConfiguredModel,
        fallbackChain: requirement.fallbackChain,
        availableModels: builtinOnlyModels ?? availableModels,
        systemDefaultModel,
      },
      await getNativeUnavailableModels(client),
    )

    if (resolution && "skipped" in resolution) {
      isModelResolutionSkipped = true
      const userModelOverride = explicitCategoryModel ?? overrideModel
      if (userModelOverride) {
        actualModel = userModelOverride
        const parsedModel = parseModelString(userModelOverride)
        const variantToUse = userCategories?.[args.category!]?.variant ?? resolved.config.variant
        categoryModel = parsedModel
          ? applyCategoryParams({ ...parsedModel, variant: variantToUse ?? parsedModel.variant }, resolved.config)
          : undefined
        modelInfo = { model: userModelOverride, type: "user-defined", source: "override" }
      }
    } else if (resolution) {
      const {
        model: resolvedModel,
        variant: resolvedVariant,
        fallbackEntry: resolvedFallbackEntry,
        matchedFallback: resolvedMatchedFallback,
      } = resolution

      fallbackEntry = resolvedFallbackEntry
      matchedFallback = resolvedMatchedFallback === true
      actualModel = resolvedModel

      if (!parseModelString(actualModel)) {
        return categoryResolutionError(
          `Invalid model format "${actualModel}". Expected "provider/model" format (e.g., "anthropic/claude-sonnet-4-6").`,
        )
      }

      const type: "user-defined" | "inherited" | "category-default" | "system-default" =
        explicitCategoryModel || overrideModel
          ? "user-defined"
          : systemDefaultModel && actualModel === systemDefaultModel
            ? "system-default"
            : "category-default"

      const source: "override" | "category-default" | "system-default" =
        type === "user-defined" ? "override" : type === "system-default" ? "system-default" : "category-default"

      modelInfo = { model: actualModel, type, source }

      const parsedModel = parseModelString(actualModel)
      const variantToUse = userCategories?.[args.category!]?.variant ?? resolvedVariant ?? resolved.config.variant
      categoryModel = parsedModel
        ? applyCategoryParams({ ...parsedModel, variant: variantToUse ?? parsedModel.variant }, resolved.config)
        : undefined
    }
  }

  if (!categoryModel && actualModel) {
    const parsedModel = parseModelString(actualModel)
    categoryModel = parsedModel ?? undefined
  }

  const categoryPromptAppend = resolveCategoryPromptAppendForModel(
    args.category!,
    actualModel,
    resolved.promptAppend,
    userCategories?.[args.category!]?.prompt_append,
  )

  if (!categoryModel && !actualModel && !isModelResolutionSkipped) {
    const categoryNames = Object.keys(enabledCategories)
    return categoryResolutionError(`Model not configured for category "${args.category}".

Configure in one of:
1. OpenCode: Set "model" in opencode.json
2. Oh-My-OpenCode: Set category model in .omo/omo.jsonc
3. Provider: Connect a provider with available models

Current category: ${args.category}
Available categories: ${categoryNames.join(", ")}`)
  }

  const resolvedModel = actualModel?.toLowerCase()
  const isUnstableAgent =
    resolved.config.is_unstable_agent ??
    (resolvedModel ? resolvedModel.includes("gemini") || resolvedModel.includes("minimax") : false)

  const defaultProviderID = categoryModel?.providerID ?? parseModelString(actualModel ?? "")?.providerID ?? "opencode"

  const categoryConfiguredFallbackChain = buildFallbackChainFromModels(
    normalizedConfiguredFallbackModels,
    defaultProviderID,
  )
  const sisyphusJuniorConfiguredFallbackChain = buildFallbackChainFromModels(
    normalizedSisyphusJuniorFallbackModels,
    defaultProviderID,
  )
  const configuredFallbackChain = mergeConfiguredAndRequiredFallbackChains(
    categoryConfiguredFallbackChain,
    sisyphusJuniorConfiguredFallbackChain,
  )
  const runtimeFallbackChain = mergeConfiguredAndRequiredFallbackChains(
    configuredFallbackChain,
    (isModelResolutionSkipped || explicitCategoryModel || overrideModel) && !configuredFallbackChain
      ? undefined
      : requirement?.fallbackChain,
  )
  const canonicalModelChain = hasCanonicalModels
    ? buildFallbackChainFromModels(resolved.config.models, defaultProviderID)
    : undefined

  // Canonical model entries carry settings for both the primary and fallback rungs.
  // Legacy fallback-only settings are promoted only when resolution selected a fallback.
  const effectiveEntry = categoryModel
    ? hasCanonicalModels
      ? canonicalModelChain
        ? findMostSpecificFallbackEntry(categoryModel.providerID, categoryModel.modelID, canonicalModelChain)
        : undefined
      : matchedFallback
        ? (fallbackEntry ??
          (configuredFallbackChain
            ? findMostSpecificFallbackEntry(categoryModel.providerID, categoryModel.modelID, configuredFallbackChain)
            : undefined))
        : undefined
    : undefined

  if (categoryModel && effectiveEntry) {
    categoryModel = applyFallbackEntrySettings({
      categoryModel,
      effectiveEntry,
      variantOverride: userCategories?.[args.category!]?.variant,
    })
  }

  if (categoryModel) {
    if (categoryModel.reasoning !== undefined) {
      categoryModel = {
        ...categoryModel,
        variant: lowerReasoningForModel(categoryModel.reasoning, categoryModel).variant,
      }
    } else if (effectiveEntry && (hasCanonicalModels || resolved.isUserConfiguredModel)) {
      categoryModel = { ...categoryModel, variant: effectiveEntry.variant }
    }
  }

  return {
    agentToUse: SISYPHUS_JUNIOR_AGENT,
    categoryModel,
    categoryPromptAppend,
    maxPromptTokens: resolved.config.max_prompt_tokens,
    modelInfo,
    actualModel,
    isUnstableAgent,
    fallbackChain: runtimeFallbackChain,
    routingNotice,
    routingHint,
    finishRoutingHint,
  }
}

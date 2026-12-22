declare const require: (name: string) => any
const { describe, test, expect, beforeEach, afterEach, spyOn, mock } = require("bun:test")
import { resolveCategoryExecution } from "./category-resolver"
import { buildSystemContent } from "./prompt-builder"
import { applyCategoryParams } from "./delegated-model-config"
import type { DelegatedModelConfig } from "./types"
import type { CategoryConfig } from "../../config/schema"
import type { ExecutorContext } from "./executor-types"
import * as connectedProvidersCache from "../../shared/connected-providers-cache"
import { CATEGORY_MODEL_REQUIREMENTS } from "../../shared/model-requirements"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { DEEP_LOW_CATEGORY_PROMPT_APPEND, DEEP_LOW_CATEGORY_PROMPT_APPEND_GPT } from "./openai-categories"
import { OhMyOpenCodeConfigSchema } from "../../config"
import { getFallbackModelsForSession } from "../../hooks/runtime-fallback/fallback-models"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"

const PROMPT_INPUT_SENTINEL = "PROMPT_INPUT_SENTINEL"
const DESCRIPTION_INPUT_SENTINEL = "DESCRIPTION_INPUT_SENTINEL"

describe("resolveCategoryExecution", () => {
  let connectedProvidersSpy: ReturnType<typeof spyOn> | undefined
  let providerModelsSpy: ReturnType<typeof spyOn> | undefined
  let hasConnectedProvidersSpy: ReturnType<typeof spyOn> | undefined
  let hasProviderModelsSpy: ReturnType<typeof spyOn> | undefined

  beforeEach(() => {
    mock.restore()
    connectedProvidersSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(null)
    providerModelsSpy = spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue(null)
    hasConnectedProvidersSpy = spyOn(connectedProvidersCache, "hasConnectedProvidersCache").mockReturnValue(false)
    hasProviderModelsSpy = spyOn(connectedProvidersCache, "hasProviderModelsCache").mockReturnValue(false)
  })

  afterEach(() => {
    connectedProvidersSpy?.mockRestore()
    providerModelsSpy?.mockRestore()
    hasConnectedProvidersSpy?.mockRestore()
    hasProviderModelsSpy?.mockRestore()
  })

  const createMockExecutorContext = (): ExecutorContext => ({
    client: unsafeTestValue({}),
    manager: unsafeTestValue({}),
    directory: "/tmp/test",
    userCategories: {},
    sisyphusJuniorModel: undefined,
  })

  test("returns unpinned resolution when category cache is not ready on first run", async () => {
    //#given
    const args = {
      category: "unspecified-low",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "unspecified-low": {},
    }
    const inheritedModel = undefined
    const systemDefaultModel = "anthropic/claude-sonnet-4-6"

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, inheritedModel, systemDefaultModel)

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBeUndefined()
    expect(result.categoryModel).toBeUndefined()
    expect(result.agentToUse).toBeDefined()
  })

  test("returns 'unknown category' error for truly unknown categories", async () => {
    //#given
    const args = {
      category: "definitely-not-a-real-category-xyz123",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    const inheritedModel = undefined
    const systemDefaultModel = "anthropic/claude-sonnet-4-6"

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, inheritedModel, systemDefaultModel)

    //#then
    expect(result.error).toBeDefined()
    expect(result.error).toContain("Unknown category")
    expect(result.error).toContain("definitely-not-a-real-category-xyz123")
  })

  test("uses category fallback_models for background/runtime fallback chain", async () => {
    //#given
    const args = {
      category: "deep-low",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "deep-low": {
        model: "quotio/claude-opus-4-7",
        fallback_models: ["quotio/kimi-k2.5", "openai/gpt-5.5(high)"],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.fallbackChain).toEqual([
      { providers: ["quotio"], model: "kimi-k2.5", variant: undefined },
      { providers: ["openai"], model: "gpt-5.5", variant: "high" },
      ...CATEGORY_MODEL_REQUIREMENTS["deep-low"].fallbackChain,
    ])
  })

  test("a session started through the retired name deep falls back through the deep-low chain", async () => {
    //#given
    const config = OhMyOpenCodeConfigSchema.parse({
      agents: { "sisyphus-junior": { fallback_models: ["google/gemini-4-neon", "local/small"] } },
      categories: { "deep-low": { model: "google/gemini-4-neon", fallback_models: ["openai/gpt-6.2-sol"] } },
    })
    const args = {
      category: "deep",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
    }
    const executorCtx = { ...createMockExecutorContext(), userCategories: config.categories }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, undefined)
    SessionCategoryRegistry.register("ses_retired_category", args.category)
    const models = getFallbackModelsForSession("ses_retired_category", "sisyphus-junior", config)
    SessionCategoryRegistry.remove("ses_retired_category")

    //#then
    expect(result.error).toBeUndefined()
    expect(models).toEqual(["openai/gpt-6.2-sol"])
  })

  test("prefers the canonical models chain over legacy model fields and carries entry reasoning", async () => {
    //#given
    const args = {
      category: "canonical-chain",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "canonical-chain": {
        model: "legacy/primary",
        fallback_models: ["legacy/fallback"],
        reasoning: "medium",
        reasoningEffort: "low",
        models: [
          { model: "openai/gpt-5.4", reasoning: "high", reasoningEffort: "minimal" },
          { model: "test-provider/plain-model", reasoning: "low" },
        ],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, undefined)

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("openai/gpt-5.4")
    expect(result.categoryModel?.reasoning).toBe("high")
    expect(result.fallbackChain).toEqual([
      {
        providers: ["test-provider"],
        model: "plain-model",
        variant: undefined,
        reasoning: "low",
        reasoningEffort: undefined,
        temperature: undefined,
        top_p: undefined,
        maxTokens: undefined,
        thinking: undefined,
      },
    ])
  })

  test("keeps built-in GPT fallback when category fallback_models override omits OpenAI", async () => {
    //#given
    const cacheSpy = spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      models: {
        "github-copilot": ["gemini-3.1-pro-preview"],
        openai: ["gpt-6.2-sol"],
        anthropic: ["claude-opus-4-8"],
        opencode: ["qwen3.6-plus", "nemotron-3-super-free"],
      },
      connected: ["github-copilot", "openai", "anthropic", "opencode"],
      updatedAt: "2026-06-01T00:00:00.000Z",
    })
    const agentsSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue([
      "github-copilot",
      "openai",
      "anthropic",
      "opencode",
    ])
    const args = {
      category: "deep-low",
      prompt: "test prompt",
      description: "Test task",
      run_in_background: true,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "deep-low": {
        model: "github-copilot/gemini-3.1-pro-preview",
        variant: "high",
        fallback_models: [
          { model: "anthropic/claude-opus-4.8", variant: "max" },
          { model: "opencode/qwen3.6-plus-free", variant: "high" },
          { model: "github-copilot/claude-opus-4.8", variant: "max" },
          { model: "opencode/nemotron-3-super-free", variant: "high" },
        ],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("github-copilot/gemini-3.1-pro-preview")
    const gptIndex = result.fallbackChain?.findIndex(
      (entry) => entry.providers.includes("openai") && entry.model === "gpt-6.2-sol",
    )
    const freeIndex = result.fallbackChain?.findIndex(
      (entry) => entry.providers.includes("opencode") && entry.model === "qwen3.6-plus-free",
    )
    expect(gptIndex).toBeGreaterThan(-1)
    expect(freeIndex).toBeGreaterThan(-1)
    expect(freeIndex).toBeLessThan(gptIndex ?? Number.POSITIVE_INFINITY)
    cacheSpy.mockRestore()
    agentsSpy.mockRestore()
  })

  test("promotes object-style fallback model settings to categoryModel when fallback becomes initial model", async () => {
    //#given
    const cacheSpy = spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      models: { openai: ["gpt-5.4"] },
      connected: ["openai"],
      updatedAt: "2026-03-03T00:00:00.000Z",
    })
    const agentsSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(["openai"])
    const args = {
      category: "quick",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      quick: {
        fallback_models: [
          {
            model: "openai/gpt-5.4 high",
            variant: "low",
            reasoningEffort: "high",
            temperature: 0.4,
            top_p: 0.7,
            maxTokens: 4096,
            thinking: { type: "disabled" },
          },
        ],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("openai/gpt-5.4")
    expect(result.categoryModel).toEqual({
      providerID: "openai",
      modelID: "gpt-5.4",
      variant: "low",
      reasoningEffort: "high",
      temperature: 0.4,
      top_p: 0.7,
      maxTokens: 4096,
      thinking: { type: "disabled" },
    })
    cacheSpy.mockRestore()
    agentsSpy.mockRestore()
  })

  test("preserves inline variant from category model string when no explicit variant is configured", async () => {
    //#given
    const args = {
      category: "quick",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      quick: {
        model: "openai/gpt-5.4 high",
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBeDefined()
    expect(result.categoryModel).toBeDefined()
    if (!result.actualModel || !result.categoryModel) {
      throw new Error("Expected resolved model and category model")
    }
    expect(result.actualModel).toBe("openai/gpt-5.4")
    expect(result.categoryModel).toEqual({
      providerID: "openai",
      modelID: "gpt-5.4",
      variant: "high",
    })
  })

  test("does not apply object-style fallback settings when the configured primary model matches directly", async () => {
    //#given
    const cacheSpy = spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      models: { openai: ["gpt-5.4-preview"] },
      connected: ["openai"],
      updatedAt: "2026-03-03T00:00:00.000Z",
    })
    const agentsSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(["openai"])
    const args = {
      category: "quick",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      quick: {
        model: "openai/gpt-5.4-preview",
        reasoning: "medium",
        fallback_models: [
          {
            model: "openai/gpt-5.4",
            variant: "low",
            reasoningEffort: "high",
          },
        ],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("openai/gpt-5.4-preview")
    expect(result.categoryModel).toEqual({
      providerID: "openai",
      modelID: "gpt-5.4-preview",
      reasoning: "medium",
      variant: "medium",
    })
    cacheSpy.mockRestore()
    agentsSpy.mockRestore()
  })

  test("matches promoted fallback settings after fuzzy model resolution", async () => {
    //#given
    const cacheSpy = spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      models: { openai: ["gpt-5.4-preview"] },
      connected: ["openai"],
      updatedAt: "2026-03-03T00:00:00.000Z",
    })
    const agentsSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(["openai"])
    const args = {
      category: "quick",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      quick: {
        fallback_models: [
          {
            model: "openai/gpt-5.4",
            variant: "low",
            reasoningEffort: "high",
            temperature: 0.6,
            top_p: 0.5,
            maxTokens: 1234,
            thinking: { type: "disabled" },
          },
        ],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("openai/gpt-5.4-preview")
    expect(result.categoryModel).toEqual({
      providerID: "openai",
      modelID: "gpt-5.4-preview",
      variant: "low",
      reasoningEffort: "high",
      temperature: 0.6,
      top_p: 0.5,
      maxTokens: 1234,
      thinking: { type: "disabled" },
    })
    cacheSpy.mockRestore()
    agentsSpy.mockRestore()
  })

  test("prefers exact promoted fallback match over earlier fuzzy prefix match", async () => {
    //#given
    const cacheSpy = spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      models: { openai: ["gpt-5.4-preview"] },
      connected: ["openai"],
      updatedAt: "2026-03-03T00:00:00.000Z",
    })
    const agentsSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(["openai"])
    const args = {
      category: "quick",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      quick: {
        fallback_models: [
          {
            model: "openai/gpt-5.4",
            variant: "low",
            reasoningEffort: "medium",
          },
          {
            model: "openai/gpt-5.4-preview",
            variant: "max",
            reasoningEffort: "high",
          },
        ],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("openai/gpt-5.4-preview")
    expect(result.categoryModel).toEqual({
      providerID: "openai",
      modelID: "gpt-5.4-preview",
      variant: "max",
      reasoningEffort: "high",
    })
    cacheSpy.mockRestore()
    agentsSpy.mockRestore()
  })

  test("matches promoted fallback settings when fuzzy resolution extends configured model without hyphen", async () => {
    //#given
    const cacheSpy = spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      models: { openai: ["gpt-5.4o"] },
      connected: ["openai"],
      updatedAt: "2026-03-03T00:00:00.000Z",
    })
    const agentsSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(["openai"])
    const args = {
      category: "quick",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      quick: {
        fallback_models: [
          {
            model: "openai/gpt-5.4",
            variant: "low",
            reasoningEffort: "high",
          },
        ],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("openai/gpt-5.4o")
    expect(result.categoryModel).toEqual({
      providerID: "openai",
      modelID: "gpt-5.4o",
      variant: "low",
      reasoningEffort: "high",
    })
    cacheSpy.mockRestore()
    agentsSpy.mockRestore()
  })

  test("prefers the most specific prefix match when fallback entries share a prefix", async () => {
    //#given
    const cacheSpy = spyOn(connectedProvidersCache, "readProviderModelsCache").mockReturnValue({
      models: { openai: ["gpt-4o"] },
      connected: ["openai"],
      updatedAt: "2026-03-03T00:00:00.000Z",
    })
    const agentsSpy = spyOn(connectedProvidersCache, "readConnectedProvidersCache").mockReturnValue(["openai"])
    const args = {
      category: "deep-low",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "deep-low": {
        fallback_models: [
          {
            model: "openai/gpt-4",
            variant: "low",
            reasoningEffort: "medium",
          },
          {
            model: "openai/gpt-4o",
            variant: "max",
            reasoningEffort: "high",
          },
        ],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("openai/gpt-4o")
    expect(result.categoryModel).toEqual({
      providerID: "openai",
      modelID: "gpt-4o",
      variant: "max",
      reasoningEffort: "high",
    })
    cacheSpy.mockRestore()
    agentsSpy.mockRestore()
  })

  test("does not inherit hardcoded fallbackChain when user configures a category model [regression #3040]", async () => {
    //#given
    const args = {
      category: "quick",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      quick: {
        model: "animal-gateway-xai/grok-4-fast-non-reasoning",
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("animal-gateway-xai/grok-4-fast-non-reasoning")
    expect(result.categoryModel).toEqual({
      providerID: "animal-gateway-xai",
      modelID: "grok-4-fast-non-reasoning",
    })
    expect(result.fallbackChain).toBeUndefined()
  })

  test("does not inherit hardcoded fallbackChain when sisyphus-junior model override is set [regression #2941]", async () => {
    //#given
    const args = {
      category: "quick",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.sisyphusJuniorModel = "anthropic/claude-sonnet-4-6"

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("anthropic/claude-sonnet-4-6")
    expect(result.categoryModel).toEqual({
      providerID: "anthropic",
      modelID: "claude-sonnet-4-6",
      variant: "low",
    })
    expect(result.fallbackChain).toBeUndefined()
  })

  test("uses sisyphus-junior fallback_models when its model override drives category routing", async () => {
    //#given
    const args = {
      category: "quick",
      prompt: "test prompt",
      description: "Test task",
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.sisyphusJuniorModel = "anthropic/claude-sonnet-4-6"
    executorCtx.agentOverrides = {
      "sisyphus-junior": {
        model: "anthropic/claude-sonnet-4-6",
        fallback_models: ["openai/gpt-5.5(high)"],
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then
    expect(result.error).toBeUndefined()
    expect(result.actualModel).toBe("anthropic/claude-sonnet-4-6")
    expect(result.categoryModel).toEqual({
      providerID: "anthropic",
      modelID: "claude-sonnet-4-6",
      variant: "low",
    })
    expect(result.fallbackChain?.[0]).toEqual({
      providers: ["openai"],
      model: "gpt-5.5",
      variant: "high",
    })
  })

  test("routes gpt-5.5 family models to the deep-low GPT append", async () => {
    //#given - the shipped family appends anchor the routing decision;
    //#given the resolver under test must not be reused as its own oracle
    const args = {
      category: "deep-low",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "deep-low": { model: "openai/gpt-5.5" },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then - the GPT append is selected, not the generic one
    expect(result.error).toBeUndefined()
    expect(result.categoryPromptAppend).toBe(DEEP_LOW_CATEGORY_PROMPT_APPEND_GPT)
    expect(result.categoryPromptAppend).not.toBe(DEEP_LOW_CATEGORY_PROMPT_APPEND)
  })

  test("routes gpt-5.6 family models to the same deep-low GPT append", async () => {
    //#given - 5.6 belongs to the same routed family as 5.5
    const args = {
      category: "deep-low",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "deep-low": { model: "openai/gpt-5.6-sol" },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then - family routing collapses 5.6 onto the same GPT append
    expect(result.error).toBeUndefined()
    expect(result.categoryPromptAppend).toBe(DEEP_LOW_CATEGORY_PROMPT_APPEND_GPT)
  })

  test("routes non-family models to the generic deep-low append", async () => {
    //#given
    const args = {
      category: "deep-low",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "deep-low": { model: "openai/gpt-5.4" },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then - the legacy append is selected, not the 5.5 family one
    expect(result.error).toBeUndefined()
    expect(result.categoryPromptAppend).toBe(DEEP_LOW_CATEGORY_PROMPT_APPEND)
    expect(result.categoryPromptAppend).not.toBe(DEEP_LOW_CATEGORY_PROMPT_APPEND_GPT)
  })

  test("appends user prompt_append after the gpt-5.5 family deep append", async () => {
    //#given
    const userPromptAppend = "USER_PROMPT_APPEND_SENTINEL"
    const args = {
      category: "deep-low",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "deep-low": {
        model: "openai/gpt-5.5",
        prompt_append: userPromptAppend,
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then - the shipped family append carries the dynamic user payload
    expect(result.error).toBeUndefined()
    expect(result.categoryPromptAppend).toBe(`${DEEP_LOW_CATEGORY_PROMPT_APPEND_GPT}\n\n${userPromptAppend}`)
  })

  test("appends user prompt_append after the legacy deep append", async () => {
    //#given
    const userPromptAppend = "USER_PROMPT_APPEND_SENTINEL"
    const args = {
      category: "deep-low",
      prompt: PROMPT_INPUT_SENTINEL,
      description: DESCRIPTION_INPUT_SENTINEL,
      run_in_background: false,
      load_skills: [],
      blockedBy: undefined,
      enableSkillTools: false,
    }
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      "deep-low": {
        model: "openai/gpt-5.4",
        prompt_append: userPromptAppend,
      },
    }

    //#when
    const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")

    //#then - the legacy family append carries the dynamic user payload
    expect(result.error).toBeUndefined()
    expect(result.categoryPromptAppend).toBe(`${DEEP_LOW_CATEGORY_PROMPT_APPEND}\n\n${userPromptAppend}`)
  })

  test.each(["repo-check", "deep-low"])(
    "omits routine verification routing for task-denied category %s",
    async (category: string) => {
      //#given
      const args = {
        category,
        prompt: "test prompt",
        description: "Test task",
        run_in_background: false,
        load_skills: [],
        blockedBy: undefined,
        enableSkillTools: false,
      }
      const executorCtx = createMockExecutorContext()
      executorCtx.userCategories = {
        [category]: {
          model: "openai/gpt-6.1-sol",
          prompt_append: "CUSTOM_CATEGORY_INSTRUCTION_XYZ",
        },
      }

      //#when
      const result = await resolveCategoryExecution(args, executorCtx, undefined, "anthropic/claude-sonnet-4-6")
      const system = buildSystemContent({
        agentName: result.agentToUse,
        categoryPromptAppend: result.categoryPromptAppend,
      })

      //#then
      expect(result.error).toBeUndefined()
      expect(system).toContain("CUSTOM_CATEGORY_INSTRUCTION_XYZ")
      expect(system).not.toContain("<Routine_Verification_Routing_Policy>")
    },
  )

  test("keeps the quick verification boundary without category delegation routing", async () => {
    //#given
    const executorCtx = createMockExecutorContext()
    executorCtx.userCategories = {
      quick: { model: "openai/gpt-6-luna-fast", prompt_append: "QUICK_OVERRIDE_SENTINEL" },
    }

    //#when
    const result = await resolveCategoryExecution(
      {
        category: "quick",
        prompt: PROMPT_INPUT_SENTINEL,
        description: DESCRIPTION_INPUT_SENTINEL,
        run_in_background: false,
        load_skills: [],
      },
      executorCtx,
      undefined,
      undefined,
    )
    const system = buildSystemContent({
      agentName: result.agentToUse,
      categoryPromptAppend: result.categoryPromptAppend,
    })

    //#then
    expect(result.error).toBeUndefined()
    expect(system).toContain("QUICK_OVERRIDE_SENTINEL")
    expect(system).not.toContain("<Routine_Verification_Routing_Policy>")
    expect(system).toContain("<Quick_Verification_No_Autonomous_Fixes>")
  })

  test("applyCategoryParams propagates category tools config (issue #5182)", () => {
    //#given a category with tools restriction
    const base: DelegatedModelConfig = {
      providerID: "anthropic",
      modelID: "claude-sonnet-4-6",
    }
    const config: CategoryConfig = {
      tools: { grep: false, read: true },
    }

    //#when applyCategoryParams runs with a tools-restricted category config
    const result = applyCategoryParams(base, config)

    //#then tools from the category config should appear in the result
    // THIS TEST MUST FAIL (RED) - proves bug #5182 that applyCategoryParams drops config.tools
    expect((result as unknown as { tools?: Record<string, boolean> }).tools).toEqual({ grep: false, read: true })
  })
})

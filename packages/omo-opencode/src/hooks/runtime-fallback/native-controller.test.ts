import { afterEach, describe, expect, spyOn, test } from "bun:test"
import type { OhMyOpenCodeConfig } from "../../config"
import {
  registerDelegatedChildSessionBootstrap,
  clearDelegatedChildSessionBootstrap,
} from "../../shared/delegated-child-session-bootstrap"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"
import { DEFAULT_CONFIG } from "./constants"
import { createNativeFallbackController } from "./native-controller"
import type { HookDeps } from "./types"

const primary = "anthropic/claude-haiku-5-5"
const luna = "openai/gpt-6-luna"
const copilot = "github-copilot/claude-haiku-4.5"
const agent = "pinion-rust-dev-light"
const chain = {
  model: primary,
  reasoning: "xhigh",
  fallback_models: [luna, copilot, copilot],
} as const

function fixture(pluginConfig: OhMyOpenCodeConfig, config: Partial<HookDeps["config"]> = {}) {
  const deps: HookDeps = {
    ctx: {
      directory: "/test",
      client: {
        session: { abort: async () => {}, messages: async () => [], promptAsync: async () => {} },
        tui: { showToast: async () => {} },
      },
    },
    config: { ...DEFAULT_CONFIG, enabled: true, max_fallback_attempts: 10, ...config },
    options: undefined,
    pluginConfig,
    sessionStates: new Map(),
    sessionLastAccess: new Map(),
    sessionRetryInFlight: new Set(),
    sessionAwaitingFallbackResult: new Set(),
    sessionFallbackAbortInFlight: new Set(),
    sessionFallbackTimeouts: new Map(),
    sessionFallbackHardTimeouts: new Map(),
    sessionFallbackTimeoutAgents: new Map(),
    sessionFallbackTimeoutKinds: new Map(),
    sessionFallbackProgressObserved: new Set(),
    sessionFallbackUnsafeToReplay: new Set(),
    sessionStatusRetryKeys: new Map(),
    internallyAbortedSessions: new Set(),
  }
  const controller = createNativeFallbackController(deps)
  const selected: string[] = []
  const recover = (
    model: string,
    error: unknown = { status: 429 },
    options?: Pick<Parameters<typeof controller.recover>[0], "isAvailable" | "variant" | "userMessageID">,
  ) =>
    controller.recover({ sessionID: "ses_child", agent, model, error, ...options }, async (payload) => {
      selected.push(`${payload.model.providerID}/${payload.model.modelID}`)
    })
  return { controller, recover, selected }
}

afterEach(() => SessionCategoryRegistry.clear())

describe("native controller configured primary recovery", () => {
  test("uses the admitted named-agent plan instead of the global provider order on a quota error", async () => {
    const f = fixture({ agents: { [agent]: { model: primary, fallback_models: [luna, copilot] } } })
    registerDelegatedChildSessionBootstrap({
      sessionID: "ses_child",
      promptText: "Compare the audit.",
      namedModelPlan: true,
      fallbackChain: [{ providers: ["github-copilot"], model: "claude-haiku-4.5" }],
    })
    try {
      expect(await f.recover(luna, { status: 429, message: "insufficient_quota" })).toBe(true)
      expect(f.selected).toEqual([copilot])
    } finally {
      clearDelegatedChildSessionBootstrap("ses_child")
      f.controller.forget("ses_child")
    }
  })

  test("preserves provider reset deadlines after a manual model switch", async () => {
    using clock = spyOn(Date, "now").mockReturnValue(1_000)
    const f = fixture({ agents: { [agent]: { ...chain, fallback_models: [...chain.fallback_models] } } })
    await f.recover(primary, { status: 429, retryAfterMs: 86_400_000 }, { userMessageID: "first" })
    await f.controller.restorePrimary({ sessionID: "ses_child", agent, model: copilot }, async () => {})
    const recovered = await f.recover(copilot, undefined, { userMessageID: "second" })
    f.controller.forget("ses_child")
    expect(recovered).toBe(true)
    expect(f.selected).toEqual([luna, luna])
  })
  test.each(["agent", "session-category", "agent-category", "agent-primary-category-fallbacks"] as const)(
    "uses the remaining %s suffix before the untried primary",
    async (source) => {
      // given
      using clock = spyOn(Date, "now").mockReturnValue(1_000)
      const config: OhMyOpenCodeConfig =
        source === "agent"
          ? { agents: { [agent]: { ...chain, fallback_models: [...chain.fallback_models] } } }
          : source === "agent-primary-category-fallbacks"
            ? {
                agents: { [agent]: { model: primary, category: "quick" } },
                categories: { quick: { fallback_models: [...chain.fallback_models] } },
              }
            : {
                agents: { [agent]: { category: "quick" } },
                categories: { quick: { ...chain, fallback_models: [...chain.fallback_models] } },
              }
      if (source === "session-category") SessionCategoryRegistry.register("ses_child", "quick")
      const f = fixture(config)

      // when
      const recovered = await f.recover(luna)
      const continued = await f.recover(copilot)
      const exhausted = await f.recover(primary)

      // then
      expect([recovered, continued, exhausted]).toEqual([true, true, false])
      expect(f.selected).toEqual([copilot, primary])
      f.controller.forget("ses_child")
    },
  )

  test("preserves fallback order when the session starts on its configured primary", async () => {
    // given
    using clock = spyOn(Date, "now").mockReturnValue(1_000)
    const f = fixture(
      { agents: { [agent]: { ...chain, fallback_models: [...chain.fallback_models] } } },
      { cooldown_seconds: 0 },
    )

    // when
    const recovered = await f.recover(primary)
    const continued = await f.recover(luna)
    const exhausted = await f.recover(copilot)

    // then
    expect([recovered, continued, exhausted]).toEqual([true, true, false])
    expect(f.selected).toEqual([luna, copilot])
    f.controller.forget("ses_child")
  })

  test.each([1, 10])("respects budget %i across the prefix and skips an unavailable active model by position", async (budget) => {
    const f = fixture(
      { agents: { [agent]: { fallback_models: [primary, luna, copilot, "openai/gpt-6-luna(high)"] } } },
      { cooldown_seconds: 0, max_fallback_attempts: budget },
    )
    try {
      await f.recover(luna, undefined, {
        variant: "low",
        isAvailable: ({ providerID }) => providerID !== "openai",
        userMessageID: "first",
      })
      await f.recover(copilot, undefined, { userMessageID: "first" })
      if (budget > 1) {
        await f.recover(primary, undefined, { userMessageID: "first" })
        await f.recover(primary, undefined, { userMessageID: "second" })
      }
      expect(f.selected).toEqual(budget === 1 ? [copilot] : [copilot, primary, luna])
    } finally {
      f.controller.forget("ses_child")
    }
  })

  test("does not return to an earlier filtered suffix entry after reaching the prefix", async () => {
    const last = "fixture/last"
    const f = fixture({ agents: { [agent]: { fallback_models: [primary, luna, copilot, last] } } })
    try {
      const isAvailable = ({ providerID }: { providerID: string }) => providerID !== "github-copilot"
      await f.recover(luna, undefined, { isAvailable })
      await f.recover(last, undefined, { isAvailable })
      const exhausted = await f.recover(primary)
      expect(exhausted).toBe(false)
      expect(f.selected).toEqual([last, primary])
    } finally {
      f.controller.forget("ses_child")
    }
  })

  test("continues after the failing model when another path moved the session back to an earlier chain entry", async () => {
    // given
    using clock = spyOn(Date, "now").mockReturnValue(1_000)
    const terra = "openai/gpt-6.1-terra"
    const neon = "meridian-agy/gemini-4-neon-medium"
    const sonnet = "anthropic/claude-sonnet-5-5"
    const f = fixture({ agents: { [agent]: { model: terra, fallback_models: [neon, sonnet] } } }, { max_fallback_attempts: 5 })
    const neonQuota = {
      name: "provider.rate-limit",
      data: {
        message: "rate_limit_error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h36m50s.",
        statusCode: 200,
        responseBody: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Individual quota reached.", retry_after: 60 } }),
      },
    }
    try {
      await f.recover(terra, { name: "provider.quota", data: { message: "Quota exhausted", statusCode: 429 } }, { userMessageID: "first" })
      await f.recover(neon, neonQuota, { userMessageID: "first" })

      // when
      const recovered = await f.recover(neon, neonQuota, { userMessageID: "first" })

      // then
      expect(recovered).toBe(true)
      expect(f.selected).toEqual([neon, sonnet, sonnet])
    } finally {
      f.controller.forget("ses_child")
    }
  })
})

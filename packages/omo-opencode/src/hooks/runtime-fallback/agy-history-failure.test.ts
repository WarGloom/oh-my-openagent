import { afterEach, describe, expect, test } from "bun:test"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import type { OhMyOpenCodeConfig, RuntimeFallbackConfig } from "../../config"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"
import { createRuntimeFallbackHook } from "./hook"
import type { RuntimeFallbackPluginInput } from "./types"

const AGY_MODEL = "meridian-agy/gemini-4-hydrogen-medium"

function meridianInvalidRequest(detail: string) {
  const message = `Invalid Antigravity stream: Error: ${detail}`
  return {
    type: "provider.invalid-request",
    message: `invalid_request_error: ${message}`,
    status: 200,
    response: { body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }) },
  }
}

const runtimeFallbackConfig: RuntimeFallbackConfig = {
  enabled: true,
  retry_on_errors: [429, 500, 502, 503, 504],
  max_fallback_attempts: 3,
  cooldown_seconds: 60,
  notify_on_fallback: false,
  restore_primary_after_cooldown: false,
}

function createPluginConfig(fallbackModels: string[] | undefined): OhMyOpenCodeConfig {
  return {
    git_master: { commit_footer: true, include_co_authored_by: true, git_env_prefix: "GIT_MASTER=1" },
    categories: { test: { fallback_models: fallbackModels } },
  }
}

async function failResumedSession(fallbackModels: string[] | undefined, error: unknown) {
  const promptCalls: Array<{ body?: { model?: { providerID?: string; modelID?: string } } }> = []
  const hook = createRuntimeFallbackHook(
    unsafeTestValue<RuntimeFallbackPluginInput>({
      client: {
        tui: { showToast: async () => ({}) },
        session: {
          messages: async () => ({ data: [{ info: { role: "user" }, parts: [{ type: "text", text: "continue" }] }] }),
          promptAsync: async (args: (typeof promptCalls)[number]) => {
            promptCalls.push(args)
            return {}
          },
          abort: async () => ({}),
        },
      },
      directory: "/test/dir",
    }),
    { config: runtimeFallbackConfig, pluginConfig: createPluginConfig(fallbackModels) },
  )
  const sessionID = "test-session-agy-history"
  SessionCategoryRegistry.register(sessionID, "test")
  await hook.event({ event: { type: "session.created", properties: { info: { id: sessionID, model: AGY_MODEL } } } })
  await hook.event({ event: { type: "session.error", properties: { sessionID, error } } })
  return promptCalls
}

describe("runtime-fallback Meridian Antigravity history failures", () => {
  afterEach(() => {
    SessionCategoryRegistry.clear()
    releaseAllPromptAsyncReservationsForTesting()
  })

  test.each([
    [
      "loading history with an ACTIVE execute step",
      "Antigravity attempted an action while loading history (step_type=tool, tool_name=execute, state=ACTIVE)",
    ],
    ["an unintended history acknowledgement", "Antigravity returned only a history acknowledgement"],
  ])("dispatches one prompt on the next configured model after %s", async (_name, detail) => {
    const promptCalls = await failResumedSession(["openai/gpt-5.4"], meridianInvalidRequest(detail))

    expect(promptCalls.map((call) => call.body?.model)).toEqual([{ providerID: "openai", modelID: "gpt-5.4" }])
  })

  test("dispatches nothing when the session has no configured fallback chain", async () => {
    const promptCalls = await failResumedSession(
      undefined,
      meridianInvalidRequest("Antigravity returned only a history acknowledgement"),
    )

    expect(promptCalls).toEqual([])
  })

  test("dispatches nothing for another Meridian invalid request", async () => {
    const promptCalls = await failResumedSession(["openai/gpt-5.4"], meridianInvalidRequest("Antigravity rejected the request payload"))

    expect(promptCalls).toEqual([])
  })
})

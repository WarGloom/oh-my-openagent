import { describe, expect, test } from "bun:test"

import { isProviderExhaustionFallbackEligible } from "./provider-exhaustion-fallback-policy"
import { isAntigravityHistoryFallbackError } from "./antigravity-history-fallback-policy"
import { shouldRetryError } from "./model-error-classifier"
import { classifyRuntimeFallbackError, isRuntimeFallbackRetryableError } from "./runtime-fallback-error-classifier"

const DEFAULT_RETRY_CODES = [429, 500, 502, 503, 504] as const

function meridianInvalidRequest(detail: string) {
  const message = `Invalid Antigravity stream: Error: ${detail}`
  return {
    type: "provider.invalid-request",
    message: `invalid_request_error: ${message}`,
    status: 200,
    response: { body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }) },
  }
}

const LOADING_HISTORY_ACTIVE_EXECUTE = meridianInvalidRequest(
  "Antigravity attempted an action while loading history (step_type=tool, tool_name=execute, state=ACTIVE)",
)
const UNINTENDED_ACKNOWLEDGEMENT = meridianInvalidRequest("Antigravity returned only a history acknowledgement")

describe("Meridian Antigravity history failures", () => {
  test.each([
    ["an action attempted while loading history with an ACTIVE execute step", LOADING_HISTORY_ACTIVE_EXECUTE],
    [
      "an action attempted while loading history with a completed step",
      meridianInvalidRequest("Antigravity attempted an action while loading history (step_type=tool, tool_name=bash, state=DONE)"),
    ],
    ["an unintended history acknowledgement", UNINTENDED_ACKNOWLEDGEMENT],
  ])("advances the fallback chain on %s", (_name, error) => {
    expect(isAntigravityHistoryFallbackError(error)).toBe(true)
    expect(isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)).toBe(true)
    expect(shouldRetryError({ name: error.type, message: error.message, statusCode: error.status })).toBe(true)
    expect(shouldRetryError({ message: error.message })).toBe(true)
  })

  test("keeps the provider quota policy and the runtime error type unchanged", () => {
    expect(isProviderExhaustionFallbackEligible(LOADING_HISTORY_ACTIVE_EXECUTE)).toBe(false)
    expect(classifyRuntimeFallbackError(LOADING_HISTORY_ACTIVE_EXECUTE)).toBeUndefined()
  })

  test.each([
    ["another Meridian invalid request", meridianInvalidRequest("Antigravity rejected the request payload")],
    [
      "an invalid request that names no Antigravity history failure",
      { type: "provider.invalid-request", message: "invalid_request_error: messages.0.content: text must not be empty", status: 400 },
    ],
    [
      "the acknowledgement text outside a Meridian invalid request",
      { name: "UnknownError", message: "Antigravity returned only a history acknowledgement" },
    ],
  ])("does not advance the fallback chain on %s", (_name, error) => {
    expect(isAntigravityHistoryFallbackError(error)).toBe(false)
    expect(isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)).toBe(false)
    expect(shouldRetryError({ name: "type" in error ? error.type : error.name, message: error.message })).toBe(false)
  })
})

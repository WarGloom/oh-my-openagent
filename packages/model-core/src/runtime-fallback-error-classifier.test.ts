import { describe, expect, test } from "bun:test"

import {
  classifyRuntimeFallbackError,
  extractRuntimeFallbackAutoRetrySignal,
  getRuntimeFallbackErrorMessage,
  getRuntimeFallbackStatusCode,
  isRuntimeFallbackRetryableError,
} from "./runtime-fallback-error-classifier"

const DEFAULT_RETRY_CODES = [429, 500, 502, 503, 504] as const

describe("runtime fallback error classifier", () => {
  test.each([
    (message: string) => ({ statusCode: 429, message }),
    (message: string) => ({ statusCode: 429, data: { message } }),
    (message: string) => ({ statusCode: 429, cause: new Error(message) }),
  ])("uses provider fields, not metadata, from serialized error messages", (wrap) => {
    for (const payload of [
      { error: { message: "Please retry" }, metadata: { note: "weekly limit" } },
      { metadata: { note: "usage limit" } },
    ]) {
      const error = wrap(JSON.stringify(payload))
      expect(classifyRuntimeFallbackError(error)).toBeUndefined()
      expect(isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)).toBe(true)
    }
    expect(classifyRuntimeFallbackError(wrap(JSON.stringify({ error: { code: "insufficient_quota" } })))).toBe("quota_exceeded")
    expect(classifyRuntimeFallbackError(wrap(JSON.stringify({ error: { message: "usage limit reached" } })))).toBe("quota_exceeded")
    const terminal = wrap(JSON.stringify({ error: { type: "terminal_quota_exhausted" } }))
    const context = wrap(JSON.stringify({ error: { message: "prompt is too long" } }))
    expect(classifyRuntimeFallbackError(terminal)).toBe("abort")
    expect(isRuntimeFallbackRetryableError(terminal, DEFAULT_RETRY_CODES)).toBe(false)
    expect(classifyRuntimeFallbackError(context)).toBe("context_overflow")
    expect(isRuntimeFallbackRetryableError(context, DEFAULT_RETRY_CODES)).toBe(false)
  })

  test.each([
    { name: "provider.rate-limit", statusCode: 429, message: "An error occurred while processing your request" },
    ...["usage limit", "weekly limit", "An error occurred while processing your request"].map((note) => ({
      name: "provider.rate-limit",
      statusCode: 429,
      responseBody: JSON.stringify({ error: { type: "rate_limit_error", message: "Please retry" }, metadata: { note } }),
    })),
  ])("keeps generic failures retryable without treating metadata as quota", (error) => {
    expect(classifyRuntimeFallbackError(error)).toBeUndefined()
    expect(isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)).toBe(true)
  })

  test("keeps a generic server failure retryable without a quota classification", () => {
    const error = { message: "An error occurred while processing your request" }
    expect(classifyRuntimeFallbackError(error)).toBeUndefined()
    expect(isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)).toBe(true)
  })

  test.each([
    { message: "request failed", responseBody: JSON.stringify({ error: { code: "insufficient_quota" } }) },
    { error: { code: "insufficient_quota" } },
  ])("recognizes quota evidence inside provider error fields", (error) => {
    expect(classifyRuntimeFallbackError(error)).toBe("quota_exceeded")
  })

  test.each([
    { retryAfter: 86_400, expected: "quota_exceeded" },
    { retryAfter: 901, expected: "quota_exceeded" },
    { retryAfter: 900, expected: undefined },
    { retryAfter: 30, expected: undefined },
  ])("classifies Claude Max reset window of $retryAfter seconds", ({ retryAfter, expected }) => {
    // given: the native adapter places the provider JSON in data.responseBody
    const error = {
      name: "provider.rate-limit",
      data: {
        statusCode: 429,
        message: "rate_limit_error: Claude Max rate limit reached. Wait a moment and try again.",
        responseBody: JSON.stringify({ type: "error", error: { type: "rate_limit_error", retry_after: retryAfter } }),
      },
    }
    // when / then
    expect(classifyRuntimeFallbackError(error)).toBe(expected)
  })

  test.each([{ responseHeaders: { "retry-after": "86400" } }, { retryAfterMs: 86_400_000 }])(
    "classifies long provider windows from header or host duration",
    (window) => {
      // given / when / then
      expect(classifyRuntimeFallbackError({ name: "provider.rate-limit", message: "slow down", ...window })).toBe(
        "quota_exceeded",
      )
      expect(
        classifyRuntimeFallbackError({
          name: "ValidationError",
          statusCode: 400,
          message: "invalid request",
          ...window,
        }),
      ).toBeUndefined()
    },
  )

  test("recognizes named content-filter errors without retrying validation messages about filtering", () => {
    const errors = [
      {
        name: "ContentFilterError",
        data: { message: "Blocked by the provider's content management policy." },
      },
      {
        error: {
          name: "content_filter_error",
          data: { message: "The provider refused this response." },
        },
      },
      {
        name: "ValidationError",
        statusCode: 400,
        message: "Invalid content filter configuration.",
      },
      {
        name: "ValidationError",
        data: {
          statusCode: 400,
          message: "Unsupported content_filter setting; ContentFilterError is not a valid request option.",
        },
      },
    ]

    expect(errors.map((error) => isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES))).toEqual([
      true,
      true,
      false,
      false,
    ])
  })

  test("retries exhausted account pools without retrying individual auth failures", () => {
    //#given
    const message = "All 3 account(s) failed (server errors or auth issues). Check account health with `codex-health`."
    const unrelatedMessages = [
      "Account authentication failed: invalid credentials",
      "Server errors or auth issues prevented authentication",
      `Documentation example: ${message}`,
      `"${message}"`,
    ]

    //#when
    const retryable = isRuntimeFallbackRetryableError({ message, status: message }, DEFAULT_RETRY_CODES)

    //#then
    expect(retryable).toBe(true)
    for (const unrelatedMessage of unrelatedMessages) {
      expect(isRuntimeFallbackRetryableError({ message: unrelatedMessage }, DEFAULT_RETRY_CODES)).toBe(false)
    }
  })

  test.each([
    "All 4 account(s) are rate-limited. Try again in 10s.",
    "All 4 account(s) are rate-limited. Try again in 1d 5h.",
  ])("does not infer quota exhaustion from account-pool throttling: %s", (message) => {
    //#given
    const error = { message, status: 429 }
    //#when
    const type = classifyRuntimeFallbackError(error)
    //#then
    expect(type).toBeUndefined()
    expect(isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)).toBe(true)
  })

  test("classifies representative Anthropic provider payloads without adapter state", () => {
    //#given
    const cases = [
      {
        label: "anthropic 429 rate limit",
        error: {
          name: "AI_APICallError",
          statusCode: 429,
          message: "Too Many Requests: rate limit reached for anthropic/claude-sonnet-4-6",
        },
        expectedType: undefined,
        expectedRetryable: true,
        expectedStatusCode: 429,
      },
      {
        label: "anthropic 503 service unavailable",
        error: {
          error: {
            name: "AI_APICallError",
            statusCode: 503,
            message: "Service Unavailable",
          },
        },
        expectedType: undefined,
        expectedRetryable: true,
        expectedStatusCode: 503,
      },
      {
        label: "anthropic quota exhaustion",
        error: {
          data: {
            error: {
              name: "QuotaExceededError",
              message: "Subscription quota exceeded. You can continue using free models.",
            },
          },
        },
        expectedType: "quota_exceeded",
        expectedRetryable: true,
        expectedStatusCode: undefined,
      },
      {
        label: "claude code session limit reset window",
        error: {
          name: "SessionRetry",
          message:
            "Claude Code returned an error result: You've hit your session limit · resets 2:30am (Asia/Jerusalem)",
        },
        expectedType: "quota_exceeded",
        expectedRetryable: true,
        expectedStatusCode: undefined,
      },
      {
        label: "github copilot pro plus five-hour session limit",
        error: {
          name: "SessionRetry",
          message:
            'Too Many Requests: {"error":{"message":"Sorry, you\'ve exceeded your 5 hour session limits.","code":"user_global_rate_limited:pro_plus"}}',
        },
        expectedType: "quota_exceeded",
        expectedRetryable: true,
        expectedStatusCode: undefined,
      },
      {
        label: "anthropic abort",
        error: {
          name: "MessageAbortedError",
          message: "The user aborted this request.",
        },
        expectedType: "abort",
        expectedRetryable: false,
        expectedStatusCode: undefined,
      },
      {
        label: "anthropic unrelated validation error",
        error: {
          name: "ValidationError",
          statusCode: 400,
          message: "Invalid request payload",
        },
        expectedType: undefined,
        expectedRetryable: false,
        expectedStatusCode: 400,
      },
    ] as const

    //#when
    const results = cases.map(({ error, ...metadata }) => ({
      ...metadata,
      actualType: classifyRuntimeFallbackError(error),
      actualRetryable: isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES),
      actualStatusCode: getRuntimeFallbackStatusCode(error, DEFAULT_RETRY_CODES),
    }))

    //#then
    for (const result of results) {
      expect(result.actualType, result.label).toBe(result.expectedType)
      expect(result.actualRetryable, result.label).toBe(result.expectedRetryable)
      expect(result.actualStatusCode, result.label).toBe(result.expectedStatusCode)
    }
  })

  test("preserves malformed provider payload classification behavior", () => {
    //#given
    const malformedPayloads = [
      null,
      undefined,
      { statusCode: "429", message: 429 },
      { data: { error: { name: 7, message: false } } },
      { data: { error: null }, error: "broken" },
    ]

    //#when
    const results = malformedPayloads.map((error) => ({
      message: getRuntimeFallbackErrorMessage(error),
      statusCode: getRuntimeFallbackStatusCode(error, DEFAULT_RETRY_CODES),
      type: classifyRuntimeFallbackError(error),
      retryable: isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES),
    }))

    //#then
    expect(results).toEqual([
      { message: "", statusCode: undefined, type: undefined, retryable: false },
      { message: "", statusCode: undefined, type: undefined, retryable: false },
      { message: '{"statuscode":"429","message":429}', statusCode: 429, type: undefined, retryable: true },
      {
        message: '{"data":{"error":{"name":7,"message":false}}}',
        statusCode: undefined,
        type: undefined,
        retryable: false,
      },
      { message: '{"data":{"error":null},"error":"broken"}', statusCode: undefined, type: undefined, retryable: false },
    ])
  })

  test("honors retryable AI SDK signals only for safe status codes", () => {
    //#given
    const cases = [
      {
        error: { error: { statusCode: 524, isRetryable: true, message: "Cloudflare timeout" } },
        expected: true,
      },
      {
        error: { error: { statusCode: 400, isRetryable: true, message: "Bad request" } },
        expected: false,
      },
      {
        error: { error: { isRetryable: true, message: "connection reset before response body arrived" } },
        expected: true,
      },
    ] as const

    //#when
    const retryable = cases.map(({ error }) => isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES))

    //#then
    expect(retryable).toEqual(cases.map(({ expected }) => expected))
  })

  test("treats free usage exceeded messages as retryable runtime fallback errors", () => {
    //#given
    const error = { message: "Free usage exceeded, subscribe to Go" }

    //#when
    const retryable = isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)
    const type = classifyRuntimeFallbackError(error)

    //#then
    expect(retryable).toBe(true)
    expect(type).toBeUndefined()
  })

  test("#given the Cursor provider's capacity_limit UnknownError #when classified #then it is retryable quota exhaustion", () => {
    // given
    const error = {
      name: "UnknownError",
      data: { message: "Cursor Run failed after 3 attempts: Cursor API error (code=capacity_limit)" },
    }

    // when
    const type = classifyRuntimeFallbackError(error)
    const retryable = isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)

    // then
    expect(type).toBe("quota_exceeded")
    expect(retryable).toBe(true)
  })

  test("#given Claude Code usage refusals streamed after HTTP 200 #when classified #then they are retryable quota exhaustion", () => {
    // given
    const messages = [
      "api_error: Claude Code returned an error result: You're out of usage credits. Switch to another model, or manage usage credits at https://claude.ai/settings/usage?from=cc_cli_limit_message, to continue.",
      "api_error: Claude Code returned an error result: You're out of extra usage \u00b7 resets 3pm",
      "api_error: Claude Code returned an error result: You've reached your Fable 5 limit. Switch to another model to continue.",
    ]
    const errors = messages.map((message) => ({
      name: "provider.internal",
      data: { message, statusCode: 200 },
    }))

    // when
    const types = errors.map((error) => classifyRuntimeFallbackError(error))
    const retryable = errors.map((error) => isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES))

    // then
    expect(types).toEqual(["quota_exceeded", "quota_exceeded", "quota_exceeded"])
    expect(retryable).toEqual([true, true, true])
  })

  test("#given a configured non-quota limit #when classified #then it is not quota exhaustion", () => {
    // given
    const error = { name: "provider.internal", data: { message: "You have reached your configured tool call depth limit", statusCode: 200 } }

    // when
    const type = classifyRuntimeFallbackError(error)

    // then
    expect(type).toBeUndefined()
  })

  test("#given a rejected credential #when classified #then runtime fallback moves to the next model", () => {
    // given
    const errors = [
      { name: "provider.auth", type: "provider.auth", status: 401, message: "authentication_error: Claude authentication expired or invalid. Run 'claude login' in your terminal to re-authenticate, then restart the proxy." },
      { name: "APIError", data: { statusCode: 401, message: "invalid x-api-key" } },
      { name: "provider.internal", status: 200, message: "api_error: Claude Code returned an error result: Failed to authenticate. API Error: 401" },
    ]

    // when
    const retryable = errors.map((error) => isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES))

    // then
    expect(retryable).toEqual([true, true, true])
  })

  test("#given a permission or validation error #when classified #then it is not treated as a credential failure", () => {
    // given
    const error = { name: "APIError", data: { statusCode: 403, message: "permission_error: this tool is not allowed" } }

    // when
    const retryable = isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)

    // then
    expect(retryable).toBe(false)
  })

  test("leaves OpenCode context overflow to native compaction", () => {
    //#given
    const errors = [
      {
        name: "ContextOverflowError",
        data: {
          message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
          responseBody:
            '{"error":{"message":"Your input exceeds the context window of this model. Please adjust your input and try again.","type":"invalid_request_error","code":"context_too_large"}}',
        },
      },
      {
        name: "ContextLengthError",
        message: "context_length_exceeded: prompt is too long for this model",
      },
    ]

    //#when
    const results = errors.map((error) => ({
      type: classifyRuntimeFallbackError(error),
      retryable: isRuntimeFallbackRetryableError(error, [400, ...DEFAULT_RETRY_CODES]),
    }))

    //#then
    expect(results).toEqual(errors.map(() => ({ type: "context_overflow", retryable: false })))
  })

  test("extracts provider auto-retry signals from status summary or details", () => {
    //#given
    const retryInfo = {
      summary: "All credentials for model claude-opus-4-7 are cooling down [retrying in 7m 56s attempt #1]",
    }

    //#when
    const signal = extractRuntimeFallbackAutoRetrySignal(retryInfo)

    //#then
    expect(signal).toEqual({ signal: retryInfo.summary })
  })

  test("#given terminal quota in data detail #when classified #then aborts without retry", () => {
    // given
    const error = {
      data: {
        detail: {
          error: {
            type: "terminal_quota_exhausted",
          },
        },
      },
    }

    // when
    const type = classifyRuntimeFallbackError(error)
    const retryable = isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)

    // then
    expect(type).toBe("abort")
    expect(retryable).toBe(false)
  })

  test("#given a ModelNotFoundError terminal quota wrapper #when classified #then aborts without retry", () => {
    // given
    const error = {
      name: "ModelNotFoundError",
      message: "Terminal quota exceeded for the requested model",
    }

    // when
    const type = classifyRuntimeFallbackError(error)
    const retryable = isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)

    // then
    expect(type).toBe("abort")
    expect(retryable).toBe(false)
  })

  test.each(["non-terminal quota exceeded", "non-terminal billing limit reached"])(
    "#given %s #when classified #then remains retryable",
    (message) => {
      // given
      const error = {
        name: "QuotaExceededError",
        message,
      }

      // when
      const type = classifyRuntimeFallbackError(error)
      const retryable = isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)

      // then
      expect(type).toBe("quota_exceeded")
      expect(retryable).toBe(true)
    },
  )

  test("#given a throwing detail getter #when classified #then property access failure is conservative", () => {
    // given
    const error = {
      message: "Invalid request payload",
      get detail(): unknown {
        throw new Error("detail getter failed")
      },
    }

    // when / then
    expect(() => classifyRuntimeFallbackError(error)).not.toThrow()
    expect(classifyRuntimeFallbackError(error)).toBeUndefined()
    expect(isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)).toBe(false)
  })

  test("#given a root Proxy with a throwing get trap #when classified #then shared property access is conservative", () => {
    // given
    const error = new Proxy(
      {},
      {
        get(): never {
          throw new Error("root get trap failed")
        },
      },
    )

    // when / then
    expect(() => classifyRuntimeFallbackError(error)).not.toThrow()
    expect(() => isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)).not.toThrow()
    expect(classifyRuntimeFallbackError(error)).toBeUndefined()
    expect(isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES)).toBe(false)
  })

  test("classifies terminal_quota_exhausted detail as abort (non-retryable)", () => {
    const cases = [
      {
        label: "structured terminal_quota_exhausted detail with standard message",
        error: {
          detail: {
            error: {
              type: "terminal_quota_exhausted",
              message: "Terminal quota or billing limit reached for the requested LiteLLM model handle.",
              model: "big-pickle",
              upstream_error: "insufficient balance on z.ai account",
            },
          },
        },
        expectedType: "abort",
        expectedRetryable: false,
      },
      {
        label: "structured terminal_quota_exhausted detail taking precedence over ModelNotFoundError wrapper",
        error: {
          name: "ModelNotFoundError",
          detail: {
            error: {
              type: "terminal_quota_exhausted",
              message: "Model not found due to exhausted account quota",
            },
          },
        },
        expectedType: "abort",
        expectedRetryable: false,
      },
      {
        label: "structured terminal_quota_exhausted detail with arbitrary message (e.g. Account locked)",
        error: {
          detail: {
            error: {
              type: "terminal_quota_exhausted",
              message: "Account locked",
            },
          },
        },
        expectedType: "abort",
        expectedRetryable: false,
      },
      {
        label: "explicit terminal quota message inside quota error payload",
        error: {
          name: "QuotaExceededError",
          message: "Terminal quota reached for provider model",
        },
        expectedType: "abort",
        expectedRetryable: false,
      },
      {
        label: "soft billing limit message without explicit terminal marker (treats as retryable quota_exceeded)",
        error: {
          name: "BillingError",
          message: "Billing limit reached for this month, resets tomorrow",
        },
        expectedType: "quota_exceeded",
        expectedRetryable: true,
      },
    ] as const

    for (const c of cases) {
      const type = classifyRuntimeFallbackError(c.error)
      const retryable = isRuntimeFallbackRetryableError(c.error, [429, 500, 502, 503, 504])

      expect(type, c.label).toBe(c.expectedType)
      expect(retryable, c.label).toBe(c.expectedRetryable)
    }
  })

  test("extracts provider reset-window auto-retry signals", () => {
    //#given
    const retryInfo = {
      status: "Claude Code returned an error result: You've hit your limit · resets 10pm (Asia/Jerusalem)",
    }

    //#when
    const signal = extractRuntimeFallbackAutoRetrySignal(retryInfo)

    //#then
    expect(signal).toEqual({ signal: retryInfo.status })
  })

  test("extracts provider session-limit reset-window auto-retry signals", () => {
    //#given
    const retryInfo = {
      status: "Claude Code returned an error result: You've hit your session limit · resets 2:30am (Asia/Jerusalem)",
    }

    //#when
    const signal = extractRuntimeFallbackAutoRetrySignal(retryInfo)

    //#then
    expect(signal).toEqual({ signal: retryInfo.status })
  })

  test("treats status 200 SSE provider timeouts as retryable without retrying 400 refusals or client TimeoutError", () => {
    //#given
    const retryableCases = [
      { name: "provider.internal", data: { statusCode: 200, message: "api_error: Antigravity model phase timed out" } },
      {
        name: "provider.internal",
        data: {
          statusCode: 200,
          message: "stream failed",
          responseBody: '{"type":"error","error":{"type":"timeout_error","message":"Upstream request timed out"}}',
        },
      },
    ]
    const nonRetryableCases = [
      { name: "provider.invalid-request", data: { statusCode: 400, message: "invalid_request_error: request blocked by safeguard policy" } },
      { name: "provider.invalid-request", data: { statusCode: 400, message: "invalid_request_error: tool call timed out" } },
      { name: "TimeoutError", data: { message: "The operation timed out" } },
    ]

    //#when / #then
    expect(retryableCases.map((error) => isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES))).toEqual([
      true,
      true,
    ])
    expect(nonRetryableCases.map((error) => isRuntimeFallbackRetryableError(error, DEFAULT_RETRY_CODES))).toEqual([
      false,
      false,
      false,
    ])
  })
})

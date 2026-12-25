export {
  extractRuntimeFallbackAutoRetrySignal,
  type RuntimeFallbackAutoRetrySignal,
} from "./runtime-fallback-auto-retry-signal"
export { RUNTIME_FALLBACK_RETRYABLE_ERROR_PATTERNS } from "./runtime-fallback-retryable-patterns"
export {
  getRuntimeFallbackErrorMessage,
  getRuntimeFallbackErrorName,
  getRuntimeFallbackRetryableSignal,
  getRuntimeFallbackStatusCode,
} from "./runtime-fallback-error-shape"

import { isAntigravityHistoryFallbackError } from "./antigravity-history-fallback-policy"
import {
  getRuntimeFallbackErrorEvidence,
  getRuntimeFallbackErrorMessage,
  getRuntimeFallbackErrorName,
  getRuntimeFallbackRetryAfterMs,
  getRuntimeFallbackRetryableSignal,
  getRuntimeFallbackStatusCode,
} from "./runtime-fallback-error-shape"
import { RUNTIME_FALLBACK_RETRYABLE_ERROR_PATTERNS } from "./runtime-fallback-retryable-patterns"

export type RuntimeFallbackErrorType =
  "missing_api_key" | "invalid_api_key" | "model_not_found" | "context_overflow" | "quota_exceeded" | "abort"

export interface RuntimeFallbackRetryOptions {
  onUnsafeRetryableSignalRejected?: (details: {
    readonly statusCode: number
    readonly retryOnErrors: readonly number[]
  }) => void
}

type UnknownRecord = Readonly<Record<string, unknown>>

function isStatusCodeRetrySafe(code: number, retryOnErrors: readonly number[]): boolean {
  return retryOnErrors.includes(code) || (code >= 500 && code < 600) || code === 408 || code === 425 || code === 429
}

function isLocalizedQuotaExhaustionMessage(message: string): boolean {
  return (
    (/预扣费额度失败/i.test(message) && /用户剩余额度/i.test(message)) ||
    (/用户剩余额度/i.test(message) && /需要预扣费额度/i.test(message))
  )
}

function isUnknownRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null
}

function getUnknownProperty(value: unknown, key: string): unknown {
  if (!isUnknownRecord(value)) return undefined
  try {
    return value[key]
  } catch (cause) {
    // Unknown inputs may use hostile Proxy traps, so property-read failures cannot escape this boundary.
    if (!(cause instanceof Error)) {
      void cause
    }
    return undefined
  }
}

function getDetailErrorType(error: unknown): string | undefined {
  const data = getUnknownProperty(error, "data")
  const detail = getUnknownProperty(error, "detail") ?? getUnknownProperty(data, "detail") ?? error
  const detailError = getUnknownProperty(detail, "error") ?? detail
  const type = getUnknownProperty(detailError, "type") ?? getUnknownProperty(detail, "type")
  return typeof type === "string" ? type.toLowerCase() : undefined
}

function isTerminalQuotaMessage(message: string): boolean {
  if (/\bnon[-\s]+terminal\s+quota\b/i.test(message) || /\bnon[-\s]+terminal\s+billing\s+limit\b/i.test(message)) {
    return false
  }
  return (
    /\bterminal\s+quota\b/i.test(message) ||
    /\bterminal\s+billing\s+limit\b/i.test(message) ||
    /\bhard\s+billing\s+limit\b/i.test(message)
  )
}

/** A quota the provider marks as permanent: no reset, so no fallback retry either. */
export function isTerminalQuotaError(error: unknown): boolean {
  return (
    getDetailErrorType(error) === "terminal_quota_exhausted" ||
    isTerminalQuotaMessage(getRuntimeFallbackErrorEvidence(error).replace(/_/g, " "))
  )
}

function hasProviderResetWindowSignal(message: string): boolean {
  return (
    message.includes("resets") &&
    (message.includes("hit your limit") ||
      message.includes("hit your session limit") ||
      message.includes("reached your limit") ||
      message.includes("reached your session limit"))
  )
}

export function classifyRuntimeFallbackError(error: unknown): RuntimeFallbackErrorType | undefined {
  if (isTerminalQuotaError(error)) {
    return "abort"
  }

  const message = getRuntimeFallbackErrorEvidence(error)

  const errorName = getRuntimeFallbackErrorName(error)?.toLowerCase().replace(/[_-]/g, "")

  if (errorName?.includes("messageabortederror") || errorName?.includes("aborterror")) {
    return "abort"
  }

  if (errorName === "contextoverflowerror") {
    return "context_overflow"
  }

  if (
    errorName?.includes("ailoadapikeyerror") ||
    errorName?.includes("loadapi") ||
    (/api.?key.?is.?missing/i.test(message) && /environment variable/i.test(message))
  ) {
    return "missing_api_key"
  }

  if (/api.?key/i.test(message) && /must be a string/i.test(message)) {
    return "invalid_api_key"
  }

  if (
    errorName?.includes("providermodelnotfounderror") ||
    errorName?.includes("modelnotfounderror") ||
    (errorName?.includes("unknownerror") && /model\s+not\s+found/i.test(message))
  ) {
    return "model_not_found"
  }

  if (
    errorName?.includes("contextoverflow") ||
    errorName?.includes("contextlength") ||
    /context.?length.?exceeded/i.test(message) ||
    /context.?overflow/i.test(message) ||
    /input.?exceeds.?context.?window/i.test(message) ||
    /exceeds.?the.?context.?window/i.test(message) ||
    /prompt.?is.?too.?long/i.test(message)
  ) {
    return "context_overflow"
  }

  if (
    errorName?.includes("quotaexceeded") ||
    ((getRuntimeFallbackRetryAfterMs(error) ?? 0) > 15 * 60 * 1000 &&
      (getRuntimeFallbackStatusCode(error) === 429 ||
        errorName?.includes("ratelimit") ||
        /rate.?limit|too many requests/i.test(message))) ||
    errorName?.includes("insufficientquota") ||
    errorName?.includes("billingerror") ||
    errorName?.includes("resourceexhausted") ||
    errorName?.includes("insufficientcredits") ||
    errorName?.includes("usagelimit") ||
    /quota.?exceeded/i.test(message) ||
    /exceeded.*quota/i.test(message) ||
    /quota\b.*\breset/i.test(message) ||
    /usage\s*quota/i.test(message) ||
    /subscription.?(?:quota|limit)/i.test(message) ||
    /insufficient.?(?:quota|balance|funds?|credits?)/i.test(message) ||
    /credits?\s+exhausted/i.test(message) ||
    /\b(?:session|weekly|monthly|daily|hourly|\d+[-\s]hour|plan|call)\s+limit\b/i.test(message) ||
    /\bhit\s+your\b[^.]*\blimit\b/i.test(message) ||
    /\bin\s+arrears\b/i.test(message) ||
    /\brecharge\s+and\s+try\b/i.test(message) ||
    /billing.?(?:hard.?)?limit/i.test(message) ||
    /monthly.?spend.?limit/i.test(message) ||
    /spend.?limit/i.test(message) ||
    /exhausted\s+your\s+capacity/i.test(message) ||
    /resource.?exhausted/i.test(message) ||
    /\bcapacity_limit\b/i.test(message) ||
    /out\s+of\s+(?:usage\s+)?credits?/i.test(message) ||
    /out\s+of\s+extra\s+usage\b/i.test(message) ||
    /payment.?required/i.test(message) ||
    /usage\s+limit/i.test(message) ||
    /weekly.?rate.?limit/i.test(message) ||
    /exceeded\s+your\s+\d+\s*hour\s+session\s+limits?/i.test(message) ||
    /user_weekly_rate_limited/i.test(message) ||
    /user_global_rate_limited(?::[a-z0-9_+-]+)?/i.test(message) ||
    /hit\s+your\s+limit/i.test(message) ||
    /reached\s+your\s+limit/i.test(message) ||
    /reached\s+your\s+(?:claude\s+)?(?:fable|mythos|opus|sonnet|haiku)(?:\s+\d+(?:\.\d+)*)?\s+limit\b/i.test(message) ||
    /credit\s+balance.*too\s+low/i.test(message) ||
    /limit\s+exhausted/i.test(message) ||
    /使用上限/.test(message) ||
    /用量上限/.test(message) ||
    /达到.*限制/.test(message) ||
    /额度.*不足/.test(message) ||
    /余额.*不足/.test(message) ||
    /已耗尽/.test(message) ||
    isLocalizedQuotaExhaustionMessage(message) ||
    hasProviderResetWindowSignal(message)
  ) {
    return "quota_exceeded"
  }

  return undefined
}

export function isRuntimeFallbackRetryableError(
  error: unknown,
  retryOnErrors: readonly number[],
  options: RuntimeFallbackRetryOptions = {},
): boolean {
  const statusCode = getRuntimeFallbackStatusCode(error, retryOnErrors)
  const message = getRuntimeFallbackErrorMessage(error)
  const errorType = classifyRuntimeFallbackError(error)

  // OpenCode starts native compaction for this error; fallback would abort that compaction on its timeout.
  if (errorType === "abort" || errorType === "context_overflow") return false

  if (getRuntimeFallbackErrorName(error)?.toLowerCase().replace(/[_-]/g, "") === "contentfiltererror") {
    return true
  }

  if (errorType === "missing_api_key" || errorType === "model_not_found" || errorType === "quota_exceeded") {
    return true
  }

  if (isAntigravityHistoryFallbackError(error)) {
    return true
  }

  // A rejected credential (expired OAuth, revoked or invalid key) does not heal by retrying the same
  // model, but the next model in the chain may use another provider or account.
  if (isRuntimeFallbackAuthError(error, statusCode, message)) {
    return true
  }

  if (isRuntimeFallbackProviderTimeoutError(error, statusCode)) {
    return true
  }

  if (statusCode && retryOnErrors.includes(statusCode)) {
    return true
  }

  const retryableSignal = getRuntimeFallbackRetryableSignal(error)
  if (retryableSignal === true) {
    if (statusCode === undefined || isStatusCodeRetrySafe(statusCode, retryOnErrors)) {
      return true
    }

    options.onUnsafeRetryableSignalRejected?.({ statusCode, retryOnErrors })
  }

  return message.includes("an error occurred while processing your request") ||
    RUNTIME_FALLBACK_RETRYABLE_ERROR_PATTERNS.some((pattern) => pattern.test(message))
}

const AUTH_ERROR_PATTERNS = [
  /\bauthentication_error\b/i,
  /invalid x-api-key/i,
  /failed to authenticate/i,
  /oauth (?:access )?token has expired/i,
  /\bunauthorized\b/i,
] as const

function isRuntimeFallbackAuthError(error: unknown, statusCode: number | undefined, message: string): boolean {
  if (statusCode === 401) return true
  const name = getRuntimeFallbackErrorName(error)?.toLowerCase()
  if (name === "provider.auth" || name === "providerautherror" || name === "authenticationerror") return true
  return AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(message))
}

const PROVIDER_TIMEOUT_PATTERNS = [/\btimed\s+out\b/i, /\btimeout_error\b/i] as const

function isRuntimeFallbackProviderTimeoutError(error: unknown, statusCode: number | undefined): boolean {
  if (statusCode !== undefined && statusCode !== 200 && statusCode !== 408 && !(statusCode >= 500 && statusCode < 600)) {
    return false
  }
  const name = getRuntimeFallbackErrorName(error)?.toLowerCase()
  if (name === "timeouterror") return false
  if (name === "timeout_error") return true
  const evidence = getRuntimeFallbackErrorEvidence(error)
  return PROVIDER_TIMEOUT_PATTERNS.some((pattern) => pattern.test(evidence))
}

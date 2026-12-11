import type { FallbackEntry } from "./model-requirements"
import type { ProviderCache } from "./provider-cache"
import * as connectedProvidersCache from "./connected-providers-cache"
import { isAntigravityHistoryFallbackError } from "./antigravity-history-fallback-policy"
import { classifyRuntimeFallbackError, isTerminalQuotaError } from "./runtime-fallback-error-classifier"

/**
 * Error names that indicate a retryable model error.
 * These errors halt execution and should trigger fallback retry.
 */
const RETRYABLE_ERROR_NAMES = new Set([
  "providermodelnotfounderror",
  "ratelimiterror",
  "modelunavailableerror",
  "providerconnectionerror",
  "authenticationerror",
  "contextoverflowerror",
  "contextlengtherror",
  "timeout_error",
])

/**
 * Error names that should NOT trigger retry.
 * These errors are typically user-induced or fixable without switching models.
 */
const NON_RETRYABLE_ERROR_NAMES = new Set([
  "messageabortederror",
  "permissiondeniederror",
  "timeouterror",
  "validationerror",
  "syntaxerror",
  "usererror",
])

/**
 * Message patterns that indicate a retryable error even without a known error name.
 */
const RETRYABLE_MESSAGE_PATTERNS = [
  "rate_limit",
  "rate limit",
  "usage_limit_reached",
  "usage limit has been reached",
  "quota",
  "all credentials for model",
  "cooling down",
  "exhausted your capacity",
  "not found",
  "unavailable",
  "insufficient",
  "too many requests",
  "over limit",
  "overloaded",
  "bad gateway",
  "bad request",
  "unknown provider",
  "provider not found",
  "model_not_supported",
  "model not supported",
  "model is not supported",
  "context_length_exceeded",
  "context length exceeded",
  "context overflow",
  "input exceeds context window",
  "exceeds the context window",
  "prompt is too long",
  "connection error",
  "network error",
  "timeout",
  "timed out",
  "service unavailable",
  "internal_server_error",
  "free usage",
  "usage exceeded",
  "credit",
  "balance",
  "temporarily unavailable",
  "try again",
  "请稍后重试",
  "503",
  "502",
  "504",
  "429",
  "529",
  "selected provider is forbidden",
  "provider is forbidden",
  "authentication or provider authorization failed",
  "provider authorization failed",
  // Chinese retryable patterns (Zhipu, etc.)
  "频率限制", // "rate limit"
  "请求过于频繁", // "too many requests"
  "暂时不可用", // "temporarily unavailable"
  "服务不可用", // "service unavailable"
  "server_error",
  "an error occurred while processing",
  "upstream request failed",
  // Every account in a multi-auth pool failed (opencode codex multi-auth); another provider may still serve.
  "account(s) failed (server errors or auth issues)",
  // Proxy idle-stall guard (Meridian): the upstream stopped sending mid-turn.
  "upstream stalled",
  // Meridian proxy-load transients (503 overloaded_error and the shared-session publish race).
  // Without them a background task fails as soon as the provider auto-retry is exhausted.
  "session bookkeeping is saturated",
  "shared session mapping changed before publication",
  // An authentication failure is fixed by another provider, never by retrying this one; the typed
  // form is "authenticationerror" above, these are the same failure reported as a generic API error
  // by bridges such as a Claude Code OAuth lane (#9320). A bare "401 Unauthorized" stays excluded.
  "failed to authenticate",
  "authentication failed",
  "oauth session expired",
]

const AUTO_RETRY_GATE_PATTERNS = [
  "rate limit",
  "cooling down",
  "credentials for model",
  "hit your limit",
  "usage limit",
  "limit reached",
]

const PROVIDER_LIMIT_RESET_PATTERNS = [
  "hit your limit",
  "hit your session limit",
  "reached your limit",
  "reached your session limit",
]

function hasProviderAutoRetrySignal(message: string): boolean {
  if (!message.includes("retrying in")) {
    return false
  }
  return AUTO_RETRY_GATE_PATTERNS.some((pattern) => message.includes(pattern))
}

function hasProviderResetWindowSignal(message: string): boolean {
  if (!message.includes("resets")) {
    return false
  }
  return PROVIDER_LIMIT_RESET_PATTERNS.some((pattern) => message.includes(pattern))
}

export interface ErrorInfo {
  name?: string
  message?: string
  /** HTTP status code from the provider response (e.g., 429 for rate limit) */
  statusCode?: number
  isRetryable?: boolean
}

/**
 * Determines if an error is a retryable model error.
 * Returns true if it's a known retryable type OR matches retryable message patterns.
 */
export function isRetryableModelError(error: ErrorInfo): boolean {
  const errorNameLower = error.name?.toLowerCase()
  if (errorNameLower !== undefined && NON_RETRYABLE_ERROR_NAMES.has(errorNameLower)) {
    return false
  }

  // One vocabulary for both classifiers: a usage, quota, or billing limit moves the chain to the next
  // model; only a quota the provider marks as terminal stops it.
  if (isTerminalQuotaError(error)) {
    return false
  }
  if (classifyRuntimeFallbackError(error) === "quota_exceeded") {
    return true
  }
  if (isAntigravityHistoryFallbackError(error)) {
    return true
  }

  if (errorNameLower !== undefined && RETRYABLE_ERROR_NAMES.has(errorNameLower)) {
    return true
  }

  const msg = error.message?.toLowerCase() ?? ""

  if (
    error.name?.toLowerCase() === "sessionretry" &&
    msg ===
      "claude authentication expired or invalid. run 'claude login' in your terminal to re-authenticate, then restart the proxy."
  ) {
    return true
  }

  if (hasProviderAutoRetrySignal(msg) || hasProviderResetWindowSignal(msg)) {
    return true
  }

  if (error.isRetryable === true) {
    return error.statusCode !== 401 && error.statusCode !== 403
  }

  // HTTP status code check: catches rate-limit errors regardless of message format/language.
  // Uses the same codes as runtime-fallback config (400 excluded as it is a permanent client error).
  if (
    error.statusCode != null &&
    (error.statusCode === 429 || error.statusCode === 503 || error.statusCode === 504 || error.statusCode === 529)
  ) {
    return true
  }

  return RETRYABLE_MESSAGE_PATTERNS.some((pattern) => msg.includes(pattern))
}

/**
 * Determines if an error should trigger a fallback retry.
 * Returns true for errors that halt execution.
 */
export function shouldRetryError(error: ErrorInfo): boolean {
  return isRetryableModelError(error)
}

/**
 * Gets the next fallback model from the chain based on attempt count.
 * Returns undefined if all fallbacks have been exhausted.
 */
export function getNextFallback(fallbackChain: FallbackEntry[], attemptCount: number): FallbackEntry | undefined {
  return fallbackChain[attemptCount]
}

/**
 * Checks if there are more fallbacks available after the current attempt.
 */
export function hasMoreFallbacks(fallbackChain: FallbackEntry[], attemptCount: number): boolean {
  return attemptCount < fallbackChain.length
}

/**
 * Selects the best provider for a fallback entry.
 * Priority:
 * 1) First connected provider in the entry's provider preference order
 * 2) Preferred provider when connected (and entry providers are unavailable)
 * 3) First provider listed in the fallback entry
 */
export function selectFallbackProvider(providers: string[], preferredProviderID?: string): string {
  return selectFallbackProviderWithCache(providers, connectedProvidersCache, preferredProviderID)
}

export function selectFallbackProviderWithCache(
  providers: string[],
  providerCache: ProviderCache,
  preferredProviderID?: string,
): string {
  const connectedProviders = providerCache.readConnectedProvidersCache()
  if (connectedProviders) {
    const connectedSet = new Set(connectedProviders.map((p) => p.toLowerCase()))

    for (const provider of providers) {
      if (connectedSet.has(provider.toLowerCase())) {
        return provider
      }
    }

    if (preferredProviderID && connectedSet.has(preferredProviderID.toLowerCase())) {
      return preferredProviderID
    }
  }

  return providers[0] || preferredProviderID || "opencode"
}

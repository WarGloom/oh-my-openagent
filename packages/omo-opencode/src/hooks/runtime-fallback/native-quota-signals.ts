import parseDuration from "parse-duration"
import { getRuntimeFallbackErrorEvidence, getRuntimeFallbackRetryAfterMs } from "@oh-my-opencode/model-core"

type QuotaResponse = {
  readonly connectionKey?: string
  readonly model: { readonly providerID: string; readonly id: string }
  readonly request: Request
  readonly response: Response
}

const OPENAI_COUNTERS = ["requests", "tokens", "project-tokens"] as const
const DURATION = /^(?:\d+(?:\.\d+)?(?:ms|us|µs|ns|h|m|s))+$/
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i

const RESETS_IN = /\bresets in ((?:\d+(?:\.\d+)?\s*[dhms]\s*)+)/
const ANTIGRAVITY_QUOTA = /\bindividual quota reached\b/

/** A quota can return before its stated reset, so a refusal is trusted only this long before the model is tried again. */
const RECHECK_MS = 30 * 60 * 1000

type QuotaResets = Map<string, Map<string, number>>

/** How long a refusal blocks its model: the provider's reset, at most RECHECK_MS. The message wins over a shorter Retry-After. */
export function quotaResetMs(error: unknown): number | undefined {
  const retryAfter = getRuntimeFallbackRetryAfterMs(error)
  const stated = RESETS_IN.exec(getRuntimeFallbackErrorEvidence(error))?.[1]
  const statedMs = stated === undefined ? null : parseDuration(stated)
  const resetMs = statedMs === null ? retryAfter : Math.max(retryAfter ?? 0, statedMs)
  return resetMs === undefined ? undefined : Math.min(resetMs, RECHECK_MS)
}

/**
 * The models that share the failed model's quota. Antigravity counts one quota for its Gemini models and one for its
 * Claude and GPT models; no other provider's scope is known, so only the failed model is included.
 */
export function modelsSharingQuota(
  error: unknown,
  failedModel: string,
  models: ReadonlyArray<{ readonly providerID: string; readonly modelID: string }>,
): string[] {
  if (!ANTIGRAVITY_QUOTA.test(getRuntimeFallbackErrorEvidence(error))) return [failedModel]
  const provider = failedModel.slice(0, failedModel.indexOf("/"))
  const isGemini = (model: string) => model.startsWith(`${provider}/gemini-`)
  const siblings = models
    .filter((model) => model.providerID === provider)
    .map((model) => `${provider}/${model.modelID}`)
    .filter((model) => isGemini(model) === isGemini(failedModel))
  return [...new Set([failedModel, ...siblings])]
}

function remember(resets: QuotaResets, connectionKey: string, model: string, reset: number): void {
  const connection = resets.get(connectionKey) ?? new Map<string, number>()
  connection.set(model, Math.max(connection.get(model) ?? 0, reset))
  resets.set(connectionKey, connection)
}

function activeResets(resets: QuotaResets, connectionKey: string): ReadonlyMap<string, number> {
  const now = Date.now()
  const connection = resets.get(connectionKey)
  if (!connection) return new Map()
  for (const [model, reset] of connection) if (reset <= now) connection.delete(model)
  if (connection.size === 0) resets.delete(connectionKey)
  return connection
}

/** `exhausted` holds quotas that failed a request; it outlives this instance, so `clear` leaves it alone. */
export function createNativeQuotaSignals(exhausted: QuotaResets = new Map()) {
  const resets: QuotaResets = new Map()
  return {
    exhaust(connectionKey: string, models: readonly string[], reset: number): void {
      for (const model of models) remember(exhausted, connectionKey, model, reset)
    },
    exhaustedUntil(connectionKey: string, model: string): number | undefined {
      return activeResets(exhausted, connectionKey).get(model)
    },
    observe(event: QuotaResponse): void {
      if (!event.connectionKey || !event.response.ok) return
      const headers = event.response.headers
      if ([...headers.keys()].some((name) => name.startsWith("x-codex-"))) return
      const url = new URL(event.request.url)
      const now = Date.now()
      let reset: number | undefined
      if (event.model.providerID === "openai" && url.origin === "https://api.openai.com") {
        for (const counter of OPENAI_COUNTERS) {
          const remaining = headers.get(`x-ratelimit-remaining-${counter}`)
          const raw = headers.get(`x-ratelimit-reset-${counter}`)
          if (remaining?.trim() !== "0" || !raw || !DURATION.test(raw)) continue
          const duration = parseDuration(raw)
          if (duration !== null && Number.isFinite(duration) && duration > 0) {
            const candidate = now + duration
            if (Number.isSafeInteger(candidate) && candidate > now) reset = Math.max(reset ?? 0, candidate)
          }
        }
      } else if (event.model.providerID === "anthropic" && url.origin === "https://api.anthropic.com") {
        const raw = headers.get("anthropic-ratelimit-requests-reset")
        if (headers.get("anthropic-ratelimit-requests-remaining")?.trim() === "0" && raw && RFC3339.test(raw)) {
          const candidate = Date.parse(raw)
          if (Number.isSafeInteger(candidate) && candidate > now) reset = candidate
        }
      }
      if (reset === undefined) return
      remember(resets, event.connectionKey, `${event.model.providerID}/${event.model.id}`, reset)
    },
    unavailable(connectionKey: string): ReadonlySet<string> {
      return new Set([
        ...activeResets(resets, connectionKey).keys(),
        ...activeResets(exhausted, connectionKey).keys(),
      ])
    },
    clear(): void {
      resets.clear()
    },
  }
}

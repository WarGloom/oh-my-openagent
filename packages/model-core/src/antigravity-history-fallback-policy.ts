import { getRuntimeFallbackErrorEvidence } from "./runtime-fallback-error-shape"

const MERIDIAN_INVALID_REQUEST_MARKERS = ["invalid_request_error", "invalid antigravity stream"] as const
const ANTIGRAVITY_HISTORY_FAILURES = [
  "antigravity attempted an action while loading history",
  "antigravity returned only a history acknowledgement",
] as const

export function isAntigravityHistoryFallbackError(error: unknown): boolean {
  const evidence = getRuntimeFallbackErrorEvidence(error)
  return (
    MERIDIAN_INVALID_REQUEST_MARKERS.some((marker) => evidence.includes(marker)) &&
    ANTIGRAVITY_HISTORY_FAILURES.some((failure) => evidence.includes(failure))
  )
}

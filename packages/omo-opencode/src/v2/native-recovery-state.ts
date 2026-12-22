import { createHash } from "node:crypto"
import type { FallbackState } from "../hooks/runtime-fallback/types"
import type { buildRetryModelPayload } from "../hooks/runtime-fallback/retry-model-payload"

type FailureReservation = {
  readonly id: string
  readonly result: Promise<boolean>
  pending: boolean
}

type NativeFallbackPass = {
  readonly userMessageID: string | undefined
  readonly attempted: string[]
  lastSelected?: string
  exhausted?: boolean
}

type NativeRecoveryState = {
  readonly states: Map<string, FallbackState>
  readonly fallbackPasses: Map<string, NativeFallbackPass>
  readonly inFlight: Set<string>
  readonly failures: Map<string, FailureReservation>
  readonly models: Map<string, NonNullable<ReturnType<typeof buildRetryModelPayload>>>
  readonly promptParams: Set<string>
  readonly contentFilterHandoffs: Map<string, { readonly from: string; readonly to: string }>
  readonly contentFilterPending: Map<string, Promise<boolean>>
  /** Connection key to model to reset time. Every plugin instance in the process shares the provider accounts. */
  readonly exhaustedQuotas: Map<string, Map<string, number>>
}

const processState: typeof globalThis & { __omoNativeRecovery?: NativeRecoveryState } = globalThis
const previousRecoveryState = processState.__omoNativeRecovery
export const nativeRecoveryState: NativeRecoveryState = previousRecoveryState
  ? Object.assign(previousRecoveryState, {
      fallbackPasses: previousRecoveryState.fallbackPasses ?? new Map(),
      contentFilterHandoffs: previousRecoveryState.contentFilterHandoffs ?? new Map(),
      contentFilterPending: previousRecoveryState.contentFilterPending ?? new Map(),
      exhaustedQuotas: previousRecoveryState.exhaustedQuotas ?? new Map(),
    })
  : {
      states: new Map(),
      fallbackPasses: new Map(),
      inFlight: new Set(),
      failures: new Map(),
      models: new Map(),
      promptParams: new Set(),
      contentFilterHandoffs: new Map(),
      contentFilterPending: new Map(),
      exhaustedQuotas: new Map(),
    }
processState.__omoNativeRecovery = nativeRecoveryState

export function recoveryMessageID(failureID: string): string {
  return `msg_${createHash("sha256").update(`omo-native-recovery:${failureID}`).digest("hex").slice(0, 26)}`
}

export function isNativeRecoveryPending(sessionID: string): boolean {
  return nativeRecoveryState.inFlight.has(sessionID) || nativeRecoveryState.failures.get(sessionID)?.pending === true
}

export function forgetNativeRecovery(sessionID: string): void {
  nativeRecoveryState.states.delete(sessionID)
  nativeRecoveryState.fallbackPasses.delete(sessionID)
  nativeRecoveryState.inFlight.delete(sessionID)
  nativeRecoveryState.failures.delete(sessionID)
  nativeRecoveryState.models.delete(sessionID)
  nativeRecoveryState.contentFilterHandoffs.delete(sessionID)
  nativeRecoveryState.contentFilterPending.delete(sessionID)
}

export function recoverNativeFailure(
  sessionID: string,
  failureID: string,
  recover: () => Promise<boolean>,
): Promise<boolean> {
  const previous = nativeRecoveryState.failures.get(sessionID)
  if (previous?.id === failureID)
    return previous.result.then((handled) => handled || recoverNativeFailure(sessionID, failureID, recover))
  if (previous?.pending) return previous.result.then(() => recoverNativeFailure(sessionID, failureID, recover))

  const settled = Promise.withResolvers<boolean>()
  const reservation = { id: failureID, result: settled.promise, pending: true }
  nativeRecoveryState.failures.set(sessionID, reservation)
  void Promise.resolve()
    .then(recover)
    .then(
      (handled) => {
        reservation.pending = false
        if (!handled && nativeRecoveryState.failures.get(sessionID) === reservation)
          nativeRecoveryState.failures.delete(sessionID)
        settled.resolve(handled)
      },
      (error: unknown) => {
        if (nativeRecoveryState.failures.get(sessionID) === reservation) nativeRecoveryState.failures.delete(sessionID)
        settled.reject(error)
      },
    )
  return settled.promise
}

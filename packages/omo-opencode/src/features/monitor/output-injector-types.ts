import type {
  InternalPromptDispatchArgs,
  InternalPromptDispatchResult,
  PromptAsyncInput,
  PromptDispatchClient,
} from "@oh-my-opencode/utils/prompt-async-gate/types"
import type { MonitorRecord, OutputBatch } from "./types"

export type MonitorPromptClient = PromptDispatchClient & InternalPromptDispatchArgs<PromptAsyncInput>["client"]

export type MonitorSettlement = {
  readonly monitorId: string
  readonly through: number
  readonly batchSeq: number
  readonly ended: boolean
}

export type MonitorOutputInjectorDeps = {
  readonly client: MonitorPromptClient
  readonly directory: string
  readonly pendingRetryMs: number
  readonly acceptedMessageSkewMs: number
  readonly userMessageInProgressWindowMs: number
  readonly postDispatchHoldMs: number
  readonly batchLimits?: { readonly lines: number; readonly bytes: number }
  /** Undefined keeps the unbounded legacy deferral. */
  readonly maxActiveDeferMs?: number
  /**
   * OpenCode 2.x: the host steers internal prompts in at the next safe step boundary, so a forced
   * terminal batch skips the legacy assistant/tool transcript gate while the parent is active.
   */
  readonly nativeSteerDelivery?: boolean
  readonly dispatchInternalPrompt?: (
    args: InternalPromptDispatchArgs<PromptAsyncInput>,
  ) => Promise<InternalPromptDispatchResult>
  /** Everything up to `through` is settled for the session; `ended` when that includes the end of the monitor. */
  readonly onSettled?: (settled: MonitorSettlement) => void
  /** Returns true when a monitor should be silently suppressed before delivery (e.g., externally cancelled child shell). */
  readonly isMonitorSuppressed?: (monitorId: string) => Promise<boolean>
  /** Called when pending monitor output is permanently dropped (external cancel or fenced/closed session). */
  readonly onMonitorSuppressed?: (monitorId: string) => void
  readonly now?: () => number
  readonly settleAfterSessionIdle?: () => Promise<void>
  readonly scheduleFlush?: (monitorId: string, delayMs: number, operation: () => Promise<void>) => void
}

export type MonitorSessionMessage = {
  info?: {
    role?: string
    finish?: string
    time?: { created?: unknown }
  }
  role?: string
  finish?: string
  time?: { created?: unknown }
  parts?: Array<{
    type?: string
    text?: string
    synthetic?: boolean
    content?: unknown
    state?: { status?: unknown }
  }>
}

type QueuedBatch = { readonly batch: OutputBatch; readonly queuedAt: number }

export type PendingMonitorOutput = {
  record: MonitorRecord
  batches: QueuedBatch[]
  readonly firstRetainedMatch?: () => number
}

export type MonitorNotice = {
  readonly record: MonitorRecord
  readonly batch: OutputBatch & { readonly omittedLines?: number }
  readonly originals: readonly QueuedBatch[]
  readonly order: number
  readonly terminalObserved: boolean
  readonly shouldReply: boolean
}

export type MonitorDelivery = {
  readonly sessionID: string
  readonly notices: readonly MonitorNotice[]
  readonly dispatchedAt: number
  readonly forceActiveDispatch: boolean
}

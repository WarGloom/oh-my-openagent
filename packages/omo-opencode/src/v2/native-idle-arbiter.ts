import { createHash, randomUUID } from "node:crypto"
import type { PluginInput } from "@opencode-ai/plugin"
import { log } from "../shared/logger"
import type { InternalPromptDispatchResult } from "../shared/prompt-async-gate"
import type { V2IdleHookEvent, V2PluginContext, V2Registration } from "./context-types"

export type NativeIdleEvent = Omit<V2IdleHookEvent, "background"> & {
  readonly background: readonly (V2IdleHookEvent["background"][number] & { readonly wakes?: boolean })[]
  readonly admit: (input: {
    readonly id: string
    readonly text: string
    readonly description?: string
  }) => Promise<"admitted" | "duplicate" | "stale">
}

type Boundary = {
  readonly event: NativeIdleEvent
  readonly id: string
  readonly waking: boolean
  readonly anchorID: string | undefined
  active: boolean
  settledID?: string
}

export type NativeIdleArbiterDeps = {
  readonly isNativeRecoveryPending: (sessionID: string) => boolean
  readonly settleCompactionRestore: (sessionID: string) => Promise<void>
  readonly hasPendingWork: (sessionID: string) => boolean
}

type IdleListener = (event: V2IdleHookEvent) => Promise<void> | void

type IdleRejection =
  | "boundary-unavailable"
  | "continuation-blocked"
  | "waking-job"
  | "recovery-pending"
  | "work-pending"
  | "boundary-superseded"

/** Uses the synchronous boundary in its hook and semantic succeeded-idle admission after settlement. */
export class NativeIdleArbiter {
  private readonly listeners = new Set<IdleListener>()
  private readonly boundaries = new Map<string, Boundary>()
  private registration?: V2Registration
  private isContinuationStopped?: (sessionID: string) => boolean

  constructor(
    private readonly context: Pick<V2PluginContext, "session" | "experimental">,
    private readonly deps: NativeIdleArbiterDeps,
  ) {}

  async start(): Promise<void> {
    if (this.registration) return
    this.registration = await this.context.session.hook("experimental.idle", async (event) => {
      const boundary: Boundary = {
        event,
        id: `msg_${randomUUID().replaceAll("-", "")}`,
        anchorID: (await this.context.session.context({ sessionID: event.sessionID })).at(-1)?.id,
        active: true,
        waking: event.background.some(
          (work) =>
            work.sessionID === event.sessionID &&
            (work.kind !== "subagent" || !("wakes" in work) || work.wakes !== false),
        ),
      }
      this.boundaries.set(event.sessionID, boundary)
      try {
        for (const listener of this.listeners) await listener(event)
      } finally {
        boundary.active = false
      }
    })
  }

  onIdle(listener: IdleListener): V2Registration {
    this.listeners.add(listener)
    return { dispose: async () => void this.listeners.delete(listener) }
  }

  setContinuationGuard(isStopped: ((sessionID: string) => boolean) | undefined): void {
    this.isContinuationStopped = isStopped
  }

  async admit(sessionID: string, text: string, source: string): Promise<InternalPromptDispatchResult> {
    const boundary = this.boundaries.get(sessionID)
    if (!boundary) return this.reject(sessionID, "boundary-unavailable", "active")
    const blocked = this.blockedBy(sessionID, boundary)
    if (blocked) return this.reject(sessionID, blocked, "active")
    await this.deps.settleCompactionRestore(sessionID)
    const blockedAfterRestore = this.blockedBy(sessionID, boundary)
    if (blockedAfterRestore) return this.reject(sessionID, blockedAfterRestore, "active")
    try {
      const id = `msg_${createHash("sha256").update(`${boundary.id}:${source}`).digest("hex").slice(0, 26)}`
      const request = { id, text, description: source }
      if (!boundary.active && !boundary.settledID) {
        const history = await this.context.session.context({ sessionID })
        const blockedAfterRead = this.blockedBy(sessionID, boundary)
        if (blockedAfterRead) return this.reject(sessionID, blockedAfterRead, "cancelled")
        const anchor = history.findIndex((message) => message.id === boundary.anchorID)
        const settled = anchor < 0 ? undefined : history[anchor + 1]
        if (settled?.type !== "idle" || settled.outcome !== "succeeded" || history.at(-1)?.id !== settled.id)
          return this.reject(sessionID, "settled-boundary-stale", "cancelled")
        boundary.settledID = settled.id
      }
      // The host checks pending resume:false input, interruption and work admission atomically.
      const outcome = boundary.settledID
        ? await this.context.experimental.session.continueAfterIdle({ sessionID, boundaryID: boundary.settledID, ...request })
        : await boundary.event.admit(request)
      return outcome === "stale"
        ? this.reject(sessionID, "host-boundary-stale", "cancelled")
        : { status: "dispatched", response: outcome }
    } catch (error) {
      return { status: "failed", error, dispatchAttempted: true }
    }
  }

  private blockedBy(sessionID: string, boundary: Boundary): Exclude<IdleRejection, "boundary-unavailable"> | undefined {
    if (this.boundaries.get(sessionID) !== boundary) return "boundary-superseded"
    if (this.isContinuationStopped?.(sessionID)) return "continuation-blocked"
    if (boundary.waking) return "waking-job"
    if (this.deps.isNativeRecoveryPending(sessionID)) return "recovery-pending"
    if (this.deps.hasPendingWork(sessionID)) return "work-pending"
  }

  private reject(
    sessionID: string,
    reason: IdleRejection | "settled-boundary-stale" | "host-boundary-stale",
    status: "active" | "cancelled",
  ): { readonly status: "active" | "cancelled" } {
    log("[v2] Native idle admission declined", { sessionID, reason })
    return { status }
  }

  forget(sessionID: string): void {
    this.boundaries.delete(sessionID)
  }

  async dispose(): Promise<void> {
    this.listeners.clear()
    this.boundaries.clear()
    await this.registration?.dispose()
    this.registration = undefined
  }
}

const arbiters = new WeakMap<PluginInput, NativeIdleArbiter>()

export function bindNativeIdleArbiter(input: PluginInput, arbiter: NativeIdleArbiter): void {
  arbiters.set(input, arbiter)
}

export function getNativeIdleArbiter(input: PluginInput): NativeIdleArbiter | undefined {
  return arbiters.get(input)
}

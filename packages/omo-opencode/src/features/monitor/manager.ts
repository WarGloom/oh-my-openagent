import { registerManagerForCleanup, unregisterManagerForCleanup } from "../background-agent/process-cleanup"
import { log } from "../../shared"
import type { SchedulerDeps, TimerHandle } from "./batcher"
import { MonitorBatcher } from "./batcher"
import { MonitorTrackingUnavailableError, type StoredMonitor } from "./durable-host"
import { DurableMonitors } from "./durable-monitors"
import { createMonitorFilter, type MonitorFilter } from "./filter"
import {
  DEFAULT_MONITOR_CONFIG,
  createEmptyCounters,
  createMonitorId,
  createRealScheduler,
  type InternalMonitorState,
  type MonitorManagerDeps,
  type MonitorManagerOptions,
} from "./manager-internals"
import {
  createMonitorInjector,
  createMonitorState,
  observeProcessExit,
  spawnMonitorProcess,
} from "./monitor-state-factory"
import type { MonitoredProcess } from "./process"
import { MonitorRingBuffer } from "./ring-buffer"
import type {
  MonitorId,
  MonitorManager as MonitorManagerContract,
  MonitorManagerEvent,
  MonitorOutputQuery,
  MonitorOutputResult,
  MonitorRecord,
  MonitorStartOpts,
  MonitorStatus,
} from "./types"

export type { MonitorManagerDeps, MonitorManagerOptions }

// On a plugin reload the host holds a delivery back until the reload is over, and the reload waits for this shutdown.
const SHUTDOWN_DELIVERY_WAIT_MS = 2_000

type MonitorTracking = {
  readonly record: Omit<MonitorRecord, "status" | "counters">
  readonly initiatorSessionId: string
  readonly supervisorSessionId?: string
  readonly process: MonitoredProcess
  readonly filter: MonitorFilter
  readonly resume?: Pick<StoredMonitor, "deliveredSeq" | "batchSeq">
}

export class MonitorCapacityError extends Error {
  readonly name = "MonitorCapacityError"

  constructor(
    readonly activeCount: number,
    readonly limit: number,
  ) {
    super(`max_monitors_per_session reached (${activeCount}/${limit} active monitors)`)
  }
}

export class MonitorManager implements MonitorManagerContract {
  private readonly monitors = new Map<MonitorId, InternalMonitorState>()
  private readonly visibleChangeListeners = new Set<(sessionID: string) => void>()
  private readonly monitorsByParentSession = new Map<string, Set<MonitorId>>()
  private readonly scheduledFlushTimers = new Map<MonitorId, TimerHandle>()
  private readonly config: typeof DEFAULT_MONITOR_CONFIG
  private readonly scheduler: SchedulerDeps
  private readonly registerCleanup: typeof registerManagerForCleanup
  private readonly unregisterCleanup: typeof unregisterManagerForCleanup
  private readonly logger: typeof log
  private readonly durable?: DurableMonitors
  private readonly loaded: Promise<void>
  private readonly starting = new Set<Promise<unknown>>()
  private readonly reservedBySession = new Map<string, number>()
  private defaultInjector?: InternalMonitorState["injector"]
  private stopping?: Promise<void>

  constructor(private readonly options: MonitorManagerOptions) {
    this.config = { ...DEFAULT_MONITOR_CONFIG, ...options.config }
    this.scheduler = options.deps?.scheduler ?? createRealScheduler()
    this.registerCleanup = options.deps?.registerManagerForCleanup ?? registerManagerForCleanup
    this.unregisterCleanup = options.deps?.unregisterManagerForCleanup ?? unregisterManagerForCleanup
    this.logger = options.deps?.log ?? log
    this.registerCleanup(this)
    if (options.durableHost) this.durable = new DurableMonitors(options.durableHost, this.logger)
    this.loaded = this.durable ? this.restore(this.durable) : Promise.resolve()
  }

  whenLoaded(): Promise<void> {
    return this.loaded
  }

  start(opts: MonitorStartOpts): Promise<MonitorRecord> {
    const started = this.startMonitor(opts)
    this.starting.add(started)
    const settled = () => void this.starting.delete(started)
    started.then(settled, settled)
    return started
  }

  private async startMonitor(opts: MonitorStartOpts): Promise<MonitorRecord> {
    await this.loaded
    if (this.isBackgroundSession(opts.parentSessionId)) {
      throw new Error("monitor_start is not available from a background session")
    }

    const id = this.createId()
    const filterResult = createMonitorFilter(opts.matchPattern, {
      patternMaxLength: this.config.pattern_max_length,
    })
    if (!filterResult.filter) {
      throw new Error(`monitor_start match_pattern rejected: ${filterResult.error ?? "invalid pattern"}`)
    }

    const trustedParent = this.options.deps?.getSessionParent
      ? await this.options.deps.getSessionParent(opts.parentSessionId)
      : undefined
    const isSubagent = trustedParent !== undefined
    if (
      isSubagent &&
      (this.durable ? !this.durable.canTrackSession() : this.options.requireChildTracking === true)
    ) {
      throw new MonitorTrackingUnavailableError("Host does not support tracking subagent monitors")
    }
    const ownerSessionId = opts.parentSessionId
    const supervisorSessionId = trustedParent
    const env = this.options.environment ? await this.options.environment(opts.parentSessionId) : undefined
    if (this.stopping) throw new Error("The monitor manager was replaced")
    this.assertSessionCapacity(ownerSessionId)

    const record = {
      id,
      command: opts.command,
      label: opts.label ?? id,
      mode: opts.mode ?? "idle",
      parentSessionId: ownerSessionId,
      startedAt: new Date(this.scheduler.now()),
    }
    const initiatorSessionId = opts.parentSessionId
    const maxRuntimeMs = this.config.max_runtime_ms
    const durable = this.durable
    const process = durable
      ? await this.reserveCapacity(ownerSessionId, () =>
          durable.start(
            {
              ...record,
              ...(opts.matchPattern === undefined ? {} : { matchPattern: opts.matchPattern }),
              initiatorSessionId,
              ...(supervisorSessionId !== undefined ? { supervisorSessionId } : {}),
              startedAt: record.startedAt.getTime(),
              maxRuntimeMs,
            },
            env,
          ),
        )
      : spawnMonitorProcess(this.options.deps, { command: opts.command, maxRuntimeMs, env })
    return this.track({ record, initiatorSessionId, supervisorSessionId, process, filter: filterResult.filter })
  }

  private async restore(durable: DurableMonitors): Promise<void> {
    try {
      for (const { stored, process } of await durable.takeOver(this)) {
        const { id, command, label, mode, parentSessionId, initiatorSessionId, supervisorSessionId, matchPattern } =
          stored
        const { filter, error } = createMonitorFilter(matchPattern, {
          patternMaxLength: Math.max(this.config.pattern_max_length, matchPattern?.length ?? 0),
        })
        if (!filter) throw new Error(`Stored match pattern of ${id} was rejected: ${error}`)
        const record = { id, command, label, mode, parentSessionId, startedAt: new Date(stored.startedAt) }
        this.track({ record, initiatorSessionId, supervisorSessionId, process, filter, resume: stored })
      }
    } catch (error) {
      this.logger("[monitor] Failed to restore monitors", { error })
    }
  }

  private track(input: MonitorTracking): MonitorRecord {
    const ring = new MonitorRingBuffer({ ringMaxLines: this.config.ring_max_lines })
    const batcher = new MonitorBatcher({
      batchMaxLines: this.config.batch_max_lines,
      batchMaxBytes: this.config.batch_max_bytes,
      flushIntervalMs: this.config.flush_interval_ms,
      scheduler: this.scheduler,
      lastBatchSeq: input.resume?.batchSeq,
    })
    const record: MonitorRecord = { ...input.record, status: "running", counters: ring.getCounters() }

    const scheduleFlush = (monitorId: string, delayMs: number, operation: () => Promise<void>) =>
      this.scheduleFlush(monitorId, delayMs, operation)
    const trackedChild = this.durable !== undefined && input.supervisorSessionId !== undefined ? (true as const) : undefined
    const injector = this.options.deps?.createInjector?.(record, scheduleFlush) ??
      (this.defaultInjector ??= createMonitorInjector(
        { ...this.options, config: this.config },
        scheduleFlush,
        (settled) => this.durable?.settle(settled),
        {
          isMonitorSuppressed: (monitorId) =>
            this.durable?.isExternallyCancelled(monitorId) ?? Promise.resolve(false),
          onMonitorSuppressed: (monitorId) => this.suppressTrackedChildMonitor(monitorId),
        },
      ))
    const state = createMonitorState({
      record,
      initiatorSessionId: input.initiatorSessionId,
      supervisorSessionId: input.supervisorSessionId,
      trackedChild,
      monitoredProcess: input.process,
      filter: input.filter,
      ring,
      batcher,
      injector,
      config: this.config,
      logger: this.logger,
      deliveredSeq: input.resume?.deliveredSeq,
    })

    this.addMonitor(state)
    observeProcessExit(
      state,
      this.logger,
      (terminalState) => {
        this.enforceTerminalRetention(terminalState.record.parentSessionId)
        this.notifyStateVisibleChange(terminalState)
      },
      (cancelledState) => {
        this.clearScheduledFlush(cancelledState.record.id)
        void this.durable?.end(cancelledState.record.id)
        this.enforceTerminalRetention(cancelledState.record.parentSessionId)
        this.notifyStateVisibleChange(cancelledState)
      },
    )
    return { ...record }
  }

  onVisibleChange(listener: (sessionID: string) => void): () => void {
    const subscription = (sessionID: string) => listener(sessionID)
    this.visibleChangeListeners.add(subscription)
    return () => {
      this.visibleChangeListeners.delete(subscription)
    }
  }

  private notifyVisibleChange(sessionID: string): void {
    if (this.visibleChangeListeners.size === 0) return
    const listeners = [...this.visibleChangeListeners]
    queueMicrotask(() => {
      for (const listener of listeners) {
        if (!this.visibleChangeListeners.has(listener)) continue
        try {
          listener(sessionID)
        } catch (error) {
          this.logger("[monitor] Visible change listener failed", { sessionID, error })
        }
      }
    })
  }

  async stop(id: MonitorId): Promise<void> {
    const state = this.monitors.get(id)
    if (!state) {
      return
    }

    if (state.stopped || state.record.status === "stopped") {
      state.record.status = "stopped"
      return
    }

    state.stopped = true
    state.record.status = "stopped"
    this.clearScheduledFlush(id)
    state.injector.discardMonitor?.(id)
    state.batcher.destroy()
    state.pipeline.stop()
    if (this.durable) {
      state.process.detach?.()
      await this.durable.end(id)
    } else {
      state.process.kill("SIGTERM")
    }
    this.enforceTerminalRetention(state.record.parentSessionId)
    this.notifyStateVisibleChange(state)
  }

  list(sessionId: string): MonitorRecord[] {
    return [...this.monitors.values()]
      .filter((state) => this.canAccess(state, sessionId))
      .map(({ record }) => ({ ...record }))
  }

  getActiveMonitorCounts(): ReadonlyMap<string, number> {
    const counts = new Map<string, number>()
    for (const state of this.monitors.values()) {
      if (state.record.status !== "starting" && state.record.status !== "running") continue
      const sessionId = state.record.parentSessionId
      counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1)
    }
    return counts
  }

  getActiveMonitorLabels(): ReadonlyMap<string, readonly string[]> {
    const labels = new Map<string, string[]>()
    for (const state of this.monitors.values()) {
      if (state.record.status !== "starting" && state.record.status !== "running") continue
      const sessionId = state.record.parentSessionId
      labels.set(sessionId, [...(labels.get(sessionId) ?? []), state.record.label])
    }
    return labels
  }

  hasMonitorWork(sessionId: string): boolean {
    for (const id of this.monitorsByParentSession.get(sessionId) ?? []) {
      const state = this.monitors.get(id)
      if (
        state?.record.status === "starting" ||
        state?.record.status === "running" ||
        state?.injector.hasPendingTerminalOutput?.(id)
      )
        return true
    }
    return false
  }

  get(id: MonitorId): MonitorRecord | undefined {
    const record = this.monitors.get(id)?.record
    return record ? { ...record } : undefined
  }

  getOutput(id: MonitorId, opts: MonitorOutputQuery, ownerSessionId?: string): MonitorOutputResult {
    const state = this.monitors.get(id)
    if (!state || (ownerSessionId !== undefined && !this.canAccess(state, ownerSessionId))) {
      return { lines: [], counters: createEmptyCounters() }
    }

    const output = state.ring.query({ stream: opts.stream ?? "all", since_sequence: opts.since_sequence, limit: opts.limit })
    if (ownerSessionId === undefined) return output
    const { status, exitCode, signal, terminationReason, maxRuntimeMs } = state.record
    const terminalObserved = this.isTerminalStatus(status)
    if (ownerSessionId === state.record.parentSessionId) {
      state.injector.acknowledgeOutput?.(state.record, output.lines, terminalObserved)
    }
    return terminalObserved ? { ...output, status, exitCode, signal, terminationReason, maxRuntimeMs } : output
  }

  async stopSessionMonitors(sessionId: string): Promise<void> {
    // A monitor that the host still starts, or that is still loaded, is not listed yet.
    if (this.durable) await Promise.allSettled([this.loaded, ...this.starting])
    const ids = [...(this.monitorsByParentSession.get(sessionId) ?? [])]
    await Promise.all(ids.map((id) => this.stop(id)))
    for (const id of ids) {
      this.removeMonitor(id)
    }
  }

  handleEvent(event: MonitorManagerEvent): void {
    if (event.type === "session.idle") {
      this.flushSessionMonitors(event.sessionId)
      return
    }

    if (event.type === "session.deleted") {
      void this.stopSessionMonitors(event.sessionId).catch((error) => {
        this.logger("[monitor] Failed to stop monitors for deleted session", { sessionId: event.sessionId, error })
      })
    }
  }

  /** Lets go of the monitors. Does not wait out a delivery that the host holds back; `release` does. */
  async shutdown(): Promise<void> {
    const released = this.release()
    if (!this.durable) return released
    const timeout = Promise.withResolvers<void>()
    const timer = setTimeout(timeout.resolve, SHUTDOWN_DELIVERY_WAIT_MS)
    try {
      await Promise.race([released, timeout.promise])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Resolves when every delivery on its way is stored, so that the next instance does not repeat it. */
  release(): Promise<void> {
    return (this.stopping ??= this.close())
  }

  private async close(): Promise<void> {
    for (const id of [...this.scheduledFlushTimers.keys()]) {
      this.clearScheduledFlush(id)
    }

    // A start that already reached the host has to leave its record, or nothing would find the process again.
    if (this.durable) await Promise.allSettled(this.starting)
    const states = [...this.monitors.values()]
    await Promise.all(states.map((state) => (state.process.detach ? this.detach(state) : this.stop(state.record.id))))
    if (this.durable) {
      await this.defaultInjector?.whenIdle?.()
      await this.durable.flush()
      await this.durable.close()
    }
    const affectedSessionIDs = new Set<string>(this.monitorsByParentSession.keys())
    for (const state of states) {
      if (state.supervisorSessionId) affectedSessionIDs.add(state.supervisorSessionId)
      if (state.initiatorSessionId) affectedSessionIDs.add(state.initiatorSessionId)
    }
    this.monitors.clear()
    this.monitorsByParentSession.clear()
    for (const sessionID of affectedSessionIDs) this.notifyVisibleChange(sessionID)
    this.unregisterCleanup(this)
  }

  /** Leaves the process and its record to the next instance, which delivers what this one did not. */
  private detach(state: InternalMonitorState): void {
    state.stopped = true
    state.batcher.destroy()
    state.process.detach?.()
    state.pipeline.stop()
  }

  private createId(): MonitorId {
    return this.options.deps?.randomId?.() ?? createMonitorId()
  }

  private scheduleFlush(monitorId: string, delayMs: number, operation: () => Promise<void>): void {
    this.clearScheduledFlush(monitorId)
    if (this.stopping) return
    const timer = this.scheduler.setTimer(() => {
      this.scheduledFlushTimers.delete(monitorId)
      void operation().catch((error) => {
        this.logger("[monitor] Failed to flush monitor output", { monitorId, error })
      })
    }, delayMs)
    this.scheduledFlushTimers.set(monitorId, timer)
  }

  private clearScheduledFlush(monitorId: string): void {
    const timer = this.scheduledFlushTimers.get(monitorId)
    if (!timer) {
      return
    }

    this.scheduler.clearTimer(timer)
    this.scheduledFlushTimers.delete(monitorId)
  }

  private suppressTrackedChildMonitor(id: MonitorId): void {
    const state = this.monitors.get(id)
    if (!state || !state.trackedChild || state.stopped) return
    state.stopped = true
    state.record.status = "stopped"
    this.clearScheduledFlush(id)
    state.injector.discardMonitor?.(id)
    state.batcher.destroy()
    state.pipeline.stop()
    state.process.detach?.()
    void this.durable?.end(id)
    this.enforceTerminalRetention(state.record.parentSessionId)
    this.notifyStateVisibleChange(state)
  }

  private notifyStateVisibleChange(state: InternalMonitorState): void {
    const notified = new Set<string>([state.record.parentSessionId])
    if (state.supervisorSessionId) notified.add(state.supervisorSessionId)
    if (state.initiatorSessionId) notified.add(state.initiatorSessionId)
    for (const sessionID of notified) this.notifyVisibleChange(sessionID)
  }

  private addMonitor(state: InternalMonitorState): void {
    this.monitors.set(state.record.id, state)
    const ids = this.monitorsByParentSession.get(state.record.parentSessionId) ?? new Set<MonitorId>()
    ids.add(state.record.id)
    this.monitorsByParentSession.set(state.record.parentSessionId, ids)
    this.notifyStateVisibleChange(state)
  }

  /** Counts a monitor against its session's limit while the host still starts it. */
  private async reserveCapacity<T>(sessionId: string, start: () => Promise<T>): Promise<T> {
    this.reservedBySession.set(sessionId, (this.reservedBySession.get(sessionId) ?? 0) + 1)
    try {
      return await start()
    } finally {
      this.reservedBySession.set(sessionId, (this.reservedBySession.get(sessionId) ?? 1) - 1)
    }
  }

  private assertSessionCapacity(sessionId: string): void {
    const activeCount =
      (this.getActiveMonitorCounts().get(sessionId) ?? 0) + (this.reservedBySession.get(sessionId) ?? 0)

    if (activeCount >= this.config.max_monitors_per_session) {
      throw new MonitorCapacityError(activeCount, this.config.max_monitors_per_session)
    }
  }

  private isBackgroundSession(sessionId: string): boolean {
    return this.options.deps?.isBackgroundSession?.(sessionId) ?? false
  }

  private isTerminalStatus(status: MonitorStatus): boolean {
    return status === "stopped" || status === "exited" || status === "failed"
  }

  private removeMonitor(id: MonitorId): void {
    this.clearScheduledFlush(id)
    const state = this.monitors.get(id)
    this.monitors.delete(id)
    if (!state) {
      return
    }
    state.injector.discardMonitor?.(id)
    // Its notice can still be undelivered here; nobody waits for it any more.
    this.durable?.end(id)
    const sessionId = state.record.parentSessionId
    const ids = this.monitorsByParentSession.get(sessionId)
    this.notifyStateVisibleChange(state)
    if (!ids) {
      return
    }
    ids.delete(id)
    if (ids.size === 0) {
      this.monitorsByParentSession.delete(sessionId)
    }
  }

  private enforceTerminalRetention(sessionId: string): void {
    const ids = this.monitorsByParentSession.get(sessionId)
    if (!ids) {
      return
    }
    const terminalIds: MonitorId[] = []
    for (const [id, state] of this.monitors) {
      if (ids.has(id) && this.isTerminalStatus(state.record.status)) {
        terminalIds.push(id)
      }
    }
    while (terminalIds.length > this.config.max_monitors_per_session) {
      const oldest = terminalIds.shift()
      if (oldest) {
        this.removeMonitor(oldest)
      }
    }
  }

  private flushSessionMonitors(sessionId: string): void {
    const ids = [...(this.monitorsByParentSession.get(sessionId) ?? [])]
    for (const id of ids) {
      const state = this.monitors.get(id)
      if (!state || state.record.status === "stopped") {
        continue
      }

      void state.injector.flushMonitor(id).catch((error) => {
        this.logger("[monitor] Failed to flush monitor output on session idle", { sessionId, monitorId: id, error })
      })
    }
  }

  private canAccess(state: InternalMonitorState, sessionId: string): boolean {
    return (
      state.record.parentSessionId === sessionId ||
      state.initiatorSessionId === sessionId ||
      state.supervisorSessionId === sessionId
    )
  }
}

export function createMonitorManager(options: MonitorManagerOptions): MonitorManager {
  return new MonitorManager(options)
}

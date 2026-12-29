import { log } from "../../shared"
import { isInternalPromptFenced } from "../../shared/prompt-async-gate"
import { isSessionActive, settleAfterSessionIdle } from "../../shared/session-idle-settle"
import { dispatchMonitorDelivery } from "./output-injector-dispatch"
import { isUserMessageInProgress, latestAssistantTurnBlocksMonitorOutput } from "./output-injector-session-inspect"
import type { MonitorNotice, MonitorOutputInjectorDeps, PendingMonitorOutput } from "./output-injector-types"
import type { MonitorRecord, OutputBatch, OutputLine } from "./types"

const MAX_COALESCED_FLUSH_RERUNS = 3

export class MonitorOutputInjector {
  private readonly pending = new Map<string, PendingMonitorOutput>()
  private readonly consumedLines = new WeakSet<OutputLine>()
  private readonly consumedExits = new WeakSet<MonitorRecord>()
  private readonly deliveredThrough = new Map<string, number>()
  private readonly inFlightBatches = new WeakSet<OutputBatch>()
  private readonly inFlightFlushes = new Map<string, Promise<void>>()
  private readonly flushRerunRequested = new Set<string>()

  constructor(private readonly deps: MonitorOutputInjectorDeps) {
    if (deps.postDispatchHoldMs <= 0) throw new Error("MonitorOutputInjector requires a nonzero postDispatchHoldMs")
  }

  queueBatch(record: MonitorRecord, batch: OutputBatch, firstRetainedMatch?: () => number): void {
    if (batch.batchSeq <= (this.deliveredThrough.get(record.id) ?? 0)) return
    const pending: PendingMonitorOutput = this.pending.get(record.id) ?? { record, batches: [], firstRetainedMatch }
    if (pending.batches.some((entry) => entry.batch.batchSeq === batch.batchSeq)) return
    pending.record = record
    const retainedFrom = pending.firstRetainedMatch?.() ?? 0
    pending.batches = pending.batches.filter(({ batch }) =>
      this.inFlightBatches.has(batch) || !batch.stillRunning || batch.lines.some((line) => line.seq >= retainedFrom))
    pending.batches.push({ batch, queuedAt: this.now() })
    this.pending.set(record.id, pending)
    this.scheduleFlush(record.id, 0)
  }

  acknowledgeOutput(record: MonitorRecord, lines: readonly OutputLine[], terminalObserved: boolean): void {
    for (const line of lines) this.consumedLines.add(line)
    if (terminalObserved) this.consumedExits.add(record)
  }

  discardMonitor(monitorId: string): void {
    const sessionID = this.pending.get(monitorId)?.record.parentSessionId
    this.pending.delete(monitorId)
    this.deliveredThrough.delete(monitorId)
    if (sessionID !== undefined) this.retry(sessionID)
  }

  getPendingBatches(monitorId: string): OutputBatch[] {
    return (this.pending.get(monitorId)?.batches ?? []).map(({ batch }) => batch)
      .filter((batch) => !this.inFlightBatches.has(batch))
  }

  hasPendingTerminalOutput(monitorId: string): boolean {
    const pending = this.pending.get(monitorId)
    if (!pending) return false
    const terminal = pending.batches.find(({ batch }) => !batch.stillRunning)
    if (!terminal) return false
    if (this.inFlightBatches.has(terminal.batch) || !this.consumedExits.has(pending.record)) return true
    const retainedFrom = pending.firstRetainedMatch?.() ?? 0
    return pending.batches.some(({ batch }) => batch.lines.some((line) =>
      line.seq >= retainedFrom && !this.consumedLines.has(line)))
  }

  flushMonitor(monitorId: string): Promise<void> {
    const sessionID = this.pending.get(monitorId)?.record.parentSessionId
    if (sessionID === undefined) return Promise.resolve()
    const inFlight = this.inFlightFlushes.get(sessionID)
    if (inFlight) {
      this.flushRerunRequested.add(sessionID)
      return inFlight
    }
    const run = this.runSerializedFlush(sessionID)
    this.inFlightFlushes.set(sessionID, run)
    return run
  }

  private async runSerializedFlush(sessionID: string): Promise<void> {
    try {
      for (let reruns = 0; ; reruns += 1) {
        this.flushRerunRequested.delete(sessionID)
        await this.flushOnce(sessionID)
        if (!this.flushRerunRequested.has(sessionID)) break
        if (reruns >= MAX_COALESCED_FLUSH_RERUNS) {
          this.retry(sessionID)
          break
        }
      }
    } catch (error) {
      this.retry(sessionID)
      throw error
    } finally {
      this.flushRerunRequested.delete(sessionID)
      this.inFlightFlushes.delete(sessionID)
    }
  }

  private async flushOnce(sessionID: string): Promise<void> {
    const sessionPending = this.pendingFor(sessionID)
    if (sessionPending.length === 0) return
    if (isInternalPromptFenced(sessionID)) {
      this.suppressMonitors(sessionPending.map(({ record }) => record.id))
      return
    }
    let active = await isSessionActive(this.deps.client, sessionID)
    if (!active) {
      await (this.deps.settleAfterSessionIdle ?? settleAfterSessionIdle)()
      active = await isSessionActive(this.deps.client, sessionID)
    }
    if (active && !this.pendingFor(sessionID).some((pending) => this.canForce(pending))) {
      this.retry(sessionID)
      return
    }
    if (!(active && this.deps.nativeSteerDelivery === true) &&
        await latestAssistantTurnBlocksMonitorOutput(this.deps.client, this.deps.directory, sessionID)) {
      this.retry(sessionID)
      for (const { record } of this.pendingFor(sessionID)) {
        log("[monitor] Deferred output injection because latest assistant turn blocks internal prompts:", {
          sessionID, monitorId: record.id,
        })
      }
      return
    }
    if (await isUserMessageInProgress(this.deps.client, this.deps.directory, sessionID, this.now(),
      this.deps.userMessageInProgressWindowMs)) {
      this.retry(sessionID)
      for (const { record } of this.pendingFor(sessionID)) {
        log("[monitor] Deferred output injection because user message just arrived:", { sessionID, monitorId: record.id })
      }
      return
    }

    const eligible = this.pendingFor(sessionID).filter((pending) => !active || this.canForce(pending))
    const notices: MonitorNotice[] = []
    const suppressedIds: string[] = []
    for (const pending of eligible) {
      if (this.deps.isMonitorSuppressed && (await this.deps.isMonitorSuppressed(pending.record.id))) {
        suppressedIds.push(pending.record.id)
        continue
      }
      const notice = this.selectNotice(pending, eligible.length > 1)
      if (!notice) continue
      if (notice.batch.lines.length > 0 || notice.shouldReply) notices.push(notice)
      else this.commit(notice)
    }
    if (suppressedIds.length > 0) this.suppressMonitors(suppressedIds)
    notices.sort((left, right) => left.order - right.order || left.batch.monitorId.localeCompare(right.batch.monitorId))
    if (notices.length === 0) {
      if (this.pendingFor(sessionID).length > 0) this.retry(sessionID)
      return
    }

    for (const { originals } of notices) for (const { batch } of originals) this.inFlightBatches.add(batch)
    try {
      const outcome = await dispatchMonitorDelivery(this.deps,
        { sessionID, notices, forceActiveDispatch: active, dispatchedAt: this.now() },
        () => notices.every((notice) => this.isCurrent(notice)),
      )
      if (outcome === "drop") {
        this.suppressMonitors(notices.map(({ record }) => record.id))
      } else if (outcome === undefined) {
        for (const notice of notices) this.commit(notice)
        if (active) this.retry(sessionID)
      } else this.retry(sessionID, outcome)
    } finally {
      for (const { originals } of notices) for (const { batch } of originals) this.inFlightBatches.delete(batch)
    }
  }

  private selectNotice(pending: PendingMonitorOutput, sharedDispatch: boolean): MonitorNotice | undefined {
    const { record, batches } = pending
    const last = batches.at(-1)
    if (last === undefined) return
    const lines: OutputLine[] = []
    const limits = sharedDispatch || batches.length > 1 ? this.deps.batchLimits : undefined
    const retainedFrom = pending.firstRetainedMatch?.() ?? 0
    let inlineBytes = 0
    let omittedLines = 0
    let explicitMatch = false
    for (const { batch } of batches) {
      for (const line of batch.lines) {
        if (line.seq < retainedFrom || this.consumedLines.has(line)) continue
        explicitMatch ||= batch.patternMatched === true
        if (limits) {
          if (omittedLines > 0 || lines.length >= limits.lines) {
            omittedLines += 1
            continue
          }
          const lineBytes = Buffer.byteLength(line.text, "utf8")
          // Keep one whole line even if it exceeds the budget, as in a single batch.
          if (lines.length > 0 && inlineBytes + lineBytes > limits.bytes) {
            omittedLines += 1
            continue
          }
          inlineBytes += lineBytes
        }
        lines.push(line)
      }
    }
    const terminalObserved = this.consumedExits.has(record)
    const order = lines[0]?.capturedAt ?? batches[0]?.queuedAt ?? last.queuedAt
    return {
      record,
      batch: { ...last.batch, lines, omittedLines },
      originals: [...batches],
      order,
      terminalObserved,
      shouldReply: explicitMatch || (!last.batch.stillRunning && !terminalObserved),
    }
  }

  private isCurrent(notice: MonitorNotice): boolean {
    const { record, batch, originals, terminalObserved } = notice
    const pending = this.pending.get(record.id)
    return pending?.record === record && originals.every((entry) => pending.batches.includes(entry)) &&
      (!batch.stillRunning || !pending.batches.some((entry) => !entry.batch.stillRunning)) &&
      this.consumedExits.has(record) === terminalObserved &&
      batch.lines.every((line) => !this.consumedLines.has(line))
  }

  private commit(notice: MonitorNotice): void {
    const { record, batch, originals } = notice
    const pending = this.pending.get(record.id)
    if (!pending) return
    // Settle notification work without acknowledging the ring lines omitted from it.
    this.deliveredThrough.set(record.id, batch.batchSeq)
    pending.batches = pending.batches.filter((entry) => !originals.includes(entry))
    if (pending.batches.length === 0) this.pending.delete(record.id)
    this.deps.onSettled?.({
      monitorId: record.id,
      through: Math.max(0, ...originals.map((entry) => entry.batch.lines.at(-1)?.seq ?? 0)),
      batchSeq: batch.batchSeq,
      ended: !batch.stillRunning,
    })
  }

  /** Resolves when no delivery is on its way, so that every settled one has been reported. */
  async whenIdle(): Promise<void> {
    await Promise.allSettled(this.inFlightFlushes.values())
  }

  private suppressMonitors(monitorIds: readonly string[]): void {
    for (const monitorId of monitorIds) {
      this.pending.delete(monitorId)
      this.deliveredThrough.delete(monitorId)
      this.deps.onMonitorSuppressed?.(monitorId)
    }
  }

  private pendingFor(sessionID: string): PendingMonitorOutput[] {
    return [...this.pending.values()].filter(({ record }) => record.parentSessionId === sessionID)
  }

  private canForce(pending: PendingMonitorOutput): boolean {
    const ceiling = this.deps.maxActiveDeferMs
    return ceiling !== undefined && ceiling > 0 && pending.batches.some(({ batch, queuedAt }) =>
      !batch.stillRunning && this.now() - queuedAt >= ceiling)
  }

  private retry(sessionID: string, delayMs = this.deps.pendingRetryMs): void {
    const pending = this.pendingFor(sessionID)[0]
    if (pending) this.scheduleFlush(pending.record.id, delayMs)
  }

  private scheduleFlush(monitorId: string, delayMs: number): void {
    this.deps.scheduleFlush?.(monitorId, delayMs, () => this.flushMonitor(monitorId))
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }
}

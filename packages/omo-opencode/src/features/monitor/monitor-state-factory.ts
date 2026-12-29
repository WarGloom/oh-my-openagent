import type { PluginInput } from "@opencode-ai/plugin"

import { log } from "../../shared"
import type { MonitorBatcher } from "./batcher"
import type { MonitorFilter } from "./filter"
import { LineStream } from "./line-stream"
import type {
  DEFAULT_MONITOR_CONFIG,
  InternalMonitorState,
  MonitorInjector,
  MonitorManagerDeps,
  MonitorManagerOptions,
  MonitorPromptClient,
} from "./manager-internals"
import {
  MONITOR_OUTPUT_ACCEPTED_MESSAGE_SKEW_MS,
  MONITOR_OUTPUT_MAX_ACTIVE_DEFER_MS,
  MONITOR_OUTPUT_PENDING_RETRY_MS,
  MONITOR_OUTPUT_POST_DISPATCH_HOLD_MS,
  MONITOR_OUTPUT_USER_MESSAGE_IN_PROGRESS_WINDOW_MS,
} from "./manager-internals"
import { MonitorOutputInjector } from "./output-injector"
import type { MonitorSettlement } from "./output-injector-types"
import { createMonitorPipeline } from "./pipeline"
import { spawnMonitoredProcess, type MonitoredProcess } from "./process"
import { MonitorRingBuffer } from "./ring-buffer"
import type { MonitorRecord, OutputBatch } from "./types"

interface MonitorStateFactoryInput {
  record: MonitorRecord
  initiatorSessionId: string
  supervisorSessionId?: string
  hostManagedExit?: true
  monitoredProcess: MonitoredProcess
  filter: MonitorFilter
  ring: MonitorRingBuffer
  batcher: MonitorBatcher
  injector: MonitorInjector
  config: typeof DEFAULT_MONITOR_CONFIG
  logger: typeof log
  deliveredSeq?: number
}

export function createMonitorState(input: MonitorStateFactoryInput): InternalMonitorState {
  const { record, initiatorSessionId, monitoredProcess, filter, ring, batcher, injector, config, logger } = input

  const pipeline = createMonitorPipeline(
    {
      lineStream: {
        stdout: new LineStream({ lineMaxBytes: config.line_max_bytes }),
        stderr: new LineStream({ lineMaxBytes: config.line_max_bytes }),
      },
      filter,
      ring,
      batcher,
    },
    {
      stdout: monitoredProcess.stdout,
      stderr: monitoredProcess.stderr,
      log: (error) => logger("[monitor] pipeline error", error),
      deliveredSeq: input.deliveredSeq,
    },
  )

  const state: InternalMonitorState = {
    record,
    initiatorSessionId,
    ...(input.supervisorSessionId !== undefined ? { supervisorSessionId: input.supervisorSessionId } : {}),
    ...(input.hostManagedExit ? { hostManagedExit: true as const } : {}),
    process: monitoredProcess,
    ring,
    batcher,
    pipeline,
    injector,
    stopped: false,
  }

  const firstRetainedMatch = () => state.ring.firstRetainedMatch()
  pipeline.onBatch((batch) => {
    if (state.stopped || state.record.status === "stopped") {
      return
    }

    const stillRunning = state.record.status === "running" || state.record.status === "starting"
    const outputBatch: OutputBatch = {
      ...batch,
      monitorId: state.record.id,
      stillRunning,
      ...(filter.explicitPattern && batch.lines.length > 0 ? { patternMatched: true } : {}),
      ...(state.hostManagedExit && !stillRunning ? { suppressReply: true as const } : {}),
    }
    state.record.counters = state.ring.getCounters()
    state.injector.queueBatch(state.record, outputBatch, firstRetainedMatch)
  })

  return state
}

export function observeProcessExit(
  state: InternalMonitorState,
  logger: typeof log,
  onTerminal: (parentSessionId: string) => void,
  onHostManagedExit?: (monitorId: string) => void,
): void {
  const flushAndFinish = (failureContext: string): void => {
    state.batcher.flushNow({ allowEmpty: !state.hostManagedExit })
    state.batcher.destroy()
    const hasPending = (state.injector.getPendingBatches?.(state.record.id).length ?? 0) > 0
    if (state.hostManagedExit && !hasPending) {
      onHostManagedExit?.(state.record.id)
    } else {
      void state.injector.flushMonitor(state.record.id).catch((flushError) => {
        logger(failureContext, {
          monitorId: state.record.id,
          error: flushError,
        })
      })
    }
    onTerminal(state.record.parentSessionId)
  }

  void state.process.exited
    .then((result) => {
      if (state.record.status === "stopped") {
        return
      }

      state.pipeline.stop()
      state.record.status = result.terminationReason === "lost" ? "failed" : "exited"
      if (result.code !== null) {
        state.record.exitCode = result.code
      }
      if (result.signal !== null) {
        state.record.signal = result.signal
      }
      state.record.terminationReason = result.terminationReason
      if (result.terminationReason === "timeout") {
        state.record.maxRuntimeMs = result.maxRuntimeMs
      }
      state.record.counters = state.ring.getCounters()
      flushAndFinish("[monitor] Failed to flush monitor output after process exit")
    })
    .catch((error) => {
      if (state.record.status === "stopped") {
        return
      }

      state.pipeline.stop()
      state.record.status = "failed"
      logger("[monitor] monitored process failed", { monitorId: state.record.id, error })
      flushAndFinish("[monitor] Failed to flush monitor output after process failure")
    })
}

export function spawnMonitorProcess(
  deps: MonitorManagerDeps | undefined,
  input: Parameters<typeof spawnMonitoredProcess>[0],
): MonitoredProcess {
  const spawn = deps?.spawnMonitoredProcess ?? spawnMonitoredProcess
  return spawn(input, {
    setTimer(fn, ms) {
      const timer = setTimeout(fn, ms)
      timer.unref?.()
      return timer
    },
    clearTimer(handle) {
      clearTimeout(handle)
    },
  })
}

export function createMonitorInjector(
  options: Pick<MonitorManagerOptions, "pluginContext" | "nativeSteerDelivery"> & {
    readonly config: typeof DEFAULT_MONITOR_CONFIG
  },
  scheduleFlush: (monitorId: string, delayMs: number, operation: () => Promise<void>) => void,
  onSettled: (settled: MonitorSettlement) => void,
): MonitorInjector {
  const { pluginContext } = options

  return new MonitorOutputInjector({
    client: pluginContext.client as unknown as MonitorPromptClient,
    directory: pluginContext.directory,
    pendingRetryMs: MONITOR_OUTPUT_PENDING_RETRY_MS,
    acceptedMessageSkewMs: MONITOR_OUTPUT_ACCEPTED_MESSAGE_SKEW_MS,
    userMessageInProgressWindowMs: MONITOR_OUTPUT_USER_MESSAGE_IN_PROGRESS_WINDOW_MS,
    postDispatchHoldMs: MONITOR_OUTPUT_POST_DISPATCH_HOLD_MS,
    maxActiveDeferMs: MONITOR_OUTPUT_MAX_ACTIVE_DEFER_MS,
    batchLimits: { lines: options.config.batch_max_lines, bytes: options.config.batch_max_bytes },
    ...(options.nativeSteerDelivery === true ? { nativeSteerDelivery: true } : {}),
    scheduleFlush,
    onSettled,
  })
}

import { describe, expect, test } from "bun:test"

import { hasInternalNoReplyMarker } from "../../shared"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createMonitorOutput } from "../../tools/monitor/monitor-output"
import { MonitorBatcher } from "./batcher"
import { createMonitorFilter } from "./filter"
import { MonitorManager } from "./manager"
import { DEFAULT_MONITOR_CONFIG } from "./manager-internals"
import { createMonitorState } from "./monitor-state-factory"
import { MonitorOutputInjector } from "./output-injector"
import { MonitorRingBuffer } from "./ring-buffer"
import type { ExitResult } from "./process"
import type {
  InternalPromptDispatchResult,
  PromptAsyncInput,
  PromptDispatchClient,
} from "@oh-my-opencode/utils/prompt-async-gate/types"
import type { MonitorCounters, MonitorRecord, OutputBatch } from "./types"

type DispatchCall = {
  source: string
  input: PromptAsyncInput
  checkStatus?: boolean
  checkToolState?: boolean
}

const baseCounters = {
  totalLines: 1,
  matchedLines: 1,
  unmatchedLines: 0,
  droppedMatched: 0,
  droppedUnmatched: 0,
  bytesDropped: 0,
  lastSequence: 1,
} satisfies MonitorCounters

function createRecord(overrides: Partial<MonitorRecord> = {}): MonitorRecord {
  return {
    id: "mon_1",
    command: "make build",
    label: "build watcher",
    mode: "idle",
    parentSessionId: "parent-1",
    startedAt: new Date("2026-08-02T16:00:00.000Z"),
    status: "exited",
    exitCode: 1,
    counters: baseCounters,
    ...overrides,
  }
}

function createBatch(batchSeq: number, stillRunning: boolean): OutputBatch {
  return {
    monitorId: "mon_1",
    batchSeq,
    lines: [{ stream: "stderr", seq: batchSeq, text: "build failed" }],
    stillRunning,
  }
}

function createHarness(
  opts: {
    active?: boolean
    maxActiveDeferMs?: number
    assistantStepInFlight?: boolean
    nativeSteerDelivery?: boolean
    onBatchQueued?: () => void
    batchLimits?: { readonly lines: number; readonly bytes: number }
  } = {},
): {
  injector: MonitorOutputInjector
  calls: DispatchCall[]
    advance(ms: number): void
    setActive(active: boolean): void
} {
    let active = opts.active ?? false
  const calls: DispatchCall[] = []
  let currentTime = 1_000

  const client = {
    session: {
      status: async () => ({ data: { "parent-1": { type: active ? "busy" : "idle" } } }),
      // An in-flight step has no finish and no output yet: the legacy transcript gate blocks on it.
      messages: async () => ({ data: opts.assistantStepInFlight ? [{ info: { role: "assistant" }, parts: [] }] : [] }),
      promptAsync: async (_input: PromptAsyncInput) => ({ ok: true }),
    },
  } satisfies PromptDispatchClient & {
    session: {
      status: () => Promise<unknown>
      messages: (input: { path: { id: string }; query: { directory: string } }) => Promise<unknown>
      promptAsync: (input: PromptAsyncInput) => Promise<unknown>
    }
  }

  const injector = new MonitorOutputInjector({
    client,
    directory: "/repo",
    pendingRetryMs: 25,
    acceptedMessageSkewMs: 50,
    userMessageInProgressWindowMs: 500,
    postDispatchHoldMs: 250,
    ...(opts.maxActiveDeferMs === undefined ? {} : { maxActiveDeferMs: opts.maxActiveDeferMs }),
    ...(opts.nativeSteerDelivery === undefined ? {} : { nativeSteerDelivery: opts.nativeSteerDelivery }),
    ...(opts.batchLimits === undefined ? {} : { batchLimits: opts.batchLimits }),
    now: () => currentTime,
    settleAfterSessionIdle: async () => {},
    dispatchInternalPrompt: async (args): Promise<InternalPromptDispatchResult> => {
      calls.push({
        source: args.source,
        input: args.input,
        checkStatus: args.checkStatus,
        checkToolState: args.checkToolState,
      })
      return { status: "dispatched", response: { ok: true } }
    },
      scheduleFlush: (_id, delay) => {
        if (delay === 0) opts.onBatchQueued?.()
      },
  })

  return {
    injector,
      calls,
      setActive(next) { active = next },
    advance(ms: number): void {
      currentTime += ms
    },
  }
}

function firstPartText(call: DispatchCall): string {
  const part = call.input.body.parts?.[0] as { text?: string } | undefined
  return part?.text ?? ""
}

describe("monitor terminal batch parent wake", () => {
  test("terminal batch dispatches as a reply-producing prompt", async () => {
    const harness = createHarness()

    harness.injector.queueBatch(createRecord(), createBatch(1, false))
    await harness.injector.flushMonitor("mon_1")

    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]?.input.body.noReply).toBe(false)
    expect(hasInternalNoReplyMarker(firstPartText(harness.calls[0] as DispatchCall))).toBe(false)
  })

  test.each([
    { pattern: undefined, noReply: true },
    { pattern: "^build failed$", noReply: false },
  ])("streaming output with pattern $pattern dispatches with noReply=$noReply", async ({ pattern, noReply }) => {
    // given
    const harness = createHarness()
    const batchReady = Promise.withResolvers<void>()
    const { filter } = createMonitorFilter(pattern, { patternMaxLength: 512 })
    if (!filter) throw new Error("Expected a valid fixture filter")
    const record = createRecord({ status: "running", exitCode: undefined })
    const state = createMonitorState({
      record,
      monitoredProcess: {
        stdout: new ReadableStream<Uint8Array>({ start: (stream) => {
          stream.enqueue(new TextEncoder().encode("build failed\n"))
          stream.close()
        } }),
        stderr: new ReadableStream<Uint8Array>({ start: (stream) => stream.close() }),
        exited: new Promise(() => {}),
        kill: () => {},
      },
      filter,
      ring: new MonitorRingBuffer({ ringMaxLines: 10 }),
      batcher: new MonitorBatcher({ batchMaxLines: 1, batchMaxBytes: 1024, flushIntervalMs: 0 }),
      injector: {
        queueBatch: (record, batch) => {
          harness.injector.queueBatch(record, batch)
          batchReady.resolve()
        },
        flushMonitor: (id) => harness.injector.flushMonitor(id),
      },
      config: DEFAULT_MONITOR_CONFIG,
      logger: () => {},
    })

    // when
    await batchReady.promise
    await harness.injector.flushMonitor(record.id)
    state.pipeline.stop()

    // then
    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]?.input.body.noReply).toBe(noReply)
    const call = harness.calls[0]
    expect(call && hasInternalNoReplyMarker(firstPartText(call))).toBe(noReply)
  })

  test("terminal batch over the active defer ceiling dispatches while the parent is busy", async () => {
    const harness = createHarness({ active: true, maxActiveDeferMs: 60_000 })

    harness.injector.queueBatch(createRecord(), createBatch(1, false))
    await harness.injector.flushMonitor("mon_1")
    expect(harness.calls).toHaveLength(0)

    harness.advance(60_000)
    await harness.injector.flushMonitor("mon_1")

    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]?.input.body.noReply).toBe(false)
    expect(harness.calls[0]?.checkStatus).toBe(false)
  })

  test("streaming batch is never force dispatched while the parent is busy", async () => {
    const harness = createHarness({ active: true, maxActiveDeferMs: 60_000 })

    harness.injector.queueBatch(createRecord({ status: "running", exitCode: undefined }), createBatch(1, true))
    harness.advance(600_000)
    await harness.injector.flushMonitor("mon_1")

    expect(harness.calls).toHaveLength(0)
  })

  test("over-ceiling terminal delivery includes earlier pending output without a later running notice", async () => {
    const harness = createHarness({ active: true, maxActiveDeferMs: 60_000 })
    const runningRecord = createRecord({ status: "running", exitCode: undefined })

    harness.injector.queueBatch(runningRecord, createBatch(1, true))
    harness.injector.queueBatch(runningRecord, createBatch(2, true))
    harness.injector.queueBatch(createRecord(), createBatch(3, false))
    harness.advance(60_000)

    await harness.injector.flushMonitor("mon_1")

    expect(harness.calls).toHaveLength(1)
    expect(harness.calls[0]?.source).toBe("monitor-output:mon_1:batch-3")
    expect(harness.calls[0]?.input.body.noReply).toBe(false)
    expect(harness.calls[0]?.checkStatus).toBe(false)
    const text = firstPartText(harness.calls[0] as DispatchCall)
    expect([...text.matchAll(/\[stderr seq=(\d+)\]/g)].map((m) => m[1])).toEqual(["1", "2", "3"])
    expect(text).not.toContain("Status: running")
    expect(harness.injector.getPendingBatches("mon_1")).toEqual([])
  })

  test.each([
    { boundary: "UTF-8 bytes", lines: 3, bytes: 1024, text: "é".repeat(350), shown: ["1"] },
    { boundary: "line count", lines: 2, bytes: 4096, text: "match", shown: ["1", "2"] },
    { boundary: "one oversized line", lines: 3, bytes: 1024, text: "a".repeat(1025), shown: ["1"] },
  ])("merged terminal notice respects $boundary without waking again for omitted lines", async ({ lines, bytes, text, shown }) => {
    const harness = createHarness({ batchLimits: { lines, bytes } })
    const running = createRecord({ status: "running", exitCode: undefined })
    const ring = new MonitorRingBuffer({ ringMaxLines: 10 })
    for (const seq of [1, 2, 3]) {
      const line = { stream: "stderr", seq, text, capturedAt: 1_000 + seq } as const
      ring.push(line, true)
      harness.injector.queueBatch(seq < 3 ? running : createRecord(), {
        ...createBatch(seq, seq < 3),
        lines: [line],
      }, () => ring.firstRetainedMatch())
    }

    await harness.injector.flushMonitor(running.id)
    await harness.injector.flushMonitor(running.id)

    expect(harness.calls).toHaveLength(1)
    const call = harness.calls[0]
    if (!call) throw new Error("Expected a terminal wake")
    const content = firstPartText(call)
    expect([...content.matchAll(/\[stderr seq=(\d+)\]/g)].map((match) => match[1])).toEqual(shown)
    expect(content).toContain(`omitted: ${3 - shown.length} retained lines; use monitor_output`)
    expect(content).toContain("Status: exited (code=1)")
    expect(call.input.body.noReply).toBe(false)
    expect(ring.query({ stream: "matched" }).lines.map((line) => line.seq)).toEqual([1, 2, 3])
  })

  test.each([false, true])("one wake carries eligible monitor notices in capture order (busy: %s)", async (active) => {
    const harness = createHarness({ active, maxActiveDeferMs: 60_000 })
    for (const [id, parentSessionId, capturedAt] of [
      ["mon_later", "parent-1", 2_000],
      ["mon_other", "parent-2", 500],
      ["mon_earlier", "parent-1", 1_000],
    ] as const) {
      harness.injector.queueBatch(createRecord({ id, parentSessionId }), {
        ...createBatch(1, false),
        monitorId: id,
        lines: [{ stream: "stdout", seq: 1, text: id, capturedAt }],
      })
    }
    if (active) {
      const running = createRecord({ id: "mon_running", status: "running" })
      harness.injector.queueBatch(running, { ...createBatch(1, true), monitorId: running.id })
      harness.advance(60_000)
    }

    await harness.injector.flushMonitor("mon_later")

    expect(harness.calls).toHaveLength(1)
    const call = harness.calls[0]
    const text = call?.input.body.parts?.map((part) => "text" in part ? part.text : "").join("\n") ?? ""
    expect([...text.matchAll(/^monitor_id: (.+)$/gm)].map((match) => match[1])).toEqual(["mon_earlier", "mon_later"])
    expect(call?.input.path.id).toBe("parent-1")
    expect(call?.input.body.noReply).toBe(false)
    expect(harness.injector.hasPendingTerminalOutput("mon_other")).toBe(true)
    if (active) expect(harness.injector.getPendingBatches("mon_running")).toHaveLength(1)
  })

  test.each([
    { terminalRead: false, stream: "matched", limit: 1, unread: ["1"] },
    { terminalRead: true, stream: "unmatched", limit: 1, unread: ["1", "3"] },
    { terminalRead: false, stream: "matched", limit: 2, unread: [] },
    { terminalRead: true, stream: "matched", limit: 2, unread: [] },
  ] as const)("monitor_output acknowledges only the selected lines and observed exit ($terminalRead, $stream, $limit)", async ({
    terminalRead, stream, limit, unread,
  }) => {
    const queued = Promise.withResolvers<void>()
    const terminal = Promise.withResolvers<void>()
    const exited = Promise.withResolvers<ExitResult>()
    const harness = createHarness({ active: true, onBatchQueued: () => {
      queued.resolve()
      if (harness.injector.hasPendingTerminalOutput("mon_read")) terminal.resolve()
    } })
    const manager = new MonitorManager({
      pluginContext: unsafeTestValue({ client: {}, directory: "/repo" }),
      config: { batch_max_lines: 2 },
      deps: {
        randomId: () => "mon_read",
        spawnMonitoredProcess: () => ({
          stdout: new ReadableStream({ start(controller) {
            controller.enqueue(new TextEncoder().encode("match one\nignore\nmatch three\n"))
            controller.close()
          } }),
          stderr: new ReadableStream({ start(controller) { controller.close() } }),
          exited: exited.promise,
          kill: () => {},
        }),
        createInjector: () => harness.injector,
        registerManagerForCleanup: () => {},
        unregisterManagerForCleanup: () => {},
      },
    })
    const tool = createMonitorOutput(manager)
    const read = () => tool.execute({ monitor_id: "mon_read", stream, limit }, unsafeTestValue({ sessionID: "parent-1" }))
    try {
      await manager.start({ command: "watch", parentSessionId: "parent-1", matchPattern: "^match" })
      await queued.promise
      if (terminalRead) {
        exited.resolve({ code: 7, signal: null })
        await terminal.promise
      }
      const observed = await read()
      if (!terminalRead) {
        exited.resolve({ code: 7, signal: null })
        await terminal.promise
      }
      harness.setActive(false)
      await harness.injector.flushMonitor("mon_read")

      expect(harness.calls).toHaveLength(terminalRead && unread.length === 0 ? 0 : 1)
      const call = harness.calls[0]
      const text = call ? firstPartText(call) : ""
      expect([...text.matchAll(/\[stdout seq=(\d+)\]/g)].map((match) => match[1])).toEqual([...unread])
      if (call) expect(text).toContain("Status: exited (code=7)")
      if (terminalRead) expect(typeof observed === "string" && JSON.parse(observed).exitCode).toBe(7)
      expect(manager.getOutput("mon_read", {}).lines.map((line) => line.seq)).toEqual([1, 2, 3])
    } finally {
      await manager.shutdown()
    }
  }, 2_000)

  test("ceiling is opt-in: an omitted maxActiveDeferMs keeps the unbounded legacy deferral", async () => {
    const harness = createHarness({ active: true })

    harness.injector.queueBatch(createRecord(), createBatch(1, false))
    harness.advance(600_000)
    await harness.injector.flushMonitor("mon_1")

    expect(harness.calls).toHaveLength(0)
  })

  test.each([
    [true, 1],
    [false, 0],
  ] as const)(
    "native steer delivery %s: over-ceiling terminal batch during an in-flight step dispatches %d times",
    async (nativeSteerDelivery, dispatched) => {
      const harness = createHarness({
        active: true,
        maxActiveDeferMs: 60_000,
        assistantStepInFlight: true,
        nativeSteerDelivery,
      })

      harness.injector.queueBatch(createRecord(), createBatch(1, false))
      await harness.injector.flushMonitor("mon_1")
      expect(harness.calls).toHaveLength(0)

      harness.advance(60_000)
      await harness.injector.flushMonitor("mon_1")

      expect(harness.calls).toHaveLength(dispatched)
      if (dispatched === 1) {
        expect(harness.calls[0]?.input.body.noReply).toBe(false)
        expect(harness.calls[0]?.checkStatus).toBe(false)
        expect(harness.calls[0]?.checkToolState).toBe(false)
      }
    },
  )

  test("native steer delivery never force dispatches a streaming batch during an in-flight step", async () => {
    const harness = createHarness({
      active: true,
      maxActiveDeferMs: 60_000,
      assistantStepInFlight: true,
      nativeSteerDelivery: true,
    })

    harness.injector.queueBatch(createRecord({ status: "running", exitCode: undefined }), createBatch(1, true))
    harness.advance(600_000)
    await harness.injector.flushMonitor("mon_1")

    expect(harness.calls).toHaveLength(0)
  })

  test("native steer delivery keeps the transcript gate for an idle parent", async () => {
    const harness = createHarness({ assistantStepInFlight: true, nativeSteerDelivery: true })

    harness.injector.queueBatch(createRecord(), createBatch(1, false))
    await harness.injector.flushMonitor("mon_1")

    expect(harness.calls).toHaveLength(0)
  })
})

describe("terminal batch is produced even when the buffer is already drained", () => {
  function createBatcher(): { batcher: MonitorBatcher; batches: OutputBatch[] } {
    const batches: OutputBatch[] = []
    const batcher = new MonitorBatcher({ batchMaxLines: 50, batchMaxBytes: 16384, flushIntervalMs: 0 })
    batcher.onBatch((batch) => {
      batches.push(batch)
    })
    return { batcher, batches }
  }

  test("an empty buffer stays silent by default", () => {
    const { batcher, batches } = createBatcher()

    batcher.flushNow()

    expect(batches).toHaveLength(0)
  })

  test("allowEmpty emits a zero-line batch so the exit envelope still reaches the parent", () => {
    const { batcher, batches } = createBatcher()

    batcher.flushNow({ allowEmpty: true })

    expect(batches).toHaveLength(1)
    expect(batches[0]?.lines).toHaveLength(0)
    expect(batches[0]?.batchSeq).toBe(1)
  })

  test("allowEmpty after a drained buffer keeps batchSeq monotonic", () => {
    const { batcher, batches } = createBatcher()

    batcher.push({ stream: "stdout", seq: 1, text: "QA_BUILD_LINE" })
    batcher.flushNow()
    batcher.flushNow({ allowEmpty: true })

    expect(batches.map((b) => b.batchSeq)).toEqual([1, 2])
    expect(batches[0]?.lines).toHaveLength(1)
    expect(batches[1]?.lines).toHaveLength(0)
  })
})

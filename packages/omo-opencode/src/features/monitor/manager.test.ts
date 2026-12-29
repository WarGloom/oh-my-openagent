/// <reference types="bun-types" />

import { afterEach, describe, expect, mock, test } from "bun:test"

import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { subagentSessions } from "../claude-code-session-state"
import { _resetForTesting as resetProcessCleanupForTesting } from "../background-agent/process-cleanup"
import { MonitorCapacityError, MonitorManager, createMonitorManager } from "./manager"
import type { ExitResult, MonitoredProcess } from "./process"
import type { MonitorCounters, MonitorRecord, OutputBatch } from "./types"

type FakeTimerHandle = number

interface FakeTimer {
  id: FakeTimerHandle
  fn: () => void
  ms: number
  cleared: boolean
}

interface FakeInjector {
  queueBatch(record: MonitorRecord, batch: OutputBatch): void
  flushMonitor(monitorId: string): Promise<void>
  queued: Array<{ record: MonitorRecord; batch: OutputBatch }>
  flushed: string[]
}

function createEmptyStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  })
}

function createNeverExitingProcess(killCalls: string[]): MonitoredProcess {
  return {
    kill(signal = "SIGTERM") {
      killCalls.push(signal)
    },
    exited: new Promise(() => {}),
    stdout: createEmptyStream(),
    stderr: createEmptyStream(),
  }
}

function createFakeScheduler(): {
  setTimer(fn: () => void, ms: number): FakeTimerHandle
  clearTimer(handle: FakeTimerHandle): void
  activeTimerCount(): number
  timers: FakeTimer[]
} {
  let nextId = 1
  const timers: FakeTimer[] = []

  return {
    setTimer(fn, ms) {
      const id = nextId
      nextId += 1
      timers.push({ id, fn, ms, cleared: false })
      return id
    },
    clearTimer(handle) {
      const timer = timers.find((entry) => entry.id === handle)
      if (timer) {
        timer.cleared = true
      }
    },
    activeTimerCount() {
      return timers.filter((timer) => !timer.cleared).length
    },
    timers,
  }
}

function createFakeInjector(): FakeInjector {
  return {
    queued: [],
    flushed: [],
    queueBatch(record, batch) {
      this.queued.push({ record, batch })
    },
    async flushMonitor(monitorId) {
      this.flushed.push(monitorId)
    },
  }
}

function createManagerHarness(
  opts: {
    maxMonitorsPerSession?: number
    isBackgroundSession?: (sessionId: string) => boolean
    getSessionParent?: (sessionId: string) => Promise<string | undefined>
  } = {},
) {
  const killCallsByCommand = new Map<string, string[]>()
  const injectorsByMonitorId = new Map<string, FakeInjector>()
  const scheduler = createFakeScheduler()
  const spawnCalls: string[] = []

  const manager = new MonitorManager({
    pluginContext: unsafeTestValue({ client: {}, directory: "/repo" }),
    config: {
      max_monitors_per_session: opts.maxMonitorsPerSession ?? 3,
      max_runtime_ms: 60_000,
      batch_max_lines: 3,
      batch_max_bytes: 1024,
      flush_interval_ms: 1000,
      ring_max_lines: 20,
      line_max_bytes: 1024,
      pattern_max_length: 512,
    },
    deps: {
      randomId: (() => {
        let nextId = 1
        return () => `mon_test${nextId++}`
      })(),
      isBackgroundSession: opts.isBackgroundSession,
      getSessionParent: opts.getSessionParent,
      spawnMonitoredProcess(input) {
        spawnCalls.push(input.command)
        const killCalls: string[] = []
        killCallsByCommand.set(input.command, killCalls)
        return createNeverExitingProcess(killCalls)
      },
      createInjector(record, scheduleFlush) {
        const injector = createFakeInjector()
        injectorsByMonitorId.set(record.id, injector)
        scheduleFlush(record.id, 1000, async () => {})
        return injector
      },
      scheduler: {
        setTimer: scheduler.setTimer,
        clearTimer: scheduler.clearTimer,
        now: () => 0,
      },
      registerManagerForCleanup: () => {},
      unregisterManagerForCleanup: () => {},
      log: () => {},
    },
  })

  return { manager, killCallsByCommand, injectorsByMonitorId, scheduler, spawnCalls }
}

async function startMonitor(manager: MonitorManager, command: string, sessionId: string): Promise<MonitorRecord> {
  return manager.start({
    command,
    label: command,
    parentSessionId: sessionId,
    parentMessageId: `msg-${command}`,
  })
}

async function expectRejectsWithMessage(promise: Promise<unknown>, message: string): Promise<void> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain(message)
    return
  }

  throw new Error(`Expected promise to reject with ${message}`)
}

function createCounters(): MonitorCounters {
  return {
    totalLines: 0,
    matchedLines: 0,
    unmatchedLines: 0,
    droppedMatched: 0,
    droppedUnmatched: 0,
    bytesDropped: 0,
    lastSequence: 0,
  }
}

async function drainMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  subagentSessions.clear()
  resetProcessCleanupForTesting()
})

describe("MonitorManager", () => {
  describe("#given a per-session monitor cap", () => {
    test("#when start would exceed max_monitors_per_session #then it rejects and spawns nothing extra", async () => {
      // given
      const { manager, spawnCalls } = createManagerHarness({ maxMonitorsPerSession: 3 })
      await startMonitor(manager, "cmd-1", "s1")
      await startMonitor(manager, "cmd-2", "s1")
      await startMonitor(manager, "cmd-3", "s1")

      // when
      const rejectedStart = manager.start({ command: "cmd-4", parentSessionId: "s1" })

      // then
      await expect(rejectedStart).rejects.toMatchObject({
        name: "MonitorCapacityError",
        activeCount: 3,
        limit: 3,
      } satisfies Partial<MonitorCapacityError>)
      expect(spawnCalls).toEqual(["cmd-1", "cmd-2", "cmd-3"])
      expect(manager.list("s1")).toHaveLength(3)
    })
  })

  describe("#given a running monitor", () => {
    test("#when stop is called twice #then it kills the process group once and remains stopped", async () => {
      // given
      const { manager, killCallsByCommand } = createManagerHarness()
      const changes: Array<{ sessionID: string; statuses: string[] }> = []
      const unsubscribe = manager.onVisibleChange((sessionID) =>
        changes.push({ sessionID, statuses: manager.list(sessionID).map((record) => record.status) }),
      )
      const record = await startMonitor(manager, "long-running", "s1")

      // when
      await manager.stop(record.id)
      await manager.stop(record.id)

      // then
      expect(killCallsByCommand.get("long-running")).toEqual(["SIGTERM"])
      expect(manager.get(record.id)?.status).toBe("stopped")
      expect(changes).toEqual([
        { sessionID: "s1", statuses: ["running"] },
        { sessionID: "s1", statuses: ["stopped"] },
      ])
      const pending = manager.stopSessionMonitors("s1")
      unsubscribe()
      unsubscribe()
      await pending
      expect(changes).toHaveLength(2)
    })
  })

  describe("#given monitors in two parent sessions", () => {
    test("#when querying active counts #then monitor-only session IDs and counts stay scoped through stop", async () => {
      // given
      const { manager } = createManagerHarness()
      const first = await startMonitor(manager, "s1-a", "s1")
      await startMonitor(manager, "s1-b", "s1")
      await startMonitor(manager, "s2-a", "s2")

      // when
      const before = manager.getActiveMonitorCounts()
      await manager.stop(first.id)
      const after = manager.getActiveMonitorCounts()

      // then
      expect([...before]).toEqual([
        ["s1", 2],
        ["s2", 1],
      ])
      expect([...after]).toEqual([
        ["s1", 1],
        ["s2", 1],
      ])
      expect([...manager.getActiveMonitorLabels()]).toEqual([
        ["s1", ["s1-b"]],
        ["s2", ["s2-a"]],
      ])
      expect(manager.hasMonitorWork("missing")).toBe(false)
      expect(manager.hasMonitorWork("s2")).toBe(true)
    })

    test("#when a monitor is starting #then it still blocks goal work and appears in the count", async () => {
      // given
      const { manager } = createManagerHarness()
      const monitor = await startMonitor(manager, "starting-cmd", "s1")
      const internal = manager as unknown as { monitors: Map<string, { record: MonitorRecord }> }
      const state = internal.monitors.get(monitor.id)
      if (!state) throw new Error("monitor fixture missing")
      state.record.status = "starting"

      // when
      const counts = manager.getActiveMonitorCounts()

      // then
      expect(counts.get("s1")).toBe(1)
      expect(manager.hasMonitorWork("s1")).toBe(true)
    })

    test("#when session.idle is handled #then it flushes only that session's injectors", async () => {
      // given
      const { manager, injectorsByMonitorId } = createManagerHarness()
      const s1Record = await startMonitor(manager, "s1-cmd", "s1")
      const s2Record = await startMonitor(manager, "s2-cmd", "s2")

      // when
      manager.handleEvent({ type: "session.idle", sessionId: "s1" })
      await Promise.resolve()

      // then
      expect(injectorsByMonitorId.get(s1Record.id)?.flushed).toEqual([s1Record.id])
      expect(injectorsByMonitorId.get(s2Record.id)?.flushed).toEqual([])
    })

    test("#when stopSessionMonitors runs #then it kills every monitor for that session only", async () => {
      // given
      const { manager, killCallsByCommand } = createManagerHarness()
      await startMonitor(manager, "s1-a", "s1")
      await startMonitor(manager, "s1-b", "s1")
      await startMonitor(manager, "s2-a", "s2")

      const removals: string[] = []
      manager.onVisibleChange((sessionID) => {
        if (manager.list(sessionID).length === 0) removals.push(sessionID)
      })

      // when
      await manager.stopSessionMonitors("s1")

      // then
      expect(killCallsByCommand.get("s1-a")).toEqual(["SIGTERM"])
      expect(killCallsByCommand.get("s1-b")).toEqual(["SIGTERM"])
      expect(killCallsByCommand.get("s2-a")).toEqual([])
      expect(manager.list("s1")).toEqual([])
      expect(manager.list("s2").map((record) => record.status)).toEqual(["running"])
      expect(removals).toEqual(["s1", "s1"])
    })

    test("#when stopSessionMonitors runs #then it purges the session's monitor records from memory", async () => {
      // given
      const { manager } = createManagerHarness()
      await startMonitor(manager, "p1", "s1")
      await startMonitor(manager, "p2", "s1")
      await startMonitor(manager, "p3", "s1")
      const internal = manager as unknown as {
        monitors: Map<string, unknown>
        monitorsByParentSession: Map<string, Set<string>>
      }

      // when
      await manager.stopSessionMonitors("s1")

      // then
      expect(internal.monitors.size).toBe(0)
      expect(internal.monitorsByParentSession.get("s1")).toBeUndefined()
    })

    test("#when many monitors are started and stopped in one live session #then terminal records stay bounded", async () => {
      // given
      const { manager } = createManagerHarness({ maxMonitorsPerSession: 2 })
      const internal = manager as unknown as { monitors: Map<string, unknown> }
      const retained: string[][] = []
      manager.onVisibleChange((sessionID) => retained.push(manager.list(sessionID).map((record) => record.label)))

      // when
      for (let index = 0; index < 6; index += 1) {
        const record = await startMonitor(manager, `short-${index}`, "s1")
        await manager.stop(record.id)
      }

      // then
      expect(internal.monitors.size).toBeLessThanOrEqual(2)
      expect(retained.at(-1)).toEqual(["short-4", "short-5"])
      expect(retained).toHaveLength(16)
    })
  })

  describe("#given remaining monitors and active timers", () => {
    test("#when shutdown runs #then every process group is killed and timers are cleared", async () => {
      // given
      const { manager, killCallsByCommand, scheduler } = createManagerHarness()
      await startMonitor(manager, "s1-a", "s1")
      await startMonitor(manager, "s2-a", "s2")
      expect(scheduler.activeTimerCount()).toBeGreaterThan(0)

      // when
      await manager.shutdown()

      // then
      expect(killCallsByCommand.get("s1-a")).toEqual(["SIGTERM"])
      expect(killCallsByCommand.get("s2-a")).toEqual(["SIGTERM"])
      expect(scheduler.activeTimerCount()).toBe(0)
      expect(manager.list("s1")).toEqual([])
      expect(manager.list("s2")).toEqual([])
    })
  })

  describe("#given a background session id", () => {
    test("#when start is requested #then it rejects before spawning", async () => {
      // given
      const { manager, spawnCalls } = createManagerHarness({
        isBackgroundSession: (sessionId) => sessionId === "bg-session",
      })

      // when
      const rejectedStart = manager.start({ command: "should-not-run", parentSessionId: "bg-session" })

      // then
      await expectRejectsWithMessage(rejectedStart, "background session")
      expect(spawnCalls).toEqual([])
    })

  })

  describe("#given a monitor started by a child session", () => {
    test("#when parent and child access it #then the child owns delivery and capacity while the direct parent keeps visibility", async () => {
      // given
      const sessionParents = new Map([
        ["child", "parent"],
        ["sibling", "parent"],
      ])
      const { manager, spawnCalls } = createManagerHarness({
        maxMonitorsPerSession: 1,
        getSessionParent: async (sessionId) => sessionParents.get(sessionId),
      })
      subagentSessions.add("child")
      subagentSessions.add("sibling")
      const childRecord = await startMonitor(manager, "child-command", "child")
      const siblingRecord = await startMonitor(manager, "sibling-command", "sibling")

      // when
      const visibleToParent = manager.list("parent")
      const visibleToChild = manager.list("child")
      const visibleToSibling = manager.list("sibling")
      const childSecond = manager.start({ command: "child-second", parentSessionId: "child" })
      await expect(childSecond).rejects.toMatchObject({
        name: "MonitorCapacityError",
        activeCount: 1,
        limit: 1,
      } satisfies Partial<MonitorCapacityError>)
      const parentOwn = await startMonitor(manager, "parent-own", "parent")

      // then
      expect(childRecord.parentSessionId).toBe("child")
      expect(siblingRecord.parentSessionId).toBe("sibling")
      expect(visibleToParent.map((monitor) => monitor.id)).toEqual([childRecord.id, siblingRecord.id])
      expect(visibleToChild.map((monitor) => monitor.id)).toEqual([childRecord.id])
      expect(visibleToSibling.map((monitor) => monitor.id)).toEqual([siblingRecord.id])
      expect(manager.list("other")).toEqual([])
      expect(manager.getActiveMonitorCounts().get("child")).toBe(1)
      expect(manager.getActiveMonitorCounts().get("sibling")).toBe(1)
      expect(manager.getActiveMonitorCounts().get("parent")).toBe(1)
      expect(parentOwn.parentSessionId).toBe("parent")
      expect(spawnCalls).toEqual(["child-command", "sibling-command", "parent-own"])
    })

    test("#when parent reads child monitor_output before delivery #then parent read does not acknowledge child output", async () => {
      // given
      const sessionParents = new Map([["child", "parent"]])
      const acknowledged: Array<{ readonly lines: number; readonly terminal: boolean }> = []
      const visible: string[] = []
      let pushLine!: (chunk: Uint8Array) => void
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          pushLine = (chunk) => controller.enqueue(chunk)
        },
      })
      const manager = new MonitorManager({
        pluginContext: unsafeTestValue({ client: {}, directory: "/repo" }),
        deps: {
          getSessionParent: async (sessionId) => sessionParents.get(sessionId),
          spawnMonitoredProcess: () => ({
            stdout,
            stderr: new ReadableStream<Uint8Array>({ start() {} }),
            exited: new Promise<ExitResult>(() => {}),
            kill: () => {},
          }),
          createInjector: () => ({
            queueBatch: () => {},
            flushMonitor: async () => {},
            acknowledgeOutput(_record, lines, terminal) {
              acknowledged.push({ lines: lines.length, terminal })
            },
          }),
          registerManagerForCleanup: () => {},
          unregisterManagerForCleanup: () => {},
          log: () => {},
        },
      })
      manager.onVisibleChange((sessionID) => visible.push(sessionID))
      const record = await startMonitor(manager, "child-watch", "child")

      // when
      pushLine(new TextEncoder().encode("TOKEN=42\n"))
      await drainMicrotasks()
      const parentRead = manager.getOutput(record.id, { stream: "all" }, "parent")

      // then: parent read returns the line without acknowledging the child's output, and supervisor was notified
      expect(parentRead.lines.map((l) => l.text)).toEqual(["TOKEN=42"])
      expect(acknowledged).toEqual([])
      expect(visible).toContain("child")
      expect(visible).toContain("parent")

      // when: child itself reads monitor_output
      const childRead = manager.getOutput(record.id, { stream: "all" }, "child")

      // then: child read DOES acknowledge
      expect(childRead.lines.map((l) => l.text)).toEqual(["TOKEN=42"])
      expect(acknowledged).toEqual([{ lines: 1, terminal: false }])
    })
  })

  describe("#given a factory", () => {
    test("#when createMonitorManager runs #then it returns a MonitorManager instance", () => {
      // given
      const registerManagerForCleanup = mock(() => {})

      // when
      const manager = createMonitorManager({
        pluginContext: unsafeTestValue({ client: {}, directory: "/repo" }),
        deps: {
          registerManagerForCleanup,
          unregisterManagerForCleanup: () => {},
          log: () => {},
        },
      })

      // then
      expect(manager).toBeInstanceOf(MonitorManager)
      expect(registerManagerForCleanup).toHaveBeenCalledTimes(1)
      expect(manager.getOutput("missing", { stream: "all" })).toEqual({ lines: [], counters: createCounters() })
    })
  })

  describe("#given a monitor whose process exits", () => {
    function createExitHarness(maxMonitorsPerSession = 3) {
      let resolveExit!: (result: ExitResult) => void
      let rejectExit!: (error: unknown) => void
      const exited = new Promise<ExitResult>((resolve, reject) => {
        resolveExit = resolve
        rejectExit = reject
      })
      const flushed: string[] = []
      let terminalPending = false
      let spawnCount = 0
      const scheduler = createFakeScheduler()
      const manager = new MonitorManager({
        pluginContext: unsafeTestValue({ client: {}, directory: "/repo" }),
        config: {
          max_monitors_per_session: maxMonitorsPerSession,
          max_runtime_ms: 60_000,
          batch_max_lines: 3,
          batch_max_bytes: 1024,
          flush_interval_ms: 1000,
          ring_max_lines: 20,
          line_max_bytes: 1024,
          pattern_max_length: 512,
        },
        deps: {
          randomId: (() => {
            let nextId = 1
            return () => `mon_exit${nextId++}`
          })(),
          spawnMonitoredProcess() {
            spawnCount += 1
            return {
              kill() {},
              exited: spawnCount === 1 ? exited : new Promise<ExitResult>(() => {}),
              stdout: createEmptyStream(),
              stderr: createEmptyStream(),
            }
          },
          createInjector() {
            return {
              queueBatch(_record, batch) {
                if (!batch.stillRunning) terminalPending = true
              },
              async flushMonitor(monitorId: string) {
                flushed.push(monitorId)
              },
              hasPendingTerminalOutput: () => terminalPending,
            }
          },
          scheduler: {
            setTimer: scheduler.setTimer,
            clearTimer: scheduler.clearTimer,
            now: () => 0,
          },
          registerManagerForCleanup: () => {},
          unregisterManagerForCleanup: () => {},
          log: () => {},
        },
      })
      return {
        manager,
        resolveExit,
        rejectExit,
        flushed,
        markTerminalDelivered: () => {
          terminalPending = false
        },
      }
    }

    test("#when the process exits naturally #then the manager flushes the injector for final delivery", async () => {
      // given
      const { manager, resolveExit, flushed } = createExitHarness()
      const record = await startMonitor(manager, "exiting-cmd", "s1")
      const changes: Array<{ sessionID: string; record: MonitorRecord | undefined }> = []
      manager.onVisibleChange((sessionID) => changes.push({ sessionID, record: manager.get(record.id) }))

      // when
      resolveExit({ code: 0, signal: null })
      await drainMicrotasks()

      // then
      expect(flushed).toContain(record.id)
      expect(changes).toMatchObject([{ sessionID: "s1", record: { status: "exited", exitCode: 0 } }])
    })

    test("#when an exited monitor remains recorded #then it does not block a new start at capacity", async () => {
      // given
      const { manager, resolveExit } = createExitHarness(1)
      const first = await startMonitor(manager, "first", "s1")

      // when
      resolveExit({ code: 0, signal: null })
      await drainMicrotasks()
      const second = await startMonitor(manager, "second", "s1")

      // then
      expect(manager.get(first.id)?.status).toBe("exited")
      expect(second.status).toBe("running")
      expect(manager.getActiveMonitorCounts().get("s1")).toBe(1)
    })

    test("#when the watchdog exit resolves #then the record carries a distinct timeout reason", async () => {
      // given
      const { manager, resolveExit } = createExitHarness()
      const record = await startMonitor(manager, "watcher", "s1")

      // when
      resolveExit({ code: null, signal: "SIGALRM", terminationReason: "timeout", maxRuntimeMs: 25 })
      await drainMicrotasks()

      // then
      expect(manager.get(record.id)).toMatchObject({
        status: "exited",
        signal: "SIGALRM",
        terminationReason: "timeout",
        maxRuntimeMs: 25,
      })
    })

    test("#when exit output awaits delivery #then the goal stays blocked until delivery completes", async () => {
      // given
      const { manager, resolveExit, markTerminalDelivered } = createExitHarness()
      await startMonitor(manager, "exiting-cmd", "s1")
      expect(manager.hasMonitorWork("s1")).toBe(true)

      // when
      resolveExit({ code: 0, signal: null })
      await drainMicrotasks()
      const awaiting = manager.hasMonitorWork("s1")
      markTerminalDelivered()

      // then
      expect(manager.getActiveMonitorCounts().get("s1")).toBeUndefined()
      expect(awaiting).toBe(true)
      expect(manager.hasMonitorWork("s1")).toBe(false)
    })

    test("#when the process exit rejects #then the manager still flushes the injector for final delivery", async () => {
      // given
      const { manager, rejectExit, flushed } = createExitHarness()
      const record = await startMonitor(manager, "failing-cmd", "s1")
      const changes: string[] = []
      manager.onVisibleChange((sessionID) => changes.push(`${sessionID}:${manager.get(record.id)?.status}`))

      // when
      rejectExit(new Error("spawn failure"))
      await drainMicrotasks()

      // then
      expect(flushed).toContain(record.id)
      expect(changes).toEqual(["s1:failed"])
    })
  })
})

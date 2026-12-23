import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OhMyOpenCodeConfigSchema } from "../config/schema/oh-my-opencode-config"
import { createManagers, type Managers } from "../create-managers"
import { createRuntimeTmuxConfig } from "../create-runtime-tmux-config"
import { clearBackgroundTaskRegistryForTesting } from "../features/background-agent/task-registry"
import { createPluginDispose } from "../plugin-dispose"
import { createModelCacheState } from "../plugin-state"
import { createV2Setup } from "./create-v2-setup"
import { createFakePluginContext } from "./fake-plugin-context"
import type { V2StorageDomain, V2SyntheticInput } from "./context-types"
import { BackgroundManager } from "../features/background-agent/manager"
import { backgroundTaskRecord, encodeBackgroundTask } from "./background-task-record"
import {
  fixture as nativeFixture,
  cleanups as nativeCleanups,
  cleanupNativeFixtures,
  completedFixture,
} from "./native-subagent-jobs-test-fixture"
import { V2BackgroundLifecycle } from "./background-lifecycle"
import { TERMINAL_TASK_TTL_MS } from "../features/background-agent/constants"
import { createBackgroundOutput } from "../tools/background-task/create-background-output"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await cleanupNativeFixtures()
  clearBackgroundTaskRegistryForTesting()
})

async function fixture() {
  const start = V2BackgroundLifecycle.prototype.start
  let recovery: Promise<void> | undefined
  const starting = spyOn(V2BackgroundLifecycle.prototype, "start").mockImplementation(function (
    this: V2BackgroundLifecycle,
    signal,
  ) {
    recovery = start.call(this, signal)
    return recovery
  })
  const directory = mkdtempSync(join(tmpdir(), "omo-v2-native-"))
  const oldDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = join(directory, "data")
  const fake = createFakePluginContext({
    directory,
    sessionAgent: "Sisyphus",
    sessionInfo: { parentID: "parent", model: { providerID: "openai", id: "gpt-6.1-sol" } },
  })
  let childIdle = false
  let childRemoved = false
  const originalGet = fake.context.session.get
  const get = spyOn(fake.context.session, "get").mockImplementation(async (input) => {
    if (childRemoved && input.sessionID === "child")
      throw Object.assign(new Error("session removed"), { _tag: "Session.NotFoundError" })
    return {
      ...(await originalGet(input)),
      ...(input.sessionID === "parent" ? { parentID: undefined } : {}),
      ...(childIdle && input.sessionID === "child" ? { time: { created: 1, updated: 3, busy: 2, idle: 3 } } : {}),
    }
  })
  const promptWaiters: Array<() => void> = []
  const originalPrompt = fake.context.session.prompt
  const prompt = spyOn(fake.context.session, "prompt").mockImplementation(async (input) => {
    await originalPrompt(input)
    promptWaiters.shift()?.()
  })
  const nextPrompt = () =>
    new Promise<void>((resolve) => {
      promptWaiters.push(resolve)
    })
  const disk = new Map<string, Parameters<V2StorageDomain["set"]>[1]>()
  const storage: V2StorageDomain = {
    get: async (key) => structuredClone(disk.get(key)),
    set: async (key, value) => {
      disk.set(key, structuredClone(value))
    },
    remove: async (key) => {
      disk.delete(key)
    },
    scan: async ({ prefix }) => ({
      entries: [...disk]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key, value]) => ({ key, value: structuredClone(value) })),
    }),
  }
  const notices = new Map<string, V2SyntheticInput>()
  const synthetic = spyOn(fake.context.session, "synthetic").mockImplementation(async (input) => {
    if (input.id && !notices.has(input.id)) notices.set(input.id, input)
  })
  const generations: Managers[] = []
  const cleanupManagers: Array<{ shutdown: () => void | Promise<void> }> = []
  const config = OhMyOpenCodeConfigSchema.parse({
    tui: { sidebar: { enabled: false } },
    background_task: { defaultConcurrency: 1 },
  })
  const setup = createV2Setup({
    serverPlugin: async (input) => {
      const managers = createManagers({
        ctx: input,
        pluginConfig: config,
        tmuxConfig: createRuntimeTmuxConfig(config),
        modelCacheState: createModelCacheState(),
        backgroundNotificationHookEnabled: true,
        deps: {
          registerManagerForCleanupFn: (manager) => {
            cleanupManagers.push(manager)
          },
        },
      })
      generations.push(managers)
      return {
        event: async ({ event }) => {
          managers.backgroundManager.handleEvent(event)
        },
        dispose: createPluginDispose({ ...managers, disposeHooks: () => {} }),
      }
    },
  })
  const context = { ...fake.context, storage }
  let dispose = await setup(context)
  await recovery
  const manager = () => {
    const current = generations.at(-1)?.backgroundManager
    if (!current) throw new Error("background manager missing")
    return current
  }
  cleanups.push(async () => {
    await dispose()
    starting.mockRestore()
    for (const cleanup of cleanupManagers) await cleanup.shutdown()
    synthetic.mockRestore()
    get.mockRestore()
    prompt.mockRestore()
    if (oldDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = oldDataHome
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    fake,
    disk,
    synthetic,
    notices,
    manager,
    nextPrompt,
    setChildIdle: () => {
      childIdle = true
    },
    removeChild: () => {
      childRemoved = true
    },
    track: async () =>
      manager().trackTask({
        taskId: "bg_native",
        sessionId: "child",
        parentSessionId: "parent",
        agent: "Sisyphus",
        description: "native task",
        concurrencyKey: "openai/gpt-6.1-sol",
      }),
    reload: async (restart = false) => {
      const persisted = structuredClone(disk)
      await dispose()
      if (restart) {
        clearBackgroundTaskRegistryForTesting()
        disk.clear()
        for (const [key, value] of persisted) disk.set(key, value)
      }
      dispose = await setup(context)
      await recovery
    },
    reloadOverlapping: async () => {
      const oldDispose = dispose
      dispose = await setup(context)
      await recovery
      await oldDispose()
    },
    parentNotices: () => [...notices.values()].filter((notice) => notice.sessionID === "parent"),
  }
}

async function restartFinishedNativeTask(age: number, hostStatus: "completed" | "running" = "completed") {
  const f = await completedFixture()
  await f.manager.shutdown()
  clearBackgroundTaskRegistryForTesting()
  const storage = f.context.storage
  if (!storage) throw new Error("fake storage missing")
  const key = `background-task/${encodeURIComponent(f.context.location.directory)}/${f.task.id}`
  await storage.set(key, encodeBackgroundTask({ ...f.retained, completedAt: new Date(Date.now() - age) }))
  const receipt = f.rows.get(f.task.nativeAdmissionID ?? "")
  if (!receipt) throw new Error("native receipt missing")
  f.rows.set(receipt.admissionID, { ...receipt, status: hostStatus })
  const replayed = Promise.withResolvers<void>()
  const originalReady = f.domain.ready
  const ready = spyOn(f.domain, "ready").mockImplementation(async (input) => {
    const result = await originalReady(input)
    replayed.resolve()
    return result
  })
  nativeCleanups.push(() => ready.mockRestore())
  const lifecycle = new V2BackgroundLifecycle(f.context, storage)
  await lifecycle.load()
  const manager = new BackgroundManager({
    pluginContext: f.input,
    nativeJobs: f.createJobs(),
    nativeLifecycle: lifecycle,
    preserveSessionsOnShutdown: true,
  })
  nativeCleanups.push(() => manager.shutdown())
  lifecycle.connect(manager)
  await lifecycle.start()
  await replayed.promise
  return { ...f, manager, storage, key }
}

describe("V2 restart with finished native tasks", () => {
  it("lets scheduled work run between retained session reads", async () => {
    const f = await completedFixture()
    const storage = f.context.storage
    if (!storage) throw new Error("fake storage missing")
    const firstRead = Promise.withResolvers<void>()
    let reads = 0
    let readsAtNextTurn: number | undefined
    const lifecycle = new V2BackgroundLifecycle(
      {
        ...f.context,
        session: {
          ...f.context.session,
          get: async (input) => {
            if (++reads === 1) {
              setImmediate(() => {
                readsAtNextTurn = reads
                firstRead.resolve()
              })
            }
            return f.context.session.get(input)
          },
        },
      },
      {
        ...storage,
        scan: async () => ({
          entries: [f.retained, { ...f.retained, id: "another-retained-task" }].map((task) => ({
            key: task.id,
            value: encodeBackgroundTask(task),
          })),
        }),
      },
    )

    await lifecycle.load()
    await firstRead.promise
    expect(reads).toBe(2)
    expect(readsAtNextTurn).toBe(1)
  })

  it("#given a task past the cleanup age #when the server restarts #then its report is replayed and it stays reachable without being tracked", async () => {
    // given / when
    const f = await restartFinishedNativeTask(TERMINAL_TASK_TTL_MS + 60_000)
    // then
    expect(f.ready).toEqual(["1"])
    expect(f.manager.findBySession(f.sessionID)).toBeUndefined()
    expect(await f.storage.get(f.key)).toBeDefined()
    const output = await createBackgroundOutput(f.manager, {
      session: {
        messages: async () => [{ info: { role: "assistant" }, parts: [{ type: "text", text: "stored answer" }] }],
      },
    }).execute(
      { task_id: f.task.id },
      {
        sessionID: "parent",
        messageID: "message",
        agent: "parent-agent",
        directory: f.input.directory,
        worktree: f.input.directory,
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
      },
    )
    expect(output).toContain("stored answer")
    // when the parent continues it by task_id
    const started = f.nextStart()
    await f.execute(f.manager)
    await started
    // then the same task runs a new generation
    expect(f.manager.findBySession(f.sessionID)?.id).toBe(f.task.id)
    expect(f.starts).toEqual([f.sessionID, f.sessionID])
  })

  it("#given a task past the cleanup age #when the host replays its launch call #then the finished task answers without a second child", async () => {
    const f = await restartFinishedNativeTask(TERMINAL_TASK_TTL_MS + 60_000)
    const replayed = await f.manager.launch(f.launch("initial"))
    expect(replayed).toMatchObject({ id: f.task.id, status: "completed" })
    expect(f.starts).toEqual([f.sessionID])
  })

  it.each([
    { name: "a recently finished task", age: 60_000, hostStatus: "completed" as const },
    {
      name: "an old record that the host still runs",
      age: TERMINAL_TASK_TTL_MS + 60_000,
      hostStatus: "running" as const,
    },
  ])("#given $name #when the server restarts #then the manager tracks it", async ({ age, hostStatus }) => {
    const f = await restartFinishedNativeTask(age, hostStatus)
    expect(f.manager.findBySession(f.sessionID)?.id).toBe(f.task.id)
  })
})

describe("V2 retained task lookup", () => {
  it.each(["the current location", "a former location"])(
    "#given a record of an earlier process in %s #when its child is looked up #then no scan reads the other records",
    async (location) => {
      // given
      const f = await completedFixture()
      const storage = f.context.storage
      if (!storage) throw new Error("fake storage missing")
      const directory = f.context.location.directory
      const former = `${directory}/former`
      const history = f.fake.sessionHistory(f.sessionID)
      history.push({
        id: "msg_1",
        type: "user",
        text: "work",
        metadata: { omoTaskID: f.task.id },
        time: { created: 1 },
      })
      if (location === "a former location") {
        await storage.remove(`background-task/${encodeURIComponent(directory)}/${f.task.id}`)
        await storage.set(
          `background-task/${encodeURIComponent(former)}/${f.task.id}`,
          encodeBackgroundTask(f.retained),
        )
        history.push({
          id: "msg_2",
          type: "location-switched",
          previous: { location: { directory: former } },
          location: { directory },
          time: { created: 2 },
        })
      }
      const scan = spyOn(storage, "scan")
      nativeCleanups.push(() => scan.mockRestore())
      const lifecycle = new V2BackgroundLifecycle(f.context, storage)
      // when
      const found = await lifecycle.findRetainedTask(f.sessionID, "parent")
      const missed = await lifecycle.findRetainedTask("ses_unknown", "parent")
      // then
      expect(found?.id).toBe(f.task.id)
      expect(missed).toBeUndefined()
      expect(scan).not.toHaveBeenCalled()
    },
  )
})

describe("V2 durable background lifecycle", () => {
  it.each([false, true])(
    "#given a running task #when the plugin reloads with overlapping generations=%s #then it stays running and completes once",
    async (overlapping) => {
      // given
      const f = await fixture()
      await f.track()
      // when
      if (overlapping) await f.reloadOverlapping()
      else await f.reload()
      expect(f.manager().findBySession("child")?.status).toBe("running")
      await f.fake.triggerIdle({ sessionID: "child", background: [] })
      await f.fake.triggerIdle({ sessionID: "child", background: [] })
      // then
      expect(f.fake.sessionCalls.filter((call) => call.kind === "interrupt")).toEqual([])
      expect(f.parentNotices()).toHaveLength(1)
      expect(f.manager().getTask("bg_native")?.status).toBe("completed")
      expect(f.synthetic.mock.calls).toHaveLength(1)
    },
  )

  it("#given a durable child record #when host memory is lost #then setup rebuilds the same task and wakes recovered work", async () => {
    // given
    const f = await fixture()
    await f.track()
    expect(f.disk.size).toBe(1)
    // when
    await f.reload(true)
    // then
    expect(f.manager().getTask("bg_native")).toMatchObject({
      status: "running",
      parentSessionId: "parent",
      model: { providerID: "openai", modelID: "gpt-6.1-sol" },
    })
    expect(f.manager().getTask("bg_native")?.startedAt).toBeInstanceOf(Date)
    expect([...f.notices.values()].map((notice) => notice.sessionID)).toEqual(["child"])
    await f.fake.triggerIdle({ sessionID: "child", background: [] })
    expect(f.parentNotices()).toHaveLength(1)
  })

  it("#given a child with a background shell #when it goes idle #then only the final native idle completes it", async () => {
    // given
    const f = await fixture()
    const task = await f.track()
    task.startedAt = new Date(Date.now() - 10_000)
    const contextRead = spyOn(f.fake.context.session, "context")
    try {
      // when
      f.manager().handleEvent({ type: "session.idle", properties: { sessionID: "child" } })
      // then
      expect(contextRead).not.toHaveBeenCalled()
      await f.fake.triggerIdle({
        sessionID: "child",
        background: [{ kind: "shell", sessionID: "child", shellID: "shell_1", command: "build" }],
      })
      expect(f.manager().getTask("bg_native")?.status).toBe("running")
      expect(f.parentNotices()).toEqual([])
      await f.fake.triggerIdle({ sessionID: "child", background: [] })
      expect(f.manager().getTask("bg_native")?.status).toBe("completed")
      expect(f.parentNotices()).toHaveLength(1)
    } finally {
      contextRead.mockRestore()
    }
  })

  it("#given parent admission succeeds before a crash #when setup retries the durable completion #then the same native ID admits one notice", async () => {
    // given
    const f = await fixture()
    await f.track()
    const accept = f.synthetic.getMockImplementation()
    f.synthetic.mockImplementationOnce(async (input) => {
      await accept?.(input)
      throw new Error("host stopped after admission")
    })
    // when
    await f.fake.triggerIdle({ sessionID: "child", background: [] })
    await f.reload(true)
    // then
    expect(f.parentNotices()).toHaveLength(1)
    expect(f.synthetic.mock.calls.map(([input]) => input.id)).toEqual([
      f.parentNotices()[0]?.id,
      f.parentNotices()[0]?.id,
    ])
    expect(f.manager().getTask("bg_native")?.status).toBe("completed")
  })

  it("#given an active parent with no visible reply yet #when completion and reload occur #then native admission keeps one notice", async () => {
    // given
    const f = await fixture()
    await f.track()
    f.manager().handleEvent({ type: "session.status", properties: { sessionID: "parent", status: { type: "busy" } } })
    // when
    await f.fake.triggerIdle({ sessionID: "child", background: [] })
    await f.reload(true)
    // then
    expect(f.parentNotices()).toHaveLength(1)
    expect(f.synthetic.mock.calls).toHaveLength(1)
  })

  it("#given a queued launch #when host memory is lost #then its original ID starts after the recovered running task completes", async () => {
    // given
    const f = await nativeFixture()
    const admitted = f.nextStart()
    const first = await f.manager.launch(f.launch("first"))
    await admitted
    const queued = await f.manager.launch(f.launch("queued"))
    expect(f.manager.getTask(queued.id)?.status).toBe("pending")
    // when
    await f.manager.shutdown()
    const persisted = [...f.stored.values()].map((record) => backgroundTaskRecord.parse(record))
    clearBackgroundTaskRegistryForTesting()
    const manager = new BackgroundManager({
      pluginContext: f.input,
      config: { defaultConcurrency: 1 },
      nativeJobs: f.createJobs(),
      nativeLifecycle: {
        save: async (task) => {
          f.stored.set(task.id, encodeBackgroundTask(task))
        },
        notify: async (task) => {
          f.notices.push(task.id)
        },
      },
      preserveSessionsOnShutdown: true,
    })
    nativeCleanups.push(() => manager.shutdown())
    for (const task of persisted) manager.adoptRetainedTask(task)
    await manager.restoreNativeJobs()
    expect(manager.getTask(queued.id)?.status).toBe("pending")
    const nextAdmission = f.nextStart()
    const running = manager.getTask(first.id)
    if (!running?.nativeAdmissionID) throw new Error("recovered native admission missing")
    const completed = manager.waitForNativeTask(first.id, new AbortController().signal)
    f.finish(running.nativeAdmissionID)
    await nextAdmission
    await completed
    // then
    expect(manager.getTask(queued.id)?.status).toBe("running")
    expect(
      manager
        .getTasksByParentSession("parent")
        .map((task) => task.id)
        .sort(),
    ).toEqual([first.id, queued.id].sort())
    expect(manager.getTask(first.id)?.sessionId).toBe(first.sessionId)
    expect(manager.getTask(queued.id)?.sessionId).toBe(queued.sessionId)
  })

  it("#given the child finishes while the plugin is absent #when setup sees native idle state #then it requests a fresh native completion boundary", async () => {
    // given
    const f = await fixture()
    await f.track()
    f.setChildIdle()
    // when
    await f.reload()
    await f.fake.triggerIdle({ sessionID: "child", background: [] })
    // then
    expect([...f.notices.values()].map((notice) => notice.sessionID)).toEqual(["child", "parent"])
    expect(f.manager().getTask("bg_native")?.status).toBe("completed")
  })

  it("#given the host deleted a child #when the plugin reloads #then stale private state cannot resurrect its task", async () => {
    // given
    const f = await fixture()
    await f.track()
    f.removeChild()
    // when
    await f.reload()
    // then
    expect(f.manager().getRunningTasks()).toEqual([])
    expect(f.disk.size).toBe(0)
  })
})

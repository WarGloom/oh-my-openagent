import { afterEach, describe, expect, it } from "bun:test"
import { clearInternalPromptFencesForTesting } from "@oh-my-opencode/utils/prompt-async-gate/session-stop-fence"
import { fenceInternalPrompts } from "../shared/prompt-async-gate"
import { MonitorTrackingUnavailableError } from "../features/monitor/durable-host"
import { MonitorCapacityError, MonitorManager } from "../features/monitor/manager"
import { tokenizeCommand } from "../tools/interactive-bash/tools"
import type { V2PluginContext, V2ShellCreateEvent, V2ShellInfo, V2StorageDomain } from "./context-types"
import { createPluginInput, getV2MonitorHost } from "./create-plugin-input"
import { createFakePluginContext } from "./fake-plugin-context"
import { quoteMonitorCommand } from "./native-monitor-host"
import { createSessionTracker } from "./session-tracker"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

type Command = { info: V2ShellInfo; text: string; readonly created: V2ShellCreateEvent; readonly timeout?: number }

/** The process daemon, storage and sessions that outlive a server. `server` adds a plugin instance on top of them. */
function world() {
  const commands = new Map<string, Command>()
  const sessions = new Set(["parent"])
  const notices: string[] = []
  const waiting = new Set<{ readonly text: string; readonly resolve: () => void }>()
  const removed = Promise.withResolvers<void>()
  const delivering = Promise.withResolvers<void>()
  let deliveryGate = Promise.resolve()
  let storage: V2StorageDomain | undefined

  const server = (options: { readonly inventory?: Promise<void>; readonly limit?: number } = {}) => {
    const fake = createFakePluginContext({ directory: "/work/monitors" })
    storage ??= fake.context.storage
    const hooks: Array<(event: V2ShellCreateEvent) => Promise<void> | void> = []
    const find = async (id: string) => {
      if (!commands.has(id)) await options.inventory
      const command = commands.get(id)
      if (!command) throw Object.assign(new Error("Shell command not found"), { _tag: "Shell.NotFoundError" })
      return command
    }
    const deliver = async (input: { readonly text: string }) => {
      delivering.resolve()
      await deliveryGate
      notices.push(input.text)
      for (const waiter of [...waiting]) if (input.text.includes(waiter.text)) waiter.resolve()
    }
    const context: V2PluginContext = {
      ...fake.context,
      storage,
      session: {
        ...fake.context.session,
        prompt: deliver,
        synthetic: deliver,
        get: async (input) => {
          if (!sessions.has(input.sessionID))
            throw Object.assign(new Error("Session not found"), { _tag: "Session.NotFoundError" })
          return fake.context.session.get(input)
        },
      },
      shell: {
        hook: async (_name, callback) => {
          hooks.push(callback)
          return { dispose: async () => void hooks.splice(hooks.indexOf(callback), 1) }
        },
        create: async (input) => {
          const created: V2ShellCreateEvent = { command: input.command, shell: "/user/shell", env: { HOST: "1" } }
          for (const hook of hooks) await hook(created)
          const info: V2ShellInfo = { id: `sh_${commands.size + 1}`, status: "running" }
          commands.set(info.id, { info, text: "", created, timeout: input.timeout })
          return { data: info }
        },
        get: async ({ id }) => ({ data: (await find(id)).info }),
        output: async ({ id, cursor = 0 }) => {
          const { text } = await find(id)
          return { data: { output: text.slice(cursor), cursor: text.length, size: text.length } }
        },
        remove: async ({ id }) => {
          commands.delete(id)
          removed.resolve()
        },
      },
    }
    const input = createPluginInput(context, { tracker: createSessionTracker(), warn: () => {} })
    const manager = new MonitorManager({
      pluginContext: input,
      durableHost: getV2MonitorHost(input),
      nativeSteerDelivery: true,
      config: { flush_interval_ms: 1, ...(options.limit ? { max_monitors_per_session: options.limit } : {}) },
      deps: { registerManagerForCleanup: () => {}, unregisterManagerForCleanup: () => {} },
    })
    cleanups.push(() => manager.shutdown())
    return manager
  }

  return {
    server,
    commands,
    sessions,
    notices,
    removed: removed.promise,
    delivering: delivering.promise,
    holdDeliveries: (gate: Promise<void>) => void (deliveryGate = gate),
    records: async () => (await storage?.scan({ prefix: "monitor/" }))?.entries.map((entry) => entry.value) ?? [],
    print: (id: string, line: string) => {
      const command = commands.get(id)
      if (command) command.text += `${line}\n`
    },
    exit: (id: string, status: Partial<V2ShellInfo>) => {
      const command = commands.get(id)
      if (command) command.info = { ...command.info, status: "exited", ...status }
    },
    noticed: (text: string) => {
      if (notices.some((notice) => notice.includes(text))) return Promise.resolve()
      return new Promise<void>((resolve) => waiting.add({ text, resolve }))
    },
    /** How often each line of the monitor reached the session. */
    delivered: (line: string) => notices.join("\n").split(`] ${line}\n`).length - 1,
  }
}

const start = { command: "watch build", parentSessionId: "parent" }

describe("monitors across a planned restart", () => {
  it("delivers each line once, whether it was printed before, during or after the outage", async () => {
    // given a monitor that delivered a line, and an outage in which it printed another
    const w = world()
    const first = w.server()
    const started = await first.start({ ...start, label: "build", matchPattern: "^ready" })
    w.print("sh_1", "ready 1")
    w.print("sh_1", "noise")
    await w.noticed("ready 1")
    await first.shutdown()
    w.print("sh_1", "ready 2")
    // when a server starts whose daemon has not listed its commands yet
    const inventory = Promise.withResolvers<void>()
    const running = new Map(w.commands)
    w.commands.clear()
    const second = w.server({ inventory: inventory.promise })
    await second.whenLoaded()
    // then the monitor is listed at once with its original start, and nothing calls it stopped
    expect(second.list("parent")).toMatchObject([
      { id: started.id, label: "build", status: "running", startedAt: started.startedAt },
    ])
    expect(w.notices.join()).not.toContain("terminationReason")
    // when the inventory arrives and the process goes on
    for (const [id, command] of running) w.commands.set(id, command)
    inventory.resolve()
    await w.noticed("ready 2")
    w.print("sh_1", "ready 3")
    await w.noticed("ready 3")
    // then the session got every line once, and monitor_output has all of them with one numbering
    expect(["ready 1", "ready 2", "ready 3"].map(w.delivered)).toEqual([1, 1, 1])
    expect(second.getOutput(started.id, {}, "parent").lines.map((line) => [line.seq, line.text])).toEqual([
      [1, "ready 1"],
      [2, "noise"],
      [3, "ready 2"],
      [4, "ready 3"],
    ])
    expect([...w.commands.keys()]).toEqual(["sh_1"])
  })

  it("does not repeat a delivery that was on its way when the server stopped", async () => {
    const w = world()
    const first = w.server()
    const gate = Promise.withResolvers<void>()
    w.holdDeliveries(gate.promise)
    await first.start(start)
    w.print("sh_1", "ready 1")
    await w.delivering
    let released = false
    const stopped = first.shutdown().then(() => (released = true))
    // Everything else that a shutdown waits for here settles within this turn of the event loop.
    await new Promise((resolve) => setImmediate(resolve))
    expect(released).toBe(false)
    gate.resolve()
    await stopped
    w.server()
    w.print("sh_1", "ready 2")
    await w.noticed("ready 2")
    expect(["ready 1", "ready 2"].map(w.delivered)).toEqual([1, 1])
  })

  it("does not repeat a delivery that the host holds back until a plugin reload is over", async () => {
    const w = world()
    const old = w.server()
    const gate = Promise.withResolvers<void>()
    w.holdDeliveries(gate.promise)
    await old.start(start)
    w.print("sh_1", "ready 1")
    await w.delivering
    // The reload is over only after the old instance shut down.
    await old.shutdown()
    const reloaded = w.server()
    w.print("sh_1", "ready 2")
    gate.resolve()
    await reloaded.whenLoaded()
    await w.noticed("ready 2")
    expect(["ready 1", "ready 2"].map(w.delivered)).toEqual([1, 1])
  })

  it("reports a monitor that ended during the outage once, with its last line and exit code", async () => {
    const w = world()
    const first = w.server()
    await first.start(start)
    await first.shutdown()
    w.print("sh_1", "last words")
    w.exit("sh_1", { exit: 7 })
    w.server()
    await w.noticed("code=7")
    await w.removed
    expect(w.notices).toHaveLength(1)
    expect(w.notices[0]).toContain("last words")
    // Nothing is left that a later server could report again.
    await w.server().whenLoaded()
    expect(await w.records()).toEqual([])
  })

  it("gives one plain notice when the process is gone", async () => {
    const w = world()
    const first = w.server()
    const monitor = await first.start(start)
    await first.shutdown()
    w.commands.clear()
    const second = w.server()
    await w.noticed("terminationReason=lost")
    expect(w.notices).toHaveLength(1)
    expect(w.notices[0]).toContain("The monitor stopped")
    expect(second.get(monitor.id)?.status).toBe("failed")
  })

  it("stops a restored monitor and counts it against the limit until then", async () => {
    const w = world()
    const first = w.server({ limit: 1 })
    const monitor = await first.start(start)
    await first.shutdown()
    const second = w.server({ limit: 1 })
    await expect(second.start(start)).rejects.toBeInstanceOf(MonitorCapacityError)
    await second.stop(monitor.id)
    await w.removed
    expect(w.commands.size).toBe(0)
    expect((await second.start(start)).status).toBe("running")
  })
})

describe("monitors in the process daemon", () => {
  it("starts the monitor's own command, environment and time limit", async () => {
    const w = world()
    await w.server().start({ ...start, command: "tail -f 'my log'" })
    expect(w.commands.get("sh_1")).toMatchObject({
      created: { command: "exec -- 'tail' '-f' 'my log'", shell: "/bin/sh" },
      timeout: 1_800_000,
    })
    expect(w.commands.get("sh_1")?.created.env).toEqual({ ...process.env })
  })

  it("counts a monitor against the limit while the host still starts it", async () => {
    const manager = world().server({ limit: 1 })
    const results = await Promise.allSettled([manager.start(start), manager.start(start)])
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"])
  })

  it("hands a monitor to the reloaded plugin while the old instance still exists", async () => {
    const w = world()
    const old = w.server()
    await old.start(start)
    w.print("sh_1", "ready 1")
    await w.noticed("ready 1")
    const reloaded = w.server()
    await reloaded.whenLoaded()
    expect(old.list("parent")).toEqual([])
    w.print("sh_1", "ready 2")
    await w.noticed("ready 2")
    expect(reloaded.list("parent")).toHaveLength(1)
    expect(["ready 1", "ready 2"].map(w.delivered)).toEqual([1, 1])
    expect(w.commands.size).toBe(1)
  })

  it.each(["while the server runs", "during the outage"])("ends the monitor of a session deleted %s", async (when) => {
    const w = world()
    const first = w.server()
    await first.start(start)
    if (when === "while the server runs") first.handleEvent({ type: "session.deleted", sessionId: "parent" })
    else await first.shutdown()
    w.sessions.delete("parent")
    if (when === "during the outage") w.server()
    await w.removed
    expect(w.commands.size).toBe(0)
    expect(w.notices).toEqual([])
  })

  it("keeps child processes on a host without the shell commands", () => {
    const { context } = createFakePluginContext()
    const hook = async () => ({ dispose: async () => {} })
    const input = createPluginInput(
      { ...context, shell: { hook } },
      { tracker: createSessionTracker(), warn: () => {} },
    )
    expect(getV2MonitorHost(input)).toBeUndefined()
  })

  it("passes every argument through the shell unchanged", () => {
    const command = `printf '%s\\\\0' "two words" 'say "hi"' "it's" '$HOME \`id\` $(id)' '*' '~' 'a;b|c&d>e' "" "one\ntwo" back\\\\slash -- '#x'`
    const argv = tokenizeCommand(command, true)
    const result = Bun.spawnSync(["/bin/sh", "-c", quoteMonitorCommand(command)])
    expect(result.stdout.toString().split("\0").slice(0, -1)).toEqual(argv.slice(2))
    expect(argv).toContain("one\ntwo")
    expect(argv).toContain("back\\slash")
    expect(argv).toContain("$HOME `id` $(id)")
  })
})

describe("subagent monitor tracking via ctx.shell.track", () => {
  function trackedWorld(options: { readonly withTrack?: boolean; readonly failTrack?: boolean } = {}) {
    const commands = new Map<string, Command>()
    let nextShellId = 0
    const sessions = new Map<string, { readonly parentID?: string }>([
      ["lead", {}],
      ["child", { parentID: "lead" }],
    ])
    const events: string[] = []
    const delivered: Array<{ readonly sessionID: string; readonly text: string; readonly resume?: boolean | null }> = []
    const waiting = new Set<{ readonly sessionID: string; readonly text: string; readonly resolve: () => void }>()
    const tracked: Array<{ readonly id: string; readonly sessionID: string; readonly label: string }> = []
    const removedIds: string[] = []
    const removedWaiters = new Set<{ readonly id: string; readonly resolve: () => void }>()
    let storage: V2StorageDomain | undefined

    const server = (serverOpts: { readonly failTrack?: boolean; readonly isActive?: () => boolean; readonly onPrompt?: (input: { readonly sessionID: string; readonly text: string }) => Promise<void> } = {}) => {
      const fake = createFakePluginContext({ directory: "/work/monitors" })
      if (!storage) {
        const baseStorage = fake.context.storage!
        storage = {
          ...baseStorage,
          set: async (key, value) => {
            events.push(`save:${key}`)
            return baseStorage.set(key, value)
          },
          remove: async (key) => {
            events.push(`storage.remove:${key}`)
            return baseStorage.remove(key)
          },
        }
      }
      const hooks: Array<(event: V2ShellCreateEvent) => Promise<void> | void> = []
      const find = async (id: string) => {
        const command = commands.get(id)
        if (!command) throw Object.assign(new Error("Shell command not found"), { _tag: "Shell.NotFoundError" })
        return command
      }
      const deliver = async (input: { readonly sessionID: string; readonly text: string; readonly resume?: boolean | null }) => {
        if (serverOpts.onPrompt) await serverOpts.onPrompt(input)
        events.push(`deliver:${input.sessionID}`)
        delivered.push(input)
        for (const waiter of [...waiting]) {
          if (waiter.sessionID === input.sessionID && input.text.includes(waiter.text)) waiter.resolve()
        }
      }
      const trackFn =
        options.withTrack !== false
          ? async (input: { readonly id: string; readonly sessionID: string; readonly label: string }) => {
              events.push(`track:${input.id}:${input.sessionID}`)
              if (options.failTrack || serverOpts.failTrack) throw new Error("track rejected")
              tracked.push(input)
            }
          : undefined
      const context: V2PluginContext = {
        ...fake.context,
        storage,
        session: {
          ...fake.context.session,
          prompt: deliver,
          synthetic: deliver,
          get: async ({ sessionID }) => {
            const entry = sessions.get(sessionID)
            if (!entry) throw Object.assign(new Error("Session not found"), { _tag: "Session.NotFoundError" })
            const base = await fake.context.session.get({ sessionID })
            return { ...base, ...(entry.parentID ? { parentID: entry.parentID } : {}) }
          },
        },
        shell: {
          hook: async (_name, callback) => {
            hooks.push(callback)
            return { dispose: async () => void hooks.splice(hooks.indexOf(callback), 1) }
          },
          create: async (input) => {
            const created: V2ShellCreateEvent = { command: input.command, shell: "/user/shell", env: { HOST: "1" } }
            for (const hook of hooks) await hook(created)
            const info: V2ShellInfo = { id: `sh_${++nextShellId}`, status: "running" }
            commands.set(info.id, { info, text: "", created, timeout: input.timeout })
            events.push(`shell.create:${info.id}`)
            return { data: info }
          },
          get: async ({ id }) => ({ data: (await find(id)).info }),
          output: async ({ id, cursor = 0 }) => {
            const { text } = await find(id)
            return { data: { output: text.slice(cursor), cursor: text.length, size: text.length } }
          },
          remove: async ({ id }) => {
            events.push(`shell.remove:${id}`)
            commands.delete(id)
            removedIds.push(id)
            for (const waiter of [...removedWaiters]) {
              if (waiter.id === id) waiter.resolve()
            }
          },
          ...(trackFn ? { track: trackFn } : {}),
        },
      }
      const tracker = createSessionTracker()
      const input = createPluginInput(context, { tracker, warn: () => {} })
      if (serverOpts.isActive) {
        const origStatus = input.client.session.status.bind(input.client.session)
        input.client.session.status = async () => {
          if (serverOpts.isActive!()) return { data: { child: { type: "busy" } } }
          return origStatus()
        }
      }
      const manager = new MonitorManager({
        pluginContext: input,
        durableHost: getV2MonitorHost(input),
        requireChildTracking: true,
        nativeSteerDelivery: true,
        config: { flush_interval_ms: 1 },
        deps: {
          getSessionParent: async (id) => sessions.get(id)?.parentID,
          registerManagerForCleanup: () => {},
          unregisterManagerForCleanup: () => {},
        },
      })
      cleanups.push(() => manager.shutdown())
      return { manager, storage }
    }

    return {
      server,
      commands,
      events,
      delivered,
      tracked,
      removedIds,
      print: (id: string, line: string) => {
        const command = commands.get(id)
        if (command) command.text += `${line}\n`
      },
      exit: (id: string, status: Partial<V2ShellInfo>) => {
        const command = commands.get(id)
        if (command) command.info = { ...command.info, status: "exited", ...status }
      },
      noticed: (sessionID: string, text: string) => {
        if (delivered.some((d) => d.sessionID === sessionID && d.text.includes(text))) return Promise.resolve()
        return new Promise<void>((resolve) => waiting.add({ sessionID, text, resolve }))
      },
      removed: (id: string) => {
        if (removedIds.includes(id)) return Promise.resolve()
        return new Promise<void>((resolve) => removedWaiters.add({ id, resolve }))
      },
    }
  }

  it("tracks after durable save, delivers final matching line plus exit to child, and releases hold via shell.remove after terminal delivery", async () => {
    const w = trackedWorld()
    const { manager } = w.server()
    const visibleEvents: string[] = []
    manager.onVisibleChange((sessionID) => visibleEvents.push(sessionID))

    const record = await manager.start({
      command: "watch ci",
      label: "ci-watch",
      matchPattern: "TOKEN=",
      parentSessionId: "child",
    })

    expect(record.parentSessionId).toBe("child")
    expect(w.tracked).toEqual([{ id: "sh_1", sessionID: "child", label: "ci-watch" }])
    const saveIdx = w.events.findIndex((e) => e.startsWith("save:"))
    const trackIdx = w.events.indexOf("track:sh_1:child")
    expect(saveIdx).toBeGreaterThan(-1)
    expect(trackIdx).toBeGreaterThan(saveIdx)

    // Both owner and supervisor receive visible change notification
    await Promise.resolve()
    expect(visibleEvents).toContain("child")
    expect(visibleEvents).toContain("lead")

    // Final matching line arrives together with process exit
    w.print("sh_1", "TOKEN=final-42")
    w.exit("sh_1", { exit: 0 })
    await w.noticed("child", "TOKEN=final-42")
    await w.removed("sh_1")

    const childNotices = w.delivered.filter((d) => d.sessionID === "child")
    expect(childNotices.some((d) => d.text.includes("TOKEN=final-42") && d.resume !== false)).toBe(true)
    expect(childNotices.some((d) => d.text.includes("Status: exited") && d.resume !== false)).toBe(true)
    expect(w.delivered.filter((d) => d.sessionID === "lead")).toEqual([])
    const deliverIdx = w.events.lastIndexOf("deliver:child")
    const removeIdx = w.events.indexOf("shell.remove:sh_1")
    expect(removeIdx).toBeGreaterThan(deliverIdx)
  })

  it("wakes child even when parent reads monitor_output while match is pending", async () => {
    const w = trackedWorld()
    const { manager } = w.server()
    const record = await manager.start({
      command: "watch ci",
      label: "ci-watch",
      matchPattern: "TOKEN=",
      parentSessionId: "child",
    })

    // First line proves ring + delivery work; then parent reads matched stream AND child exits with a final match
    w.print("sh_1", "TOKEN=first")
    await w.noticed("child", "TOKEN=first")
    const parentRead = manager.getOutput(record.id, { stream: "matched" }, "lead")
    expect(parentRead.lines.map((l) => l.text)).toContain("TOKEN=first")

    // Parent reading terminal output does not suppress child's terminal wake
    w.print("sh_1", "TOKEN=second")
    w.exit("sh_1", { exit: 0 })
    await w.noticed("child", "TOKEN=second")
    expect(w.delivered.filter((d) => d.sessionID === "lead")).toEqual([])
  })

  it("suppresses deliveries and quietly discards on external cancel (killed or lost) while preserving timeout", async () => {
    const w = trackedWorld()
    const { manager } = w.server()
    const m1 = await manager.start({ command: "watch 1", label: "w1", parentSessionId: "child" })
    await manager.stop(m1.id)
    expect(w.removedIds).toContain("sh_1")

    // Externally removed shell (Shell.NotFoundError): quiet discard, zero child wake
    const m2 = await manager.start({ command: "watch 2", label: "w2", matchPattern: "NEVER", parentSessionId: "child" })
    w.commands.delete("sh_2")
    await w.removed("sh_2")
    expect(w.delivered).toEqual([])
    expect(manager.get(m2.id)?.status).toBe("stopped")
    expect(manager.get(m2.id)?.terminationReason).toBe("lost")

    // Externally killed shell (status: "killed"): quiet discard, zero child wake
    const m3 = await manager.start({ command: "watch 3", label: "w3", matchPattern: "NEVER", parentSessionId: "child" })
    w.exit("sh_3", { status: "killed" })
    await w.removed("sh_3")
    expect(w.delivered).toEqual([])
    expect(manager.get(m3.id)?.status).toBe("stopped")

    // Real timeout still wakes child and then releases hold via shell.remove
    await manager.start({ command: "watch 4", label: "w4", matchPattern: "NEVER", parentSessionId: "child" })
    w.exit("sh_4", { status: "timeout" })
    await w.noticed("child", "terminationReason=timeout")
    await w.removed("sh_4")
    expect(w.delivered.some((d) => d.sessionID === "child" && d.text.includes("terminationReason=timeout"))).toBe(true)
  })

  it("suppresses already-queued matches when a tracked child shell is externally cancelled before flush", async () => {
    const w = trackedWorld()
    let childActive = true
    const { manager } = w.server({ isActive: () => childActive })
    const record = await manager.start({
      command: "watch ci",
      label: "ci-watch",
      matchPattern: "TOKEN=",
      parentSessionId: "child",
    })

    // Emit a matching line while the child is active so the batch is queued in the injector
    w.print("sh_1", "TOKEN=should-not-wake")
    const ingested = Promise.withResolvers<void>()
    const check = setInterval(() => {
      if (manager.getOutput(record.id, { stream: "matched" }).lines.length > 0) ingested.resolve()
    }, 5)
    try {
      await ingested.promise
    } finally {
      clearInterval(check)
    }

    // Externally cancel the shell before the child goes idle / flushes
    w.exit("sh_1", { status: "killed" })
    childActive = false
    manager.handleEvent({ type: "session.idle", sessionId: "child" })
    await w.removed("sh_1")

    expect(w.delivered).toEqual([])
    expect(manager.get(record.id)?.status).toBe("stopped")
  })

  it("discards a child monitor on takeover without following when re-track fails", async () => {
    const w = trackedWorld()
    const first = w.server()
    await first.manager.start({
      command: "watch ci",
      label: "ci-watch",
      matchPattern: "TOKEN=",
      parentSessionId: "child",
    })
    await first.manager.shutdown()

    // Restart with track rejecting (expired claim / cancelled child)
    const second = w.server({ failTrack: true })
    await second.manager.whenLoaded()
    await w.removed("sh_1")

    expect(second.manager.list("child")).toEqual([])
    expect(second.manager.list("lead")).toEqual([])
    w.print("sh_1", "TOKEN=after-failed-retrack")
    expect(w.delivered).toEqual([])
  })

  it("stops retrying deliveries when a tracked child session is fenced or closed", async () => {
    // 1. Fenced via prompt-async-gate fenceInternalPrompts
    const wFenced = trackedWorld()
    const { manager: mFenced } = wFenced.server()
    const rFenced = await mFenced.start({
      command: "watch fenced",
      label: "fenced-watch",
      matchPattern: "TOKEN=",
      parentSessionId: "child",
    })
    await fenceInternalPrompts("child")
    try {
      wFenced.print("sh_1", "TOKEN=fenced-1")
      await wFenced.removed("sh_1")
      expect(wFenced.delivered).toEqual([])
      expect(mFenced.get(rFenced.id)?.status).toBe("stopped")
    } finally {
      clearInternalPromptFencesForTesting()
    }

    // 2. Host rejects prompt with Session.ClosedError
    let promptAttempts = 0
    const wClosed = trackedWorld()
    const { manager: mClosed } = wClosed.server({
      onPrompt: async () => {
        promptAttempts += 1
        throw Object.assign(new Error("Session is closed and read-only: child"), { _tag: "Session.ClosedError" })
      },
    })
    const rClosed = await mClosed.start({
      command: "watch closed",
      label: "closed-watch",
      matchPattern: "TOKEN=",
      parentSessionId: "child",
    })
    wClosed.print("sh_1", "TOKEN=closed-1")
    await wClosed.removed("sh_1")
    expect(promptAttempts).toBe(1)
    expect(mClosed.get(rClosed.id)?.status).toBe("stopped")
  })

  it("fails closed without spawning when track capability is absent and cleans up when track fails", async () => {
    const wMissing = trackedWorld({ withTrack: false })
    const { manager: mMissing } = wMissing.server()
    await expect(mMissing.start({ command: "watch ci", parentSessionId: "child" })).rejects.toBeInstanceOf(
      MonitorTrackingUnavailableError,
    )
    expect(wMissing.commands.size).toBe(0)
    expect(wMissing.events).toEqual([])

    const wFail = trackedWorld({ failTrack: true })
    const { manager: mFail } = wFail.server()
    await expect(mFail.start({ command: "watch ci", parentSessionId: "child" })).rejects.toThrow("track rejected")
    expect(wFail.commands.size).toBe(0)
    expect(wFail.removedIds).toEqual(["sh_1"])
  })

  it("re-tracks child monitors idempotently on restart without removing on handoff and keeps legacy parent records unchanged", async () => {
    const w = trackedWorld()
    const first = w.server()
    const childMon = await first.manager.start({
      command: "watch ci",
      label: "ci-watch",
      matchPattern: "TOKEN=",
      parentSessionId: "child",
    })

    // Legacy parent-owned record (no supervisorSessionId)
    w.commands.set("sh_legacy", {
      info: { id: "sh_legacy", status: "running" },
      text: "",
      created: { command: "exec -- 'watch' 'old'", shell: "/bin/sh", env: {} },
    })
    await first.storage?.set("monitor/%2Fwork%2Fmonitors/mon_legacy", {
      id: "mon_legacy",
      shellID: "sh_legacy",
      command: "watch old",
      label: "legacy",
      mode: "idle",
      matchPattern: "OLD=",
      parentSessionId: "lead",
      initiatorSessionId: "child",
      startedAt: Date.now(),
      maxRuntimeMs: 60_000,
      deliveredSeq: 0,
      batchSeq: 0,
    })

    await first.manager.shutdown()
    // No shell.remove during handoff
    expect(w.removedIds).toEqual([])

    const second = w.server()
    await second.manager.whenLoaded()

    // Child monitor was idempotently re-tracked; legacy record was NOT tracked
    expect(w.tracked).toEqual([
      { id: "sh_1", sessionID: "child", label: "ci-watch" },
      { id: "sh_1", sessionID: "child", label: "ci-watch" },
    ])
    expect(second.manager.list("lead").map((m) => m.id).sort()).toEqual([childMon.id, "mon_legacy"].sort())

    w.print("sh_1", "TOKEN=after-restart")
    await w.noticed("child", "TOKEN=after-restart")
    expect(w.delivered.some((d) => d.sessionID === "lead" && d.text.includes("TOKEN=after-restart"))).toBe(false)

    w.print("sh_legacy", "OLD=kept")
    await w.noticed("lead", "OLD=kept")
  })
})
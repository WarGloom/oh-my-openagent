import { afterEach, describe, expect, it } from "bun:test"
import { MonitorCapacityError, MonitorManager } from "../features/monitor/manager"
import { tokenizeCommand } from "../tools/interactive-bash/tools"
import type { V2PluginContext, V2ShellCreateEvent, V2ShellInfo, V2StorageDomain } from "./context-types"
import { createPluginInput, getV2MonitorHost } from "./create-plugin-input"
import { createFakePluginContext } from "./fake-plugin-context"
import { NativeShellUnavailableError } from "../features/monitor/durable-host"
import { quoteMonitorCommand, quoteNativeShellCommand } from "./native-monitor-host"
import { toV2Tool } from "./tool-bridge"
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
    const nativeResult = Bun.spawnSync(["/bin/sh", "-c", quoteNativeShellCommand(command)])
    expect(nativeResult.stdout.toString().split("\0").slice(0, -1)).toEqual(argv.slice(2))
    expect(argv).toContain("one\ntwo")
    expect(argv).toContain("back\\slash")
    expect(argv).toContain("$HOME `id` $(id)")
  })
})

describe("subagent monitor ownership via native background shell", () => {
  function subagentWorld(options: { readonly includeShell?: boolean; readonly includeCancel?: boolean } = {}) {
    const commands = new Map<string, Command>()
    const sessions = new Map<string, { readonly parentID?: string }>([
      ["lead", {}],
      ["child", { parentID: "lead" }],
    ])
    const delivered: Array<{ readonly sessionID: string; readonly text: string; readonly resume?: boolean | null }> = []
    const waiting = new Set<{ readonly sessionID: string; readonly text: string; readonly resolve: () => void }>()
    const shellCalls: Array<{ readonly input: unknown; readonly sessionID: string }> = []
    const cancelCalls: Array<{ readonly ids: string[]; readonly sessionID: string }> = []
    let storage: V2StorageDomain | undefined

    const makeV1ToolContext = async (sessionID: string) => {
      let captured: unknown
      const bridged = toV2Tool(
        "probe",
        {
          description: "probe",
          args: {},
          execute: async (_args, ctx) => {
            captured = ctx
            return "ok"
          },
        },
        { directory: "/work/monitors", worktree: "/work/monitors", warn: () => {} },
      )
      await bridged.execute(
        {},
        {
          sessionID,
          agent: "sisyphus-junior",
          messageID: "msg_1",
          id: "call_1",
          signal: new AbortController().signal,
          progress: async () => {},
        },
      )
      return captured
    }

    const server = () => {
      const fake = createFakePluginContext({ directory: "/work/monitors" })
      storage ??= fake.context.storage
      const hooks: Array<(event: V2ShellCreateEvent) => Promise<void> | void> = []
      const find = async (id: string) => {
        const command = commands.get(id)
        if (!command) throw Object.assign(new Error("Shell command not found"), { _tag: "Shell.NotFoundError" })
        return command
      }
      const deliver = async (input: { readonly sessionID: string; readonly text: string; readonly resume?: boolean | null }) => {
        delivered.push(input)
        for (const waiter of [...waiting]) {
          if (waiter.sessionID === input.sessionID && input.text.includes(waiter.text)) waiter.resolve()
        }
      }
      const registeredTools = [
        ...(options.includeShell !== false
          ? [
              {
                id: "shell",
                name: "shell",
                description: "shell",
                input: {},
                execute: async (rawInput: { command: string; background?: boolean; timeout?: number }, ctx: { sessionID: string }) => {
                  shellCalls.push({ input: rawInput, sessionID: ctx.sessionID })
                  const created: V2ShellCreateEvent = { command: rawInput.command, shell: "/user/shell", env: { HOST: "1" } }
                  for (const hook of hooks) await hook(created)
                  const info: V2ShellInfo = { id: `sh_${commands.size + 1}`, status: "running" }
                  commands.set(info.id, { info, text: "", created, timeout: rawInput.timeout })
                  return { metadata: { shellID: info.id, status: "running" }, output: { shellID: info.id } }
                },
              },
            ]
          : []),
        ...(options.includeCancel !== false
          ? [
              {
                id: "cancel",
                name: "cancel",
                description: "cancel",
                input: {},
                execute: async (rawInput: { ids: string[] }, ctx: { sessionID: string }) => {
                  cancelCalls.push({ ids: rawInput.ids, sessionID: ctx.sessionID })
                  for (const id of rawInput.ids) commands.delete(id)
                  return { output: `Cancelled ${rawInput.ids.join(", ")}.` }
                },
              },
            ]
          : []),
      ]
      const context: V2PluginContext = {
        ...fake.context,
        storage,
        tool: {
          ...fake.context.tool,
          list: async () => registeredTools,
        },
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
          },
        },
      }
      const input = createPluginInput(context, { tracker: createSessionTracker(), warn: () => {} })
      const manager = new MonitorManager({
        pluginContext: input,
        durableHost: getV2MonitorHost(input),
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
      makeV1ToolContext,
      commands,
      delivered,
      shellCalls,
      cancelCalls,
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
    }
  }

  it("wakes the subagent on a matching line via native background shell, cancels quietly on monitor_stop, and keeps parent access", async () => {
    const w = subagentWorld()
    const { manager } = w.server()
    const childCtx = await w.makeV1ToolContext("child")

    const record = await manager.start({
      command: "bash -c 'echo TOKEN=42'",
      matchPattern: "TOKEN=",
      parentSessionId: "child",
      toolContext: childCtx,
    })

    expect(record.parentSessionId).toBe("child")
    expect(w.shellCalls).toHaveLength(1)
    expect(w.shellCalls[0]).toMatchObject({
      sessionID: "child",
      input: { background: true, timeout: 1_800_000 },
    })
    expect(w.commands.get("sh_1")?.created.command).toBe("bash -c 'echo TOKEN=42'")
    expect(manager.list("lead").map((m) => m.id)).toEqual([record.id])
    expect(manager.list("child").map((m) => m.id)).toEqual([record.id])

    w.print("sh_1", "noise line")
    w.print("sh_1", "TOKEN=42")
    await w.noticed("child", "TOKEN=42")
    expect(w.delivered.filter((d) => d.sessionID === "lead")).toEqual([])
    expect(w.delivered.find((d) => d.sessionID === "child")?.resume).not.toBe(false)

    // Parent stops child's monitor -> quietly cancels the child's native job
    const leadCtx = await w.makeV1ToolContext("lead")
    await manager.stop(record.id, { toolContext: leadCtx })
    expect(w.cancelCalls).toEqual([{ ids: ["sh_1"], sessionID: "child" }])
    expect(w.commands.size).toBe(0)
  })

  it("does not emit a duplicate exit notice when a native-shell subagent monitor exits", async () => {
    const w = subagentWorld()
    const { manager } = w.server()
    const childCtx = await w.makeV1ToolContext("child")

    await manager.start({
      command: "echo done",
      matchPattern: "MATCH",
      parentSessionId: "child",
      toolContext: childCtx,
    })

    const exited = Promise.withResolvers<void>()
    const monitorId = manager.list("child")[0]!.id
    const off = manager.onVisibleChange(() => {
      if (manager.get(monitorId)?.status === "exited") exited.resolve()
    })
    try {
      w.exit("sh_1", { exit: 0 })
      await exited.promise
    } finally {
      off()
    }
    // Host's ShellTool.notify owns the exit notice; OMO must not send a second empty exit notice or remove the shell.
    expect(w.delivered).toEqual([])
    expect(w.commands.has("sh_1")).toBe(true)
  })

  it("fails clearly when the shell tool is unavailable for a subagent instead of falling back to parent", async () => {
    const w = subagentWorld({ includeShell: false })
    const { manager } = w.server()
    const childCtx = await w.makeV1ToolContext("child")

    await expect(
      manager.start({
        command: "echo hi",
        parentSessionId: "child",
        toolContext: childCtx,
      }),
    ).rejects.toBeInstanceOf(NativeShellUnavailableError)
    expect(w.commands.size).toBe(0)
  })

  it("preserves subagent ownership across restart and keeps delivering legacy parent-owned records to their stored owner", async () => {
    const w = subagentWorld()
    const first = w.server()
    const childCtx = await w.makeV1ToolContext("child")

    const subMonitor = await first.manager.start({
      command: "watch ci",
      matchPattern: "TOKEN=",
      parentSessionId: "child",
      toolContext: childCtx,
    })

    // Seed a legacy record from the previous version where parentSessionId was "lead" and initiatorSessionId was "child"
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

    const second = w.server()
    await second.manager.whenLoaded()

    // Parent still sees both; subagent sees both
    expect(second.manager.list("lead").map((m) => m.id).sort()).toEqual([subMonitor.id, "mon_legacy"].sort())

    // New subagent monitor wakes child after restart
    w.print("sh_1", "TOKEN=after-restart")
    await w.noticed("child", "TOKEN=after-restart")
    expect(w.delivered.some((d) => d.sessionID === "lead" && d.text.includes("TOKEN=after-restart"))).toBe(false)

    // Legacy record still delivers to its stored owner ("lead")
    w.print("sh_legacy", "OLD=kept")
    await w.noticed("lead", "OLD=kept")
  })
})
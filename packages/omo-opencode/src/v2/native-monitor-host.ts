import { setTimeout as delay } from "node:timers/promises"
import { z } from "zod"
import {
  MonitorTrackingUnavailableError,
  type DurableMonitorHost,
  type StoredMonitor,
} from "../features/monitor/durable-host"
import { KILL_GRACE_MS, killProcessGroup } from "../features/monitor/process"
import { log } from "../shared/logger"
import { tokenizeCommand } from "../tools/interactive-bash/tools"
import type { V2PluginContext, V2Registration, V2ShellCommands, V2StorageDomain } from "./context-types"
import { followShell, isShellNotFound } from "./native-monitor-source"

const PREFIX = "monitor/"
const EXIT_POLL_MS = 100

const storedMonitor = z.object({
  id: z.string(),
  shellID: z.string(),
  command: z.string(),
  label: z.string(),
  mode: z.enum(["idle", "live_safe"]),
  matchPattern: z.string().optional(),
  parentSessionId: z.string(),
  initiatorSessionId: z.string(),
  supervisorSessionId: z.string().optional(),
  startedAt: z.number(),
  maxRuntimeMs: z.number(),
  deliveredSeq: z.number(),
  batchSeq: z.number(),
  ended: z.literal(true).optional(),
})

function isMissingSession(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    (error._tag === "Session.NotFoundError" || error._tag === "SessionNotFoundError")
  )
}

/** A script that runs exactly the arguments of the tokenized command: the shell expands nothing in them. */
export function quoteMonitorCommand(command: string): string {
  const argv = tokenizeCommand(command, true)
  if (argv.length === 0) throw new Error("Cannot spawn an empty monitor command")
  return `exec -- ${argv.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ")}`
}

function shellCommands(context: V2PluginContext): V2ShellCommands | undefined {
  const { create, get, output, remove, track } = context.shell ?? {}
  return create && get && output && remove ? { create, get, output, remove, ...(track ? { track } : {}) } : undefined
}

class NativeMonitorHost implements DurableMonitorHost {
  readonly directory: string
  private readonly prefix: string
  private readonly starting = new Map<string, { readonly script: string; readonly env: NodeJS.ProcessEnv }>()
  private readonly closed = new AbortController()
  private hook: Promise<V2Registration> | undefined

  constructor(
    private readonly context: V2PluginContext,
    private readonly shell: V2ShellCommands,
    private readonly storage: V2StorageDomain,
  ) {
    this.directory = context.location.directory
    this.prefix = `${PREFIX}${encodeURIComponent(this.directory)}/`
  }

  async start(input: Parameters<DurableMonitorHost["start"]>[0]): Promise<string> {
    // The host derives a command's environment and shell itself, and its metadata would show a session's monitor as a
    // shell that the agent started. The hook replaces the placeholder with the monitor's own command and environment.
    const placeholder = `omo-monitor:${input.id}`
    this.starting.set(placeholder, {
      script: quoteMonitorCommand(input.command),
      env: { ...(input.env ?? process.env) },
    })
    try {
      await this.registerHook()
      const { data } = await this.shell.create({
        command: placeholder,
        cwd: process.cwd(),
        timeout: input.maxRuntimeMs,
        metadata: { monitorID: input.id },
      })
      return data.id
    } finally {
      this.starting.delete(placeholder)
    }
  }

  canTrackSession(): boolean {
    return this.shell.track !== undefined
  }

  async track(monitor: Pick<StoredMonitor, "shellID" | "parentSessionId" | "label">): Promise<void> {
    if (!this.shell.track) {
      throw new MonitorTrackingUnavailableError("Host does not support tracking subagent monitors")
    }
    await this.shell.track({
      id: monitor.shellID,
      sessionID: monitor.parentSessionId,
      label: monitor.label,
    })
  }

  async isExternallyCancelled(monitor: Pick<StoredMonitor, "shellID">): Promise<boolean> {
    try {
      const { data } = await this.shell.get({ id: monitor.shellID }, { signal: this.closed.signal })
      return data.status === "killed"
    } catch (error) {
      if (isShellNotFound(error)) return true
      return false
    }
  }

  attach(monitor: Pick<StoredMonitor, "shellID" | "maxRuntimeMs">) {
    return followShell(this.shell, monitor.shellID, monitor.maxRuntimeMs)
  }

  async load(): Promise<StoredMonitor[]> {
    const monitors: StoredMonitor[] = []
    const elsewhere = new Set<string>()
    let after: string | undefined
    do {
      const page = await this.storage.scan({ prefix: PREFIX, ...(after ? { after } : {}) })
      for (const { key, value } of page.entries) {
        if (key.startsWith(this.prefix)) {
          const monitor = storedMonitor.safeParse(value)
          if (monitor.success) monitors.push(monitor.data)
          else log("[v2] Ignored an unreadable monitor record", { key, error: String(monitor.error) })
        } else elsewhere.add(decodeURIComponent(key.slice(PREFIX.length, key.lastIndexOf("/"))))
      }
      after = page.next
    } while (after)
    for (const directory of elsewhere) this.openLocation(directory)
    return monitors
  }

  save(monitor: StoredMonitor): Promise<void> {
    return this.storage.set(`${this.prefix}${monitor.id}`, { ...monitor })
  }

  async discard(monitor: StoredMonitor): Promise<void> {
    const id = monitor.shellID
    try {
      const { data } = await this.shell.get({ id }, { signal: this.closed.signal })
      if (data.status === "running" && data.pid !== undefined) {
        killProcessGroup(data.pid, "SIGTERM")
        const deadline = Date.now() + KILL_GRACE_MS
        while (Date.now() < deadline) {
          await delay(EXIT_POLL_MS, undefined, { signal: this.closed.signal })
          if ((await this.shell.get({ id }, { signal: this.closed.signal })).data.status !== "running") break
        }
      }
    } catch (error) {
      if (!isShellNotFound(error)) throw error
    }
    try {
      await this.shell.remove({ id })
    } catch (error) {
      if (!isShellNotFound(error)) throw error
    }
    await this.storage.remove(`${this.prefix}${monitor.id}`)
  }

  async sessionExists(sessionID: string): Promise<boolean> {
    try {
      await this.context.session.get({ sessionID })
      return true
    } catch (error) {
      if (isMissingSession(error)) return false
      throw error
    }
  }

  async close(): Promise<void> {
    this.closed.abort()
    await (await this.hook)?.dispose()
  }

  private registerHook(): Promise<V2Registration> {
    if (!this.context.shell) throw new Error("Native monitors require the host shell domain")
    return (this.hook ??= this.context.shell.hook("create.before", (event) => {
      const monitor = this.starting.get(event.command)
      if (!monitor) return
      event.command = monitor.script
      event.shell = "/bin/sh"
      event.env = monitor.env
    }))
  }

  /**
   * After a restart the host opens a Location only when something uses it. A session that waits for its monitor does not,
   * so the first instance of this plugin opens the Locations that own monitors.
   */
  private openLocation(directory: string): void {
    void this.context.agent.list({ location: { directory } }).catch((error: unknown) => {
      log("[v2] Failed to open a location that owns monitors", { directory, error: String(error) })
    })
  }
}

/** Undefined on a host without daemon-backed plugin commands: monitors are then child processes of the server. */
export function createNativeMonitorHost(context: V2PluginContext): DurableMonitorHost | undefined {
  const shell = shellCommands(context)
  if (!shell || !context.storage || process.platform === "win32") return undefined
  return new NativeMonitorHost(context, shell, context.storage)
}

import { setTimeout as delay } from "node:timers/promises"
import { z } from "zod"
import {
  NativeShellUnavailableError,
  type DurableMonitorDiscardOptions,
  type DurableMonitorHost,
  type StoredMonitor,
} from "../features/monitor/durable-host"
import { KILL_GRACE_MS, killProcessGroup } from "../features/monitor/process"
import { log } from "../shared/logger"
import { tokenizeCommand } from "../tools/interactive-bash/tools"
import type {
  V2PluginContext,
  V2Registration,
  V2ShellCommands,
  V2StorageDomain,
  V2ToolExecuteContext,
} from "./context-types"
import { followShell, isShellNotFound } from "./native-monitor-source"
import { getV2ToolExecuteContext } from "./tool-bridge"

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
  hostManagedExit: z.literal(true).optional(),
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

const SAFE_SH_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/

/** A script that runs exactly the arguments of the tokenized command: the shell expands nothing in them. */
export function quoteMonitorCommand(command: string): string {
  const argv = tokenizeCommand(command, true)
  if (argv.length === 0) throw new Error("Cannot spawn an empty monitor command")
  return `exec -- ${argv.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" ")}`
}

/**
 * Quotes tokenized arguments without shell expansion while leaving safe program/flag tokens unquoted so
 * the host shell permission scanner sees the real command name and flags instead of an `exec --` wrapper.
 */
export function quoteNativeShellCommand(command: string): string {
  const argv = tokenizeCommand(command, true)
  if (argv.length === 0) throw new Error("Cannot spawn an empty monitor command")
  return argv.map((arg) => (SAFE_SH_TOKEN.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(" ")
}

function shellCommands(context: V2PluginContext): V2ShellCommands | undefined {
  const { create, get, output, remove } = context.shell ?? {}
  return create && get && output && remove ? { create, get, output, remove } : undefined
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
    if (input.useNativeShellJob) return this.startNativeShellJob(input)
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

  private async startNativeShellJob(input: Parameters<DurableMonitorHost["start"]>[0]): Promise<string> {
    const toolContext = getV2ToolExecuteContext(input.toolContext)
    if (!toolContext) {
      throw new NativeShellUnavailableError("Native background shell requires a V2 tool execution context")
    }
    const tools = await this.context.tool.list()
    const shellTool = tools.find((entry) => entry.name === "shell")
    if (!shellTool) {
      throw new NativeShellUnavailableError("The shell tool is not available for this agent")
    }
    const placeholder = `omo-monitor:${input.id}`
    this.starting.set(placeholder, {
      script: quoteNativeShellCommand(input.command),
      env: { ...(input.env ?? process.env) },
    })
    try {
      await this.registerHook()
      const result = await shellTool.execute(
        {
          command: placeholder,
          background: true,
          timeout: input.maxRuntimeMs,
        },
        {
          ...toolContext,
          progress: async () => {},
        },
      )
      const metadataID = typeof result.metadata?.shellID === "string" ? result.metadata.shellID : undefined
      const outputID =
        typeof result.output === "object" &&
        result.output !== null &&
        "shellID" in result.output &&
        typeof (result.output as { shellID?: unknown }).shellID === "string"
          ? (result.output as { shellID: string }).shellID
          : undefined
      const shellID = metadataID ?? outputID
      if (!shellID) {
        throw new Error("Host shell tool did not return a background shellID")
      }
      return shellID
    } finally {
      this.starting.delete(placeholder)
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

  async discard(monitor: StoredMonitor, options?: DurableMonitorDiscardOptions): Promise<void> {
    if (!options?.keepShell) {
      const cancelledQuietly = monitor.hostManagedExit
        ? await this.tryCancelNativeJob(monitor, options?.toolContext)
        : false
      if (!cancelledQuietly) {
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
          await this.shell.remove({ id })
        } catch (error) {
          if (!isShellNotFound(error)) throw error
        }
      }
    }
    await this.storage.remove(`${this.prefix}${monitor.id}`)
  }

  private async tryCancelNativeJob(monitor: StoredMonitor, toolContext: unknown): Promise<boolean> {
    try {
      const tools = await this.context.tool.list()
      const cancelTool = tools.find((entry) => entry.name === "cancel")
      if (!cancelTool) return false
      const callerCtx = getV2ToolExecuteContext(toolContext)
      const cancelCtx: V2ToolExecuteContext = {
        sessionID: monitor.parentSessionId,
        agent: callerCtx?.agent ?? "",
        messageID: callerCtx?.messageID ?? "",
        id: callerCtx?.id ?? "",
        signal: callerCtx?.signal ?? this.closed.signal,
        progress: async () => {},
      }
      await cancelTool.execute({ ids: [monitor.shellID] }, cancelCtx)
      return true
    } catch (error) {
      log("[v2] Falling back to direct shell stop after native job cancel failed", {
        monitorId: monitor.id,
        shellID: monitor.shellID,
        error: String(error),
      })
      return false
    }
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

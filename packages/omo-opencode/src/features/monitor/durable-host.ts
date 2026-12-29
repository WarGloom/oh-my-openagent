import type { MonitoredProcess } from "./process"
import type { MonitorId, MonitorMode } from "./types"

/** What the next plugin instance needs to take a monitor over. The host replays the output from its beginning. */
export interface StoredMonitor {
  readonly id: MonitorId
  readonly shellID: string
  readonly command: string
  readonly label: string
  readonly mode: MonitorMode
  readonly matchPattern?: string
  readonly parentSessionId: string
  readonly initiatorSessionId: string
  /** Direct parent of a subagent-owned monitor; keeps parent visibility and stop access across restarts. */
  readonly supervisorSessionId?: string
  /** True when the monitor runs as a native background shell job whose exit/holding/restart are owned by the host. */
  readonly hostManagedExit?: true
  readonly startedAt: number
  readonly maxRuntimeMs: number
  /** Matching lines up to this sequence number are settled: the session has them, or read them with monitor_output. */
  readonly deliveredSeq: number
  readonly batchSeq: number
  /** The monitor is over for its session. Only its process and this record are left to remove. */
  readonly ended?: true
}

export type DurableMonitorSource = Omit<MonitoredProcess, "kill"> & {
  /** Stops reading and leaves the process alone. */
  readonly detach: () => void
}

export class NativeShellUnavailableError extends Error {
  readonly name = "NativeShellUnavailableError"
}

export interface DurableMonitorDiscardOptions {
  /** Keep the underlying host shell intact (used when the host itself owns exit notification and shell release). */
  readonly keepShell?: boolean
  readonly toolContext?: unknown
}

/** Runs monitor processes outside this server process, so that a planned restart does not end them. */
export interface DurableMonitorHost {
  readonly directory: string
  readonly start: (input: {
    readonly id: MonitorId
    readonly command: string
    readonly env?: Readonly<Record<string, string>>
    readonly maxRuntimeMs: number
    readonly useNativeShellJob?: boolean
    readonly toolContext?: unknown
  }) => Promise<string>
  readonly attach: (monitor: Pick<StoredMonitor, "id" | "shellID" | "maxRuntimeMs">) => DurableMonitorSource
  readonly load: () => Promise<StoredMonitor[]>
  readonly save: (monitor: StoredMonitor) => Promise<void>
  /** Ends the process if it still runs (unless keepShell is set), then forgets it and its record. */
  readonly discard: (monitor: StoredMonitor, options?: DurableMonitorDiscardOptions) => Promise<void>
  readonly sessionExists: (sessionID: string) => Promise<boolean>
  readonly close: () => Promise<void>
}

export interface MonitorOwner {
  readonly release: () => Promise<void>
}

const OWNERS_KEY = "__omoMonitorOwners"

/**
 * Makes `owner` the only reader of the directory's monitors and returns the previous one, which must let go first.
 * A plugin reload imports this module again, so the owners live on `globalThis`.
 */
export function takeMonitorOwnership(directory: string, owner: MonitorOwner): MonitorOwner | undefined {
  const shared = globalThis as typeof globalThis & { [OWNERS_KEY]?: Map<string, MonitorOwner> }
  const owners = (shared[OWNERS_KEY] ??= new Map())
  const previous = owners.get(directory)
  owners.set(directory, owner)
  return previous
}

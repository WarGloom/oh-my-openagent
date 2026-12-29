import type { log } from "../../shared"
import {
  MonitorTrackingUnavailableError,
  takeMonitorOwnership,
  type DurableMonitorHost,
  type MonitorOwner,
  type StoredMonitor,
} from "./durable-host"
import type { MonitorSettlement } from "./output-injector-types"
import type { MonitoredProcess } from "./process"
import type { MonitorId } from "./types"

type RestoredMonitor = { readonly stored: StoredMonitor; readonly process: MonitoredProcess }

/** This plugin instance's monitors on a durable host, with their stored records. Writes of one monitor keep their order. */
export class DurableMonitors {
  private readonly entries = new Map<MonitorId, StoredMonitor>()
  private readonly writes = new Map<MonitorId, Promise<void>>()

  constructor(
    private readonly host: DurableMonitorHost,
    private readonly logger: typeof log,
  ) {}

  canTrackSession(): boolean {
    return this.host.canTrackSession?.() === true && this.host.track !== undefined
  }

  isExternallyCancelled(id: MonitorId): Promise<boolean> {
    const entry = this.entries.get(id)
    if (!entry || entry.supervisorSessionId === undefined || !this.host.isExternallyCancelled) {
      return Promise.resolve(false)
    }
    return this.host.isExternallyCancelled(entry)
  }

  async start(
    monitor: Omit<StoredMonitor, "shellID" | "deliveredSeq" | "batchSeq" | "ended">,
    env: Readonly<Record<string, string>> | undefined,
  ): Promise<MonitoredProcess> {
    const isChildOwned = monitor.supervisorSessionId !== undefined
    if (isChildOwned && !this.canTrackSession()) {
      throw new MonitorTrackingUnavailableError("Host does not support tracking subagent monitors")
    }
    const { id, command, maxRuntimeMs } = monitor
    const shellID = await this.host.start({ id, command, env, maxRuntimeMs })
    const stored: StoredMonitor = { ...monitor, shellID, deliveredSeq: 0, batchSeq: 0 }
    try {
      await this.host.save(stored)
      if (isChildOwned) {
        await this.host.track!(stored)
      }
    } catch (error) {
      await this.host.discard(stored)
      throw error
    }
    return this.follow(stored)
  }

  /**
   * Takes over what an earlier server or plugin instance left running, without waiting for the processes themselves. A
   * process whose session is gone, or whose monitor was stopped, is ended.
   */
  async takeOver(owner: MonitorOwner): Promise<RestoredMonitor[]> {
    await takeMonitorOwnership(this.host.directory, owner)?.release()
    const restored: RestoredMonitor[] = []
    for (const stored of await this.host.load()) {
      this.entries.set(stored.id, stored)
      if (stored.ended || !(await this.sessionExists(stored))) {
        void this.end(stored.id)
      } else {
        if (stored.supervisorSessionId !== undefined) {
          if (!this.canTrackSession()) {
            this.logger("[monitor] Discarding restored subagent monitor without host tracking capability", {
              monitorId: stored.id,
            })
            void this.end(stored.id)
            continue
          }
          try {
            await this.host.track!(stored)
          } catch (error) {
            this.logger("[monitor] Failed to re-track restored subagent monitor; discarding", {
              monitorId: stored.id,
              error,
            })
            void this.end(stored.id)
            continue
          }
        }
        restored.push({ stored, process: this.follow(stored) })
      }
    }
    return restored
  }

  settle(settled: MonitorSettlement): void {
    if (settled.ended) {
      void this.end(settled.monitorId)
      return
    }
    const entry = this.entries.get(settled.monitorId)
    if (!entry) return
    const next = {
      ...entry,
      deliveredSeq: Math.max(entry.deliveredSeq, settled.through),
      batchSeq: settled.batchSeq,
    }
    this.entries.set(entry.id, next)
    void this.write(next)
  }

  /** The session needs nothing more from this monitor. The record goes last, so an interrupted removal is repeated. */
  end(id: MonitorId): Promise<void> {
    const entry = this.entries.get(id)
    if (!entry) return Promise.resolve()
    this.entries.delete(id)
    return this.write({ ...entry, ended: true })
      .then(() => this.host.discard(entry))
      .catch((error) => this.logger("[monitor] Failed to remove a monitor process", { monitorId: id, error }))
  }

  async flush(): Promise<void> {
    await Promise.all(this.writes.values())
  }

  close(): Promise<void> {
    return this.host.close()
  }

  private follow(stored: StoredMonitor): MonitoredProcess {
    this.entries.set(stored.id, stored)
    const source = this.host.attach(stored)
    return {
      ...source,
      kill: () => {
        source.detach()
        this.end(stored.id)
      },
    }
  }

  private sessionExists(entry: StoredMonitor): Promise<boolean> {
    return this.host.sessionExists(entry.parentSessionId).catch((error) => {
      this.logger("[monitor] Kept a monitor whose session could not be read", { monitorId: entry.id, error })
      return true
    })
  }

  private write(entry: StoredMonitor): Promise<void> {
    const write = (this.writes.get(entry.id) ?? Promise.resolve())
      .then(() => this.host.save(entry))
      .catch((error) => this.logger("[monitor] Failed to store a monitor record", { monitorId: entry.id, error }))
    this.writes.set(entry.id, write)
    void write.then(() => {
      if (this.writes.get(entry.id) === write) this.writes.delete(entry.id)
    })
    return write
  }
}

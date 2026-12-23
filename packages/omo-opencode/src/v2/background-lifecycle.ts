import { createHash } from "node:crypto"
import { z } from "zod"
import { setImmediate, setTimeout as delay } from "node:timers/promises"
import type { BackgroundManager } from "../features/background-agent/manager"
import type { NativeBackgroundLifecycle } from "../features/background-agent/native-lifecycle"
import type { BackgroundTask } from "../features/background-agent/types"
import { TERMINAL_TASK_TTL_MS } from "../features/background-agent/constants"
import { getRegisteredBackgroundTask, takeBackgroundTasksAfterReload } from "../features/background-agent/task-registry"
import type { V2IdleHookEvent, V2PluginContext, V2StorageDomain } from "./context-types"
import { backgroundTaskRecord, encodeBackgroundTask } from "./background-task-record"
import { bindNativeTeamJobs, unbindNativeTeamJobs } from "./native-team-jobs"
import { stopNativeTeamMailbox } from "./native-team-mailbox"
import { bindNativeCommandJobs } from "./config-bridge/command-subtasks"
import { log } from "../shared/logger"

// Same wording as the host's own notice for children it resumes after a restart (SessionRestart).
const RESTART_NOTICE =
  "The server restarted while you were working. Continue from where you left off without repeating completed work."

function messageID(task: BackgroundTask, kind: string): string {
  return `msg_${createHash("sha256")
    .update(
      `${kind}:${task.id}:${task.currentAttemptID ?? ""}:${task.parentMessageId}:${task.startedAt?.toISOString() ?? task.sessionId}`,
    )
    .digest("hex")
    .slice(0, 26)}`
}

function isFinished(task: BackgroundTask): boolean {
  return task.status !== "running" && task.status !== "pending"
}

function archivable(task: BackgroundTask) {
  return isFinished(task) && task.nativeAdmissionID !== undefined && task.nativeRun !== undefined &&
    !task.pendingResume
}

/** The host owns the reports of these runs, so a manager would only track them to clean them up again. */
function finishedBeforeCleanupAge(task: BackgroundTask): boolean {
  return (
    isFinished(task) &&
    task.nativeRun !== undefined &&
    // Mailbox delivery finds a team member through its tracked task for as long as the team exists.
    task.teamRunId === undefined &&
    task.completedAt !== undefined &&
    Date.now() - task.completedAt.getTime() > TERMINAL_TASK_TTL_MS
  )
}

export class V2BackgroundLifecycle implements NativeBackgroundLifecycle {
  private manager?: BackgroundManager
  private readonly restored: Array<BackgroundTask & { readonly recoveryPrompt?: string }> = []
  /** Child session to task, so that a lookup reads one record. */
  private readonly taskIDs = new Map<string, string>()
  private readonly recovered = new Set<string>()
  private readonly idleBeforeSetup = new Set<string>()
  private readonly migrated: BackgroundTask[] = []
  private settled: BackgroundTask[] = []
  private readonly removed = new Set<string>()
  private readonly delivered = new Map<string, string>()
  private readonly delivering = new Map<string, Promise<void>>()
  private readonly idle = new Map<string, V2IdleHookEvent>()
  private stopped = false
  private readonly prefix: string
  private readonly archivePrefix: string

  constructor(
    private readonly context: V2PluginContext,
    private readonly storage: V2StorageDomain,
  ) {
    const directory = encodeURIComponent(context.location.directory)
    this.prefix = `background-task/${directory}/`
    this.archivePrefix = `background-task-archive/${directory}/`
  }

  async load(): Promise<void> {
    const domain = this.context.experimental.subagent
    const recovery = this.storage.move && await domain?.recoveryWork?.()
    const active = new Set(recovery ? recovery.active.map((run) => run.generation) : [])
    let after: string | undefined
    do {
      // A legacy page contains full task payloads, including prompts. Bound each synchronous KV read.
      const page = await this.storage.scan({ prefix: this.prefix, ...(after ? { after } : {}), ...(recovery ? { limit: 16 } : {}) })
      for (const entry of page.entries) {
        // The local host calls can all resolve without giving the event loop a turn.
        await setImmediate()
        const task = backgroundTaskRecord.parse(entry.value)
        if (recovery && archivable(task) && entry.key === this.prefix + task.id &&
          task.nativeRun && !active.has(task.nativeRun.generation)) {
          await this.storage.move?.({
            from: entry.key,
            to: this.archivePrefix + task.id,
            expected: z.json().parse(entry.value),
          })
          continue
        }
        if (task.sessionId) this.taskIDs.set(task.sessionId, task.id)
        if (task.deliveredNoticeID) this.delivered.set(task.id, task.deliveredNoticeID)
        if (
          task.deliveredNoticeID &&
          task.completedAt &&
          Date.now() - task.completedAt.getTime() > TERMINAL_TASK_TTL_MS
        ) {
          await this.storage.remove(entry.key)
          continue
        }
        const child = await this.context.session
          .get({ sessionID: task.sessionId ?? task.parentSessionId })
          .catch((error: unknown) => {
            if (typeof error === "object" && error !== null && "_tag" in error && error._tag === "Session.NotFoundError")
              return undefined
            throw error
          })
        if (!child) {
          this.removed.add(task.id)
          await this.storage.remove(entry.key)
          continue
        }
        if (task.sessionId && child.parentID !== task.parentSessionId) continue
        if (task.sessionId && child.model)
          task.model = {
            ...task.model,
            providerID: child.model.providerID,
            modelID: child.model.id,
            variant: child.model.variant,
          }
        if (task.sessionId && child.time.idle !== undefined && child.time.idle >= (child.time.busy ?? 0))
          this.idleBeforeSetup.add(task.id)
        this.restored.push(task)
      }
      after = page.next
    } while (after)
  }

  async onIdle(event: V2IdleHookEvent): Promise<void> {
    const task = this.manager?.findBySession(event.sessionID)
    if (task?.nativeAdmissionID) return
    if (task && task.status !== "running") return
    if (task?.status === "running") await this.save(task)
    if (task || !this.manager) this.idle.set(event.sessionID, event)
    if (!this.stopped && event.background.length === 0) {
      await this.manager?.completeNativeTask(event.sessionID)
      for (const [ancestorID, idle] of this.idle) {
        if (!idle.background.some((job) => job.sessionID === event.sessionID)) continue
        const task = this.manager?.findBySession(ancestorID)
        if (!task || task.status !== "running") continue
        this.idle.delete(ancestorID)
        await this.context.session.synthetic({
          sessionID: ancestorID,
          id: messageID(task, `settled:${event.sessionID}`),
          text: "The descendant's background work settled. Consume its results before reporting completion.",
          resume: true,
        })
      }
    }
  }

  connect(manager: BackgroundManager): void {
    this.manager = manager
    bindNativeTeamJobs(this.context, manager, (sessionID, parentSessionID) =>
      this.findRetainedTask(sessionID, parentSessionID),
    )
    bindNativeCommandJobs(this.context, manager)
    const retained = takeBackgroundTasksAfterReload(this.context.location.directory)
    const retainedIDs = new Set(retained.map((task) => task.id))
    for (const task of retained) {
      if (this.removed.has(task.id)) continue
      if (this.restored.some((record) => record.id === task.id)) continue
      this.restored.push(task)
      this.migrated.push(task)
    }
    for (const task of [...this.restored].sort(
      (left, right) => Number(left.status === "pending") - Number(right.status === "pending"),
    )) {
      if (task.status === "pending" && !task.sessionId) continue
      const previous = getRegisteredBackgroundTask(task.id)
      const runningInProcess =
        previous?.sessionId === task.sessionId &&
        previous?.parentSessionId === task.parentSessionId &&
        previous.status === "running"
      if (finishedBeforeCleanupAge(task)) this.settled.push(task)
      else manager.adoptRetainedTask(task)
      if (!retainedIDs.has(task.id) && !runningInProcess) this.recovered.add(task.id)
    }
  }

  // The host releases the claims of plugin-admitted children and leaves their recovery to the plugin, so it adds no
  // restart notice for them. Only a task this plugin recovered from storage lived through a restart: a reload keeps
  // the retained or in-process task, and a child that was idle already has no interrupted turn.
  async announceRestart(task: BackgroundTask): Promise<void> {
    if (this.stopped || !task.sessionId || !this.recovered.has(task.id) || this.idleBeforeSetup.has(task.id)) return
    const messages = await this.context.session.context({ sessionID: task.sessionId })
    // The last message is stable until the child resumes, so a repeated recovery pass of one restart reuses the ID.
    await this.context.session.synthetic({
      sessionID: task.sessionId,
      id: messageID(task, `restart:${messages.at(-1)?.id ?? "initial"}`),
      text: RESTART_NOTICE,
      description: "Continuing after restart",
      metadata: { notice: "restart" },
      delivery: "steer",
      resume: false,
    })
  }

  hasPendingWork(sessionID: string): boolean {
    return !this.manager || this.manager.hasActiveChildTasks(sessionID) || this.manager.hasPendingParentWake(sessionID)
  }

  private async waitForRecoveryAgents(signal?: AbortSignal): Promise<void> {
    const agents = new Set<string>()
    for (const task of this.restored) {
      try {
        if (!task.nativeAdmissionID || (task.status !== "running" && task.status !== "pending")) continue
        agents.add(task.agent)
        if (task.nativeInvocation?.agent) agents.add(task.nativeInvocation.agent)
      } catch (error) {
        log("[v2] Recovery task agent lookup failed", { error: String(error) })
      }
    }
    const deadline = Date.now() + 10_000
    let readError: unknown
    while (!this.stopped && !signal?.aborted) {
      const available = new Set(
        await this.context.agent
          .list()
          .then(({ data }) => data.map((agent) => agent.id))
          .catch((error: unknown) => {
            readError = error
            return []
          }),
      )
      if ([...agents].every((id) => available.has(id))) break
      if (Date.now() >= deadline) {
        log("[v2] Recovery agent visibility timed out", {
          missing: [...agents].filter((id) => !available.has(id)),
          ...(readError === undefined ? {} : { error: String(readError) }),
        })
        break
      }
      try {
        await delay(50, undefined, { signal })
      } catch (error) {
        if (signal?.aborted) return
        throw error
      }
    }
  }

  async start(signal?: AbortSignal): Promise<void> {
    // Agent IDs can be visible before later plugins publish their permissions.
    try {
      while (!this.stopped && !signal?.aborted) {
        if ((await this.context.plugin.list()).ready) break
        await delay(50, undefined, { signal })
      }
    } catch (error) {
      if (!signal?.aborted) throw error
    }
    if (this.stopped || signal?.aborted) return
    try {
      await this.waitForRecoveryAgents(signal)
    } catch (error) {
      log("[v2] Recovery agent visibility failed", { severity: "error", error: String(error) })
    }
    if (this.stopped || signal?.aborted) return
    await this.manager?.restoreNativeJobs(this.settled)
    this.settled = []
    if (this.stopped) return
    for (const task of this.migrated) await this.save(task)
    for (const event of this.idle.values()) {
      if (event.background.length === 0) await this.manager?.completeNativeTask(event.sessionID)
    }
    for (const task of this.restored) {
      if (this.stopped) return
      if (task.nativeAdmissionID) continue
      if (task.status === "pending" && !task.sessionId) {
        this.manager?.adoptRetainedTask(task)
        continue
      }
      if (isFinished(task)) {
        if (this.delivered.get(task.id) !== messageID(task, "complete")) await this.manager?.notifyNativeTask(task.id)
        continue
      }
      if ((!this.recovered.has(task.id) && !this.idleBeforeSetup.has(task.id)) || !task.sessionId) continue
      const messages = await this.context.session.context({ sessionID: task.sessionId })
      if (this.stopped) return
      const idleID = messages.findLast((message) => message.type === "idle")?.id ?? "initial"
      // Re-admission wakes recovered notices too, even when this ID was already delivered.
      // Retained identities suppress recovery messages for children still running on this host.
      await this.context.session.synthetic({
        sessionID: task.sessionId,
        id: messageID(task, `recover:${idleID}`),
        text:
          task.recoveryPrompt ??
          "Continue the existing delegated task, including any pending background results. Report the final result when all work finishes.",
        delivery: "steer",
        resume: true,
      })
    }
  }

  async save(task: BackgroundTask): Promise<void> {
    if (task.sessionId) {
      this.idle.delete(task.sessionId)
      this.taskIDs.set(task.sessionId, task.id)
    }
    const key = this.prefix + task.id
    const value = encodeBackgroundTask({
      ...task,
      deliveredNoticeID: this.delivered.get(task.id),
      ...(task.pendingResume ? { status: "running" as const } : {}),
      recoveryPrompt: task.pendingResume ? task.prompt : undefined,
    })
    const domain = this.context.experimental.subagent
    const run = this.storage.move && domain?.recoveryWork && archivable(task) ? task.nativeRun : undefined
    await this.storage.set(key, value)
    if (!run) return
    const receipt = await domain?.get({ run })
    if (receipt?.status === "completed" || receipt?.status === "error" || receipt?.status === "cancelled") {
      await this.storage.move?.({ from: key, to: this.archivePrefix + task.id, expected: value })
    }
  }

  async findFinished(taskID: string): Promise<BackgroundTask | undefined> {
    const stored = (await this.storage.get(this.prefix + taskID)) ?? (await this.storage.get(this.archivePrefix + taskID))
    if (stored === undefined) return undefined
    const task = backgroundTaskRecord.parse(stored)
    return isFinished(task) ? task : undefined
  }

  async findRetainedTask(sessionID: string, parentSessionID: string): Promise<BackgroundTask | undefined> {
    const taskID = this.taskIDs.get(sessionID) ?? (await this.recordedTaskID(sessionID))
    if (taskID === undefined) return undefined
    const local = await this.findInLocation(this.prefix, taskID, sessionID, parentSessionID)
    if (local || !this.context.message) return local
    const child = await this.context.session.get({ sessionID })
    if (!child || child.id !== sessionID || child.parentID !== parentSessionID) return undefined
    const directories = new Set<string>()
    const query = { sessionID, type: "location-switched" as const, limit: 200 }
    let page = await this.context.message.list({ ...query, order: "asc" })
    let last: string | undefined
    while (page.data.length) {
      for (const move of page.data) {
        if (move.type !== "location-switched") continue
        const from = move.previous?.location.directory
        if (last !== undefined && from !== last) throw new Error("Retained-session recovery denied: inconsistent move history")
        if (from) directories.add(from)
        last = move.location.directory
      }
      if (!page.cursor.next) break
      page = await this.context.message.list({ ...query, cursor: page.cursor.next })
    }
    if (last !== this.context.location.directory) return undefined
    directories.delete(last)
    let found: BackgroundTask | undefined
    for (const directory of directories) {
      const candidate = await this.findInLocation(
        `background-task/${encodeURIComponent(directory)}/`,
        taskID,
        sessionID,
        parentSessionID,
      )
      if (!candidate) continue
      if (found) throw new Error("Retained-session recovery denied: ambiguous task ownership across locations")
      found = candidate
    }
    return found
  }

  /** Every native launch stamps its task ID on the prompt that opens the child session, whichever process or location ran it. */
  private async recordedTaskID(sessionID: string): Promise<string | undefined> {
    const page = await this.context.message?.list({ sessionID, type: "user", order: "asc", limit: 1 })
    const taskID = page?.data[0]?.metadata?.omoTaskID
    return typeof taskID === "string" ? taskID : undefined
  }

  private async findInLocation(
    prefix: string,
    taskID: string,
    sessionID: string,
    parentSessionID: string,
  ): Promise<BackgroundTask | undefined> {
    const stored = (await this.storage.get(prefix + taskID)) ??
      (await this.storage.get(prefix.replace("background-task/", "background-task-archive/") + taskID))
    if (stored === undefined) return undefined
    const task = backgroundTaskRecord.parse(stored)
    if (task.sessionId !== sessionID) return undefined
    if (task.parentSessionId !== parentSessionID || task.id !== taskID) {
      throw new Error("Retained-session recovery denied: task ownership or storage identity mismatch")
    }
    return task
  }

  async notify(task: BackgroundTask, text: string): Promise<void> {
    if (task.nativeRun) return this.save(task)
    const noticeID = messageID(task, "complete")
    const pending = this.delivering.get(noticeID)
    if (pending) return pending
    if (this.delivered.get(task.id) === noticeID) return this.save(task)

    const delivery = this.deliverNotice(task, noticeID, text)
    this.delivering.set(noticeID, delivery)
    try {
      await delivery
    } finally {
      this.delivering.delete(noticeID)
    }
  }

  private async deliverNotice(task: BackgroundTask, noticeID: string, text: string): Promise<void> {
    await this.save(task)
    await this.context.session.synthetic({
      sessionID: task.parentSessionId,
      id: noticeID,
      text,
      description: task.description,
      delivery: "steer",
      resume: true,
    })
    this.delivered.set(task.id, noticeID)
    await this.save(task)
  }

  async dispose(): Promise<void> {
    this.stopped = true
    unbindNativeTeamJobs(this.context)
    stopNativeTeamMailbox(this.context)
  }
}

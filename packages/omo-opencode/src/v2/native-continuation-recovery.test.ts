import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { isDeepStrictEqual } from "node:util"
import type { V2StorageDomain } from "./context-types"
import { BackgroundManager } from "../features/background-agent/manager"
import {
  archiveBackgroundTask,
  clearBackgroundTaskRegistryForTesting,
} from "../features/background-agent/task-registry"
import { backgroundTaskRecord, encodeBackgroundTask } from "./background-task-record"
import { cleanupNativeFixtures, cleanups, completedFixture } from "./native-subagent-jobs-test-fixture"
import { V2BackgroundLifecycle } from "./background-lifecycle"
import { createBackgroundCancel } from "../tools/background-task/create-background-cancel"
import { releaseAllPromptAsyncReservationsForTesting } from "../shared/prompt-async-gate"

afterEach(cleanupNativeFixtures)

describe("native task entrypoint retained continuation", () => {
  it("does not read archived records at startup and continues an old task_id on demand", async () => {
    const f = await completedFixture()
    await f.manager.shutdown()
    clearBackgroundTaskRegistryForTesting()
    const directory = encodeURIComponent(f.context.location.directory)
    const prefix = `background-task/${directory}/`
    f.fake.sessionHistory(f.sessionID).push({
      type: "user", id: "msg_original", text: f.retained.prompt, metadata: { omoTaskID: f.task.id }, time: { created: 1 },
    })
    const records = new Map<string, Parameters<V2StorageDomain["set"]>[1]>(
      [f.retained, ...Array.from({ length: 20 }, (_, i) => ({ ...f.retained, id: `finished-${i}` }))].map((task) => [
        prefix + task.id,
        encodeBackgroundTask({ ...task, completedAt: new Date(0) }),
      ]),
    )
    let scanned = 0
    const storage: V2StorageDomain = {
      get: async (key) => records.get(key),
      set: async (key, value) => { records.set(key, value) },
      remove: async (key) => { records.delete(key) },
      scan: async ({ prefix }) => {
        const entries = [...records].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value }))
        scanned += entries.length
        return { entries }
      },
      move: async ({ from, to, expected }) => {
        const value = records.get(from)
        if (value === undefined || !isDeepStrictEqual(value, expected)) return false
        records.set(to, value)
        records.delete(from)
        return true
      },
    }
    const domain = { ...f.context.experimental.subagent, ...f.domain, recoveryWork: async () => ({ active: [], reports: [] }) }
    const context = { ...f.context, experimental: { ...f.context.experimental, subagent: domain } }
    const before = f.session.mock.calls.length
    await new V2BackgroundLifecycle(context, storage).load()
    const lifecycle = new V2BackgroundLifecycle(context, storage)
    scanned = 0
    await lifecycle.load()
    expect(scanned).toBe(0)
    expect(f.session.mock.calls.length).toBe(before)
    expect(await lifecycle.findFinished(f.task.id)).toMatchObject({ id: f.task.id, status: "completed" })

    const jobs = f.createJobs((sessionID, parentID) => lifecycle.findRetainedTask(sessionID, parentID))
    const manager = new BackgroundManager({ pluginContext: f.input, nativeJobs: jobs, nativeLifecycle: lifecycle })
    cleanups.push(() => manager.shutdown())
    lifecycle.connect(manager)
    await lifecycle.start()
    const started = f.nextStart()
    await f.execute(manager)
    await started
    const continued = manager.waitForNativeTask(f.task.id, new AbortController().signal)
    f.finish([...f.rows.values()].at(-1)?.admissionID ?? "")
    expect(await continued).toMatchObject({ id: f.task.id, sessionId: f.sessionID, status: "completed" })
  })
  it("recovers a cold child from the authenticated former location", async () => {
    const f = await completedFixture()
    const storage = f.context.storage
    if (!storage) throw new Error("native fixture storage missing")
    const oldDirectory = `${f.context.location.directory}/former-worktree`
    const currentKey = `background-task/${encodeURIComponent(f.context.location.directory)}/${f.task.id}`
    const oldKey = `background-task/${encodeURIComponent(oldDirectory)}/${f.task.id}`
    const record = await storage.get(currentKey)
    if (!record) throw new Error("native fixture task record missing")
    await storage.remove(currentKey)
    await storage.set(oldKey, encodeBackgroundTask(backgroundTaskRecord.parse(record)))
    f.fake
      .sessionHistory(f.sessionID)
      .push({
        id: "msg_location_switch",
        type: "location-switched",
        previous: { location: { directory: oldDirectory } },
        location: { directory: f.context.location.directory },
        time: { created: 1948 },
      })
    await f.manager.shutdown()
    clearBackgroundTaskRegistryForTesting()
    const manager = new BackgroundManager({
      pluginContext: f.input,
      nativeJobs: f.createJobs(),
      preserveSessionsOnShutdown: true,
    })
    cleanups.push(() => manager.shutdown())
    await manager.restoreNativeJobs()
    const started = f.nextStart()
    await f.execute(manager)
    await started
    const admissionID = [...f.rows.values()].at(-1)?.admissionID ?? ""
    f.finish(admissionID)
    const continued = await manager.waitForNativeTask(
      f.task.id,
      new AbortController().signal,
    )
    expect(continued.id).toBe(f.task.id)
    expect(continued.sessionId).toBe(f.sessionID)
  })
  it.each([
    "archive",
    "durable",
    "restart",
    "reload-variant",
    "reload-default-switch",
    "reload-chain",
    "reload-compacted",
    "error-durable",
    "error-restart",
    "error-chain",
  ] as const)("continues the original child after cleanup from %s", async (source) => {
    // given a terminal child removed through the manager's cleanup timer
    const f = await completedFixture(source.startsWith("error-") ? "error" : "completed")
    let manager = f.manager
    if (source === "archive") {
      await f.context.storage?.remove(
        `background-task/${encodeURIComponent(f.context.location.directory)}/${f.task.id}`,
      )
    }
    if (source === "restart" || source === "error-restart") {
      await manager.shutdown()
      clearBackgroundTaskRegistryForTesting()
      manager = new BackgroundManager({
        pluginContext: f.input,
        nativeJobs: f.createJobs(),
        preserveSessionsOnShutdown: true,
      })
      cleanups.push(() => manager.shutdown())
      await manager.restoreNativeJobs()
    }
    if (
      source === "reload-variant" ||
      source === "reload-default-switch" ||
      source === "reload-chain" ||
      source === "reload-compacted" ||
      source === "error-chain"
    ) {
      const storage = f.context.storage
      const get = f.session.getMockImplementation()
      if (!storage || !get) throw new Error("native fixture missing")
      await manager.shutdown()
      // The refused session: one fallback switch after the task started, then a completed auto compaction.
      const compacted = source === "reload-compacted"
      const model = compacted
        ? { providerID: "meridian-agy", id: "gemini-4-neon-medium", variant: "high" }
        : source === "reload-variant"
          ? { providerID: "test", id: "model", variant: "max" }
          : { providerID: "switched", id: "model2", variant: source === "reload-default-switch" ? undefined : "high" }
      const previous = compacted
        ? { providerID: "openai", id: "gpt-6.2-sol", variant: "medium" }
        : { providerID: "test", id: "model", variant: source === "reload-default-switch" ? "default" : "max" }
      const intermediate = { providerID: "test", id: "intermediate", variant: "medium" }
      const created = f.retained.startedAt?.getTime() ?? 0
      if (source === "reload-chain" || source === "error-chain")
        f.fake
          .sessionHistory(f.sessionID)
          .push({ id: "msg_first_switch", type: "model-switched", previous, model: intermediate, time: { created } })
      if (source !== "reload-variant")
        f.fake.sessionHistory(f.sessionID).push({
          id: "msg_switch",
          type: "model-switched",
          previous: source === "reload-chain" || source === "error-chain" ? intermediate : previous,
          model,
          time: { created: created + 1 },
        })
      if (compacted)
        f.fake.sessionHistory(f.sessionID).push({
          id: "msg_compaction",
          type: "compaction",
          status: "completed",
          reason: "auto",
          summary: "summary",
          time: { created: created + 2 },
        })
      f.session.mockImplementation(async (input) => {
        const child = await get(input)
        return { ...child, ...(input.sessionID === f.sessionID ? { model } : {}) }
      })
      await storage.set(
        `background-task/${encodeURIComponent(f.context.location.directory)}/${f.task.id}`,
        encodeBackgroundTask({
          ...f.retained,
          model:
            source === "reload-default-switch"
              ? f.retained.model
              : compacted
                ? { providerID: "openai", modelID: "gpt-6.2-sol", reasoning: "medium" }
                : { providerID: "test", modelID: "model", reasoning: "max" },
        }),
      )
      const lifecycle = new V2BackgroundLifecycle(f.context, storage)
      await lifecycle.load()
      manager = new BackgroundManager({
        pluginContext: f.input,
        config: { taskCleanupDelayMs: 0 },
        nativeJobs: f.createJobs(),
        nativeLifecycle: lifecycle,
        preserveSessionsOnShutdown: true,
      })
      const reloaded = manager
      cleanups.push(() => reloaded.shutdown())
      const removed = Promise.withResolvers<void>()
      cleanups.push(
        reloaded.onVisibleChange(() => {
          if (!reloaded.findBySession(f.sessionID)) removed.resolve()
        }),
      )
      lifecycle.connect(reloaded)
      await reloaded.restoreNativeJobs()
      await removed.promise
      if (source === "error-chain" || compacted) clearBackgroundTaskRegistryForTesting()
    }
    // when the real task tool continues that retained session
    const started = f.nextStart()
    await f.execute(manager)
    await started
    const settled = manager.waitForNativeTask(f.task.id, new AbortController().signal)
    f.finish([...f.rows.values()].at(-1)?.admissionID ?? "")
    const continued = await settled
    // then the same task owns one new native admission to the same child
    expect(continued).toMatchObject({
      id: f.task.id,
      sessionId: f.task.sessionId,
      model:
        source === "reload-default-switch" ? { providerID: "switched", modelID: "model2", variant: undefined } : source === "reload-chain" || source === "error-chain"
          ? { providerID: "switched", modelID: "model2", variant: "high" }
          : source === "reload-compacted"
            ? { providerID: "meridian-agy", modelID: "gemini-4-neon-medium", variant: "high" }
            : f.retained.model,
      decisionId: f.retained.decisionId,
      category: "retained",
      skills: ["skill"],
      nativeRun: { childSessionID: f.task.sessionId, generation: "2" },
      nativeSkillActivationIDs: ["activation-1"],
    })
    expect(continued?.attempts?.map((attempt) => attempt.cause)).toEqual(["initial", "continuation"])
    expect(continued?.attempts?.[0]).toEqual(f.retained.attempts?.[0])
    expect(f.starts).toEqual([f.sessionID, f.sessionID])
    expect([...f.rows.values()].map((row) => row.childSessionID)).toEqual([f.sessionID, f.sessionID])
    expect(f.rows.get(f.retained.nativeAdmissionID ?? "")?.run).toEqual(f.retained.nativeRun)
    expect(continued.status).toBe("completed")
  })

  it.each([
    "missing",
    "missing-child",
    "foreign",
    "cancelled",
    "cancelled-admission",
    "revoked",
    "generation",
    "model",
    "variant",
    "busy",
    "storage",
    "newer",
    "switch-missing",
    "switch-previous",
    "switch-broken",
    "switch-unrelated",
    "switch-stale",
    "switch-archive",
    "pending",
    "running",
    "interrupt",
    "authorizing",
    "prepared",
    "accepted",
    "active-receipt",
    "completed-receipt",
    "error-receipt",
    "wrong-parent",
    "wrong-project",
  ] as const)("rejects %s retained state before another native admission", async (failure) => {
    // given retained metadata or current native state that cannot authorize recovery
    const f = await completedFixture(
      failure === "error-receipt" || failure === "switch-archive" ? "completed" : "error",
    )
    if (failure !== "switch-archive") clearBackgroundTaskRegistryForTesting()
    const receipt = f.rows.get(f.retained.nativeAdmissionID ?? "")
    if (!receipt || !f.context.storage) throw new Error("native fixture missing")
    const key = `background-task/${encodeURIComponent(f.context.location.directory)}/${f.task.id}`
    const child = await f.context.session.get({ sessionID: receipt.childSessionID })
    switch (failure) {
      case "pending":
      case "running":
      case "interrupt":
        await f.context.storage.set(key, encodeBackgroundTask({ ...f.retained, status: failure }))
        break
      case "authorizing":
      case "prepared":
      case "accepted":
      case "active-receipt":
      case "completed-receipt":
      case "error-receipt":
        f.rows.set(receipt.admissionID, {
          ...receipt,
          status:
            failure === "active-receipt"
              ? "running"
              : failure === "completed-receipt"
                ? "completed"
                : failure === "error-receipt"
                  ? "error"
                  : failure,
        })
        break
      case "wrong-parent":
        await f.context.storage.set(key, encodeBackgroundTask({ ...f.retained, parentSessionId: "other-parent" }))
        break
      case "wrong-project":
        clearBackgroundTaskRegistryForTesting()
        await f.context.storage.remove(key)
        await f.context.storage.set(
          `background-task/${encodeURIComponent("/other-project")}/${f.task.id}`,
          encodeBackgroundTask(f.retained),
        )
        break
      case "missing":
        clearBackgroundTaskRegistryForTesting()
        await f.context.storage.remove(key)
        break
      case "foreign":
        f.session.mockImplementation(async (input) => ({ ...child, id: input.sessionID, parentID: "other-parent" }))
        break
      case "missing-child":
        f.session.mockImplementation(async () => {
          throw new Error("child missing")
        })
        break
      case "cancelled":
        await f.context.storage.set(key, encodeBackgroundTask({ ...f.retained, status: "cancelled" }))
        break
      case "revoked":
        f.rows.set(receipt.admissionID, { ...receipt, revoked: true })
        break
      case "cancelled-admission":
        f.rows.set(receipt.admissionID, { ...receipt, status: "cancelled" })
        break
      case "generation":
        f.rows.set(receipt.admissionID, {
          ...receipt,
          run: { childSessionID: receipt.childSessionID, generation: "newer" },
        })
        break
      case "model":
        f.session.mockImplementation(async (input) => ({
          ...child,
          id: input.sessionID,
          model: { providerID: "test", id: "different" },
        }))
        break
      case "variant":
        clearBackgroundTaskRegistryForTesting()
        await f.context.storage.set(
          key,
          encodeBackgroundTask({ ...f.retained, model: { providerID: "test", modelID: "model", reasoning: "max" } }),
        )
        f.session.mockImplementation(async (input) => ({
          ...child,
          id: input.sessionID,
          model: { providerID: "test", id: "model", variant: "high" },
        }))
        break
      case "busy":
        f.session.mockImplementation(async (input) => ({
          ...child,
          id: input.sessionID,
          time: { created: 1, updated: 3, busy: 3, idle: 2 },
        }))
        break
      case "storage":
        await f.context.storage.set(key, encodeBackgroundTask({ ...f.retained, id: "different-task" }))
        break
      case "newer":
        await f.domain.prepare({
          admissionID: "newer",
          parentSessionID: "parent",
          agent: "worker",
          model: { providerID: "test", id: "model" },
          maxDepth: 1,
          description: "newer",
          invocation: { kind: "tool", agent: "parent-agent", messageID: "newer", toolCallID: "newer" },
          target: { kind: "existing", sessionID: receipt.childSessionID },
        })
        await f.domain.start({
          admissionID: "newer",
          prompt: { text: "newer" },
          delivery: "steer",
          mode: "background",
          completion: "parent",
        })
        break
      case "switch-missing":
      case "switch-previous":
      case "switch-broken":
      case "switch-unrelated":
      case "switch-stale":
      case "switch-archive": {
        const model = { providerID: "switched", id: "model2", variant: "high" }
        const previous = { providerID: "test", id: "model" }
        const unrelated = { providerID: "other", id: "unrelated" }
        const created = f.retained.startedAt?.getTime() ?? 0
        f.session.mockImplementation(async (input) => ({ ...child, id: input.sessionID, model }))
        if (failure === "switch-archive")
          archiveBackgroundTask({ ...f.retained, model: { providerID: "other", modelID: "unrelated" } })
        if (failure === "switch-broken")
          f.fake.sessionHistory(f.sessionID).push({
            id: "msg_first_switch",
            type: "model-switched",
            previous,
            model: { providerID: "test", id: "intermediate" },
            time: { created },
          })
        if (failure !== "switch-missing")
          f.fake.sessionHistory(f.sessionID).push({
            id: "msg_switch",
            type: "model-switched",
            previous:
              failure === "switch-previous"
                ? undefined
                : failure === "switch-broken" || failure === "switch-unrelated"
                  ? unrelated
                  : previous,
            model,
            time: { created: failure === "switch-stale" ? created - 1 : created + 1 },
          })
        break
      }
      default:
        throw new Error(`Unexpected failure: ${failure satisfies never}`)
    }
    const admissions = f.rows.size
    const starts = [...f.starts]
    // when the parent requests continuation through the task entrypoint
    await expect(f.execute(f.manager)).rejects.toThrow(
      failure === "missing" || failure === "wrong-project"
        ? "Task not found"
        : failure === "missing-child"
          ? "child missing"
          : /recovery denied/,
    )
    // then it cannot adopt a task or create another admission
    expect(f.manager.findBySession(receipt.childSessionID)).toBeUndefined()
    expect(f.rows.size).toBe(admissions)
    expect(f.starts).toEqual(starts)
  })

  it.each(["archive", "restart", "restored", "restored-legacy"] as const)("denies cancelled continuation from %s", async (source) => {
    // given a second admission after a successful attempt on the same child
    const f = await completedFixture()
    let manager = f.manager
    const started = f.nextStart()
    await f.execute(manager)
    await started
    const removed = Promise.withResolvers<void>()
    cleanups.push(manager.onVisibleChange(() => {
      if (!manager.findBySession(f.sessionID)) removed.resolve()
    }))
    const result = await createBackgroundCancel(manager, f.input.client).execute(
      source === "archive" ? { all: true } : { taskId: f.task.id },
      {
        sessionID: "parent",
        agent: "parent-agent",
        messageID: "cancel-message",
        directory: f.input.directory,
        worktree: f.input.directory,
        abort: new AbortController().signal,
        metadata: async () => {},
        ask: async () => {},
      },
    )
    expect(result).toContain(f.task.id)
    await removed.promise
    const restored = source === "restored" || source === "restored-legacy"
    if (source !== "archive") {
      await manager.shutdown()
      clearBackgroundTaskRegistryForTesting()
      releaseAllPromptAsyncReservationsForTesting()
      manager = new BackgroundManager({
        pluginContext: f.input,
        nativeJobs: f.createJobs(),
        preserveSessionsOnShutdown: true,
      })
      cleanups.push(() => manager.shutdown())
      if (restored) {
        const storage = f.context.storage
        if (!storage) throw new Error("native fixture storage missing")
        if (source === "restored-legacy") {
          const key = `background-task/${encodeURIComponent(f.context.location.directory)}/${f.task.id}`
          const record = backgroundTaskRecord.parse(await storage.get(key))
          await storage.set(key, encodeBackgroundTask({ ...record, ownerCancelledAttemptID: undefined }))
        }
        const lifecycle = new V2BackgroundLifecycle(f.context, storage)
        await lifecycle.load()
        lifecycle.connect(manager)
        cleanups.push(() => lifecycle.dispose())
        expect(manager.findBySession(f.sessionID)?.status).toBe("cancelled")
      }
      await manager.restoreNativeJobs()
    }

    // when the original parent or an unrelated parent tries to continue the child
    await expect(f.execute(manager, "foreign", {}, "foreign-parent")).rejects.toThrow(
      restored
        ? /^Task belongs to a different parent session$/
        : /^Retained-session recovery denied: (no owned|task ownership or storage identity mismatch)/,
    )
    await expect(f.execute(manager, "owned")).rejects.toThrow(
      source === "restored-legacy"
        ? /^Retained-session recovery denied: no owned/
        : /owner cancelled .*cannot be resumed.*do not substitute another agent/i,
    )

    // A mismatched host receipt cannot prove the reason or make the attempt resumable.
    const latest = [...f.rows.values()].at(-1)
    if (!latest?.run) throw new Error("native run missing")
    f.rows.set(latest.admissionID, { ...latest, run: { ...latest.run, generation: "different" } })
    await expect(f.execute(manager, "mismatched")).rejects.toThrow(/^Retained-session recovery denied: no owned/)

    // then neither call starts work or admits a new generation
    expect(f.rows.size).toBe(2)
    expect(f.starts).toEqual([f.sessionID, f.sessionID])
  })

  it("rejects another continuation after recovery adoption queues behind an occupied permit", async () => {
    // given a retained child and another task occupying the only native permit
    const f = await completedFixture()
    const blockerStarted = f.nextStart()
    const blocker = await f.manager.launch(f.launch("blocker"))
    await blockerStarted
    await f.execute(f.manager)
    const queued = f.manager.findBySession(f.sessionID)
    if (!queued) throw new Error("recovered task missing")
    const admissionID = queued.nativeAdmissionID
    const attemptID = queued.currentAttemptID
    expect(queued.status).toBe("pending")
    expect(f.rows.get(admissionID ?? "")?.status).toBe("prepared")
    // when a separate tool invocation targets the already queued child
    await expect(f.execute(f.manager, "competitor")).rejects.toThrow(/continuation queued/)
    // then one admission retains the original task and its queued attempt
    expect(f.rows.size).toBe(3)
    expect(queued).toMatchObject({
      id: f.task.id,
      sessionId: f.sessionID,
      nativeAdmissionID: admissionID,
      currentAttemptID: attemptID,
    })
    expect(queued.attempts).toHaveLength(2)
    const resumed = f.nextStart()
    f.finish(blocker.nativeAdmissionID ?? "")
    await resumed
    const settled = f.manager.waitForNativeTask(f.task.id, new AbortController().signal)
    f.finish(admissionID ?? "")
    expect(await settled).toMatchObject({
      id: f.task.id,
      sessionId: f.sessionID,
      status: "completed",
      currentAttemptID: attemptID,
    })
    expect(f.starts).toEqual([f.sessionID, blocker.sessionId ?? "", f.sessionID])
  })

  it("cancels prepared recovery when the lifecycle save fails and permits retry on the same child", async () => {
    // given a save failure only after native preparation has persisted its admission
    const f = await completedFixture()
    const storage = f.context.storage
    if (!storage) throw new Error("fake storage missing")
    const set = storage.set
    let pendingSaves = 0
    let failedAdmissionID = ""
    const failure = new Error("injected continuation lifecycle save failure")
    const saving = spyOn(storage, "set").mockImplementation(async (key, value) => {
      const parsed = backgroundTaskRecord.safeParse(value)
      if (parsed.success && parsed.data.id === f.task.id && parsed.data.status === "pending") {
        pendingSaves += 1
        if (pendingSaves === 2) {
          failedAdmissionID = parsed.data.nativeAdmissionID ?? ""
          expect(f.rows.get(failedAdmissionID)?.status).toBe("prepared")
          throw failure
        }
      }
      await set(key, value)
    })
    cleanups.push(() => saving.mockRestore())
    // when the real task tool cannot persist its prepared continuation
    await expect(f.execute(f.manager)).rejects.toThrow(failure.message)
    // then the orphan admission is cancelled and both task views retain the terminal attempt
    expect(pendingSaves).toBe(2)
    expect(f.rows.get(failedAdmissionID)?.status).toBe("cancelled")
    expect(f.manager.findBySession(f.sessionID)).toMatchObject({
      status: "completed",
      nativeAdmissionID: f.retained.nativeAdmissionID,
      currentAttemptID: f.retained.currentAttemptID,
      attempts: f.retained.attempts,
    })
    expect(
      backgroundTaskRecord.parse(
        await storage.get(`background-task/${encodeURIComponent(f.context.location.directory)}/${f.task.id}`),
      ),
    ).toMatchObject({
      status: "completed",
      nativeAdmissionID: f.retained.nativeAdmissionID,
      attempts: f.retained.attempts,
    })
    expect(f.manager.hasActiveChildTasks("parent")).toBe(false)
    expect(f.starts).toEqual([f.sessionID])
    const resumed = f.nextStart()
    await f.execute(f.manager, "retry")
    await resumed
    const settled = f.manager.waitForNativeTask(f.task.id, new AbortController().signal)
    f.finish(f.manager.findBySession(f.sessionID)?.nativeAdmissionID ?? "")
    expect(await settled).toMatchObject({ id: f.task.id, sessionId: f.sessionID, status: "completed" })
    expect(f.starts).toEqual([f.sessionID, f.sessionID])
    expect(f.rows.size).toBe(3)
  })

  it.each(["completed", "error"] as const)(
    "keeps the %s recovery claim until adoption and admission finish",
    async (status) => {
      // given a recovery paused at durable lookup
      const f = await completedFixture(status)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const get = f.context.storage?.get
      if (!get || !f.context.storage) throw new Error("fake storage missing")
      const reading = spyOn(f.context.storage, "get").mockImplementation(async (key) => {
        entered.resolve()
        await release.promise
        return get(key)
      })
      cleanups.push(() => reading.mockRestore())
      const first = f.execute(f.manager)
      await entered.promise
      // when another invocation targets the claimed child
      await expect(f.execute(f.manager, "competitor")).rejects.toThrow("active, claimed")
      release.resolve()
      const started = f.nextStart()
      await first
      await started
      const settled = f.manager.waitForNativeTask(f.task.id, new AbortController().signal)
      f.finish([...f.rows.values()].at(-1)?.admissionID ?? "")
      await settled
      // then only the winning continuation admits work
      expect(f.starts).toEqual([f.sessionID, f.sessionID])
      expect(f.rows.size).toBe(2)
    },
  )
})

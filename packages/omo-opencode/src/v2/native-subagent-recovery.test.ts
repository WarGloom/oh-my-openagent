import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { BackgroundManager } from "../features/background-agent/manager"
import { V2NativeSubagentJobs } from "./native-subagent-jobs"
import { backgroundTaskRecord } from "./background-task-record"
import { cleanupNativeFixtures, cleanups, completedFixture, fixture } from "./native-subagent-jobs-test-fixture"
import { createNativeRecoveryNotifier } from "./native-recovery-notice"
import { clearBackgroundTaskRegistryForTesting } from "../features/background-agent/task-registry"
import { nativeRecoveryState } from "./native-recovery-state"

afterEach(cleanupNativeFixtures)

describe("native recovery failure boundaries", () => {
  it("includes a completed child model handoff in the parent task result", async () => {
    // given
    const f = await fixture({ cleanupDelay: 0 })
    const started = f.nextStart()
    const task = await f.manager.launch(f.launch("content-filter work"))
    await started
    if (!task.sessionId) throw new Error("Child session missing")
    nativeRecoveryState.contentFilterHandoffs.set(task.sessionId, { from: "openai/gpt-sol", to: "openai/gpt-daybreak" })
    cleanups.push(() => nativeRecoveryState.contentFilterHandoffs.delete(task.sessionId ?? ""))
    // when
    const settled = f.manager.waitForNativeTask(task.id, new AbortController().signal)
    f.finish(task.nativeAdmissionID ?? "", "completed", { providerID: "openai", id: "gpt-daybreak" })
    const result = await settled
    // then
    expect(result.result).toContain("Model handoff: openai/gpt-sol -> openai/gpt-daybreak (provider.content-filter)")
    expect(result.result).toContain("child result")
    expect(result.producingModel).toBe("openai/gpt-daybreak")
  })

  it.each(["missing", "failed"] as const)("continues the owned native task when agent lookup is %s", async (lookup) => {
    const f = await completedFixture("completed", "test/model")
    if (lookup === "failed") {
      const originalMessages = f.input.client.session.messages.bind(f.input.client.session)
      const messages = spyOn(f.input.client.session, "messages").mockImplementation((options) =>
        options.path.id === f.sessionID
          ? Promise.reject(new Error("Synthetic agent lookup failure"))
          : originalMessages(options),
      )
      cleanups.push(() => messages.mockRestore())
    }
    const started = f.nextStart()
    const continued = await f.execute(f.manager)
    expect(continued).toContain("Background Task ID:")
    await started
    const settled = f.manager.waitForNativeTask(f.task.id, new AbortController().signal)
    f.finish([...f.rows.values()].at(-1)?.admissionID ?? "")
    expect(await settled).toMatchObject({
      status: "completed",
      agent: "worker",
      nativeMetadata: { requiredModel: "test/model" },
    })
  })

  it("refuses continuation when both trusted task records are unavailable", async () => {
    const f = await completedFixture("completed", "test/model")
    clearBackgroundTaskRegistryForTesting()
    await f.context.storage?.remove(`background-task/${encodeURIComponent(f.context.location.directory)}/${f.task.id}`)
    await expect(f.execute(f.manager)).rejects.toThrow(`Task not found for session: ${f.sessionID}`)
    expect(f.starts).toEqual([f.sessionID])
    expect(f.rows.size).toBe(1)
  })

  it.each(["archive", "durable", "restart", "explicit"] as const)(
    "retains the exact model through %s continuation",
    async (source) => {
      const f = await completedFixture("completed", "test/model")
      let manager = f.manager
      expect(f.retained.nativeMetadata).toEqual({ requiredModel: "test/model" })
      if (source === "archive")
        await f.context.storage?.remove(
          `background-task/${encodeURIComponent(f.context.location.directory)}/${f.task.id}`,
        )
      else clearBackgroundTaskRegistryForTesting()
      if (source === "restart") {
        await manager.shutdown()
        manager = new BackgroundManager({
          pluginContext: f.input,
          nativeJobs: f.createJobs(),
          preserveSessionsOnShutdown: true,
        })
        const restored = manager
        cleanups.push(() => restored.shutdown())
        await restored.restoreNativeJobs()
      }
      const started = f.nextStart()
      await f.execute(manager, "continue", source === "explicit" ? { required_model: "test/model" } : {})
      await started
      const settled = manager.waitForNativeTask(f.task.id, new AbortController().signal)
      f.finish([...f.rows.values()].at(-1)?.admissionID ?? "")
      expect(await settled).toMatchObject({
        id: f.task.id,
        sessionId: f.sessionID,
        model: { providerID: "test", modelID: "model" },
        nativeMetadata: { requiredModel: "test/model" },
        nativeRun: { generation: "2" },
      })
    },
  )

  it.each([
    { selection: { required_model: "other/different" }, reason: "model_mismatch" },
    { selection: { subagent_type: "other-specialist" }, reason: "agent_conflict" },
    { selection: { category: "other-category" }, reason: "agent_conflict" },
  ])("rejects a conflicting retained executor ($reason)", async ({ selection, reason }) => {
    const f = await completedFixture("completed", "test/model")
    await expect(f.execute(f.manager, "conflicting", selection)).rejects.toMatchObject({
      code: "executor_requirement",
      reason,
    })
    expect(f.starts).toEqual([f.sessionID])
    expect(f.rows.size).toBe(1)
  })

  it("rejects a recorded model switch that violates a retained exact model", async () => {
    const f = await completedFixture("completed", "test/model")
    const get = f.session.getMockImplementation()
    if (!get) throw new Error("Missing native fixture session")
    const model = { providerID: "other", id: "different" }
    f.session.mockImplementation(async (input) => ({
      ...(await get(input)),
      ...(input.sessionID === f.sessionID ? { model } : {}),
    }))
    f.fake.sessionHistory(f.sessionID).push({
      id: "msg_switch",
      type: "model-switched",
      previous: { providerID: "test", id: "model" },
      model,
      time: { created: (f.retained.startedAt?.getTime() ?? 0) + 1 },
    })
    await expect(f.execute(f.manager)).rejects.toMatchObject({ code: "executor_requirement", reason: "model_mismatch" })
    expect(f.starts).toEqual([f.sessionID])
    expect(f.rows.size).toBe(1)
  })

  it.each(["stopped", "shutdown"] as const)(
    "#given %s during recovery #when restore returns #then it does not process queued jobs",
    async (reason) => {
      // given
      const f = await fixture()
      const jobs = f.createJobs()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let blockSave = false
      const manager = new BackgroundManager({
        pluginContext: f.input,
        nativeJobs: jobs,
        preserveSessionsOnShutdown: true,
        nativeLifecycle: {
          save: async () => {
            if (blockSave) {
              entered.resolve()
              await release.promise
            }
          },
          notify: async () => {},
        },
      })
      cleanups.push(() => manager.shutdown())
      await manager.launch(f.launch("queued-before-restore"))
      let processed = 0
      Reflect.set(manager, "processKey", async () => {
        processed++
      })
      let shutdown: Promise<void> | undefined
      if (reason === "stopped") jobs.stop()
      else {
        blockSave = true
        shutdown = manager.shutdown()
        await entered.promise
      }
      // when
      try {
        await manager.restoreNativeJobs()
        // then
        expect(processed).toBe(0)
      } finally {
        release.resolve()
        await shutdown
      }
    },
  )

  it("observes existing runs and restores their permits when catalog reconciliation fails", async () => {
    const f = await fixture()
    const began = f.nextStart()
    const previous = await f.manager.launch(f.launch("persisted"))
    await began
    const persisted = backgroundTaskRecord.parse(f.stored.get(previous.id))
    await f.manager.shutdown()
    const jobs = new V2NativeSubagentJobs(
      f.context,
      {
        ...f.domain,
        reconcile: async () => {
          throw new Error("catalog unavailable")
        },
      },
      {
        activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
        restoreSkills: async () => ({ text: "" }),
        save: async () => {},
        notifyRecovery: async () => {},
      },
    )
    const manager = new BackgroundManager({
      pluginContext: f.input,
      config: { defaultConcurrency: 1 },
      nativeJobs: jobs,
      nativeLifecycle: { save: async () => {}, notify: async () => {} },
      preserveSessionsOnShutdown: true,
    })
    cleanups.push(() => manager.shutdown())
    manager.adoptRetainedTask(persisted)
    await manager.restoreNativeJobs().catch(() => {})
    expect(f.ready).toEqual(["1"])
    const next = await manager.launch(f.launch("next"))
    expect(next.status).toBe("pending")
    const finished = manager.waitForNativeTask(previous.id, new AbortController().signal)
    const beganNext = f.nextStart()
    f.finish(previous.nativeAdmissionID ?? "")
    expect((await finished).status).toBe("completed")
    await beganNext
    expect(f.starts).toEqual([previous.sessionId, "ses_child-2"])
  })

  it("resumes running children first and does not hold restore behind the settled sweep", async () => {
    // given a settled task stored before a running one, the order a long history produces
    const f = await fixture()
    const settledStarted = f.nextStart()
    const settled = await f.manager.launch(f.launch("settled"))
    await settledStarted
    const completed = f.manager.waitForNativeTask(settled.id, new AbortController().signal)
    f.finish(settled.nativeAdmissionID ?? "")
    await completed
    const runningStarted = f.nextStart()
    const running = await f.manager.launch(f.launch("running"))
    await runningStarted
    await f.manager.shutdown()
    const persisted = [settled.id, running.id].map((id) => backgroundTaskRecord.parse(f.stored.get(id)))
    const [settledGeneration, runningGeneration] = persisted.map((task) => task.nativeRun?.generation)
    const sweepEntered = Promise.withResolvers<void>()
    const sweepRelease = Promise.withResolvers<void>()
    const swept = Promise.withResolvers<void>()
    const order: string[] = []
    const jobs = new V2NativeSubagentJobs(
      f.context,
      {
        ...f.domain,
        ready: async (input) => {
          order.push(input.run.generation)
          if (input.run.generation !== settledGeneration) return f.domain.ready(input)
          sweepEntered.resolve()
          await sweepRelease.promise
          const receipt = await f.domain.ready(input)
          swept.resolve()
          return receipt
        },
      },
      {
        activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
        restoreSkills: async () => ({ text: "" }),
        save: async () => {},
        notifyRecovery: async () => {},
      },
    )
    const manager = new BackgroundManager({
      pluginContext: f.input,
      config: { defaultConcurrency: 1 },
      nativeJobs: jobs,
      nativeLifecycle: { save: async () => {}, notify: async () => {} },
      preserveSessionsOnShutdown: true,
    })
    cleanups.push(() => manager.shutdown())
    for (const task of persisted) manager.adoptRetainedTask(task)
    // when restore returns while the settled admission is still being swept
    await manager.restoreNativeJobs()
    await sweepEntered.promise
    // then the running child resumed first, and the sweep still finishes
    expect(order).toEqual([runningGeneration ?? "", settledGeneration ?? ""])
    sweepRelease.resolve()
    await swept.promise
    expect(f.ready).toEqual([runningGeneration, settledGeneration])
  })

  it("leaves a continuation's new generation alone when the settled sweep fails on its task", async () => {
    // given a settled task whose sweep is paused inside skill replay
    const f = await fixture()
    const started = f.nextStart()
    const settled = await f.manager.launch(f.launch("settled"))
    await started
    const completed = f.manager.waitForNativeTask(settled.id, new AbortController().signal)
    f.finish(settled.nativeAdmissionID ?? "")
    await completed
    await f.manager.shutdown()
    const persisted = backgroundTaskRecord.parse(f.stored.get(settled.id))
    const replaying = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const outcome = Promise.withResolvers<string>()
    const cancels: unknown[] = []
    const jobs = new V2NativeSubagentJobs(
      f.context,
      {
        ...f.domain,
        cancel: async (target) => {
          cancels.push(target)
          outcome.resolve("cancelled")
          return f.domain.cancel(target)
        },
        ready: async (input) => {
          outcome.resolve("replayed")
          return f.domain.ready(input)
        },
      },
      {
        activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
        restoreSkills: async () => {
          replaying.resolve()
          await release.promise
          throw new Error("activation unavailable")
        },
        save: async () => {},
        notifyRecovery: async () => {},
      },
    )
    const manager = new BackgroundManager({
      pluginContext: f.input,
      nativeJobs: jobs,
      nativeLifecycle: { save: async () => {}, notify: async () => {} },
      preserveSessionsOnShutdown: true,
    })
    cleanups.push(() => manager.shutdown())
    manager.adoptRetainedTask(persisted)
    await manager.restoreNativeJobs()
    await replaying.promise
    const task = manager.getTask(settled.id)
    if (!task) throw new Error("restored task missing")
    // when a continuation assigns its new admission to the task, as BackgroundManager.queueNativeResume does
    task.nativeAdmissionID = "omo:continuation"
    task.nativeRun = undefined
    task.status = "pending"
    release.resolve()
    // then the sweep only replays the old run
    expect(await outcome.promise).toBe("replayed")
    expect(cancels).toEqual([])
    expect(task).toMatchObject({ status: "pending", nativeAdmissionID: "omo:continuation" })
  })

  it("opens admission after whole reconciliation fails", async () => {
    // given a native host whose reconciliation fails before any task is visited
    const f = await fixture()
    const jobs = new V2NativeSubagentJobs(
      f.context,
      {
        ...f.domain,
        reconcile: async () => {
          throw new Error("reconcile unavailable")
        },
      },
      {
        activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
        restoreSkills: async () => ({ text: "" }),
        save: async () => {},
        notifyRecovery: async () => {},
      },
    )
    const manager = new BackgroundManager({
      pluginContext: f.input,
      nativeJobs: jobs,
      preserveSessionsOnShutdown: true,
    })
    cleanups.push(() => manager.shutdown())
    // when startup fails
    await manager.restoreNativeJobs().catch(() => {})
    const started = f.nextStart()
    const task = await manager.launch(f.launch("after-failure"))
    await started
    // then a new synchronous wait reaches a terminal result instead of waiting on startup forever
    const result = manager.waitForNativeTask(task.id, new AbortController().signal)
    f.finish(task.nativeAdmissionID ?? "")
    expect((await result).status).toBe("completed")
  })

  it("does not acknowledge a recovered run after stop interrupts skill replay", async () => {
    // given restoration suspended at the skill boundary
    const f = await fixture()
    const started = f.nextStart()
    const task = await f.manager.launch(f.launch("replay"))
    await started
    const replay = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const jobs = new V2NativeSubagentJobs(f.context, f.domain, {
      activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
      save: async () => {},
      notifyRecovery: async () => {},
      restoreSkills: async () => {
        replay.resolve()
        await release.promise
        return { text: "" }
      },
    })
    const restoring = jobs.restore([task], async () => {})
    await replay.promise
    // when unload stops recovery before replay returns
    jobs.stop()
    release.resolve()
    await restoring
    // then no execution is acknowledged after stop
    expect(f.ready).toEqual([])
  })

  it("continues peers when an unrecoverable prepared task cannot be persisted", async () => {
    // given a missing admission without a run and a healthy running peer
    const f = await fixture()
    const started = f.nextStart()
    const peer = await f.manager.launch(f.launch("peer"))
    await started
    const poison = {
      ...backgroundTaskRecord.parse(f.stored.get(peer.id)),
      id: "bg_missing",
      nativeAdmissionID: "missing",
      nativeRun: undefined,
    }
    const jobs = new V2NativeSubagentJobs(f.context, f.domain, {
      activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
      restoreSkills: async () => ({ text: "" }),
      save: async (task) => {
        if (task.id === poison.id) throw new Error("disk unavailable")
      },
      notifyRecovery: async () => {},
    })
    // when the terminal failure receipt cannot be saved
    await jobs.restore([poison, peer], async () => {})
    // then the poison stays terminal in memory and its peer is still resumed
    expect(poison.status).toBe("error")
    expect(f.ready).toEqual(["1"])
  })

  it("delivers one parent failure notice through the prompt gate after admission cancellation", async () => {
    const f = await fixture()
    const started = f.nextStart()
    const task = await f.manager.launch(f.launch("notice"))
    await started
    const jobs = new V2NativeSubagentJobs(
      f.context,
      {
        ...f.domain,
        ready: async () => {
          throw new Error("denied recovery")
        },
      },
      {
        activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
        restoreSkills: async () => ({ text: "" }),
        save: async () => {},
        notifyRecovery: createNativeRecoveryNotifier(f.context, f.input, () => true),
      },
    )
    await jobs.restore([task], async () => {})
    await jobs.restore([task], async () => {})
    expect(f.rows.get(task.nativeAdmissionID ?? "")?.status).toBe("cancelled")
    expect(f.fake.sessionCalls.filter((call) => call.kind === "synthetic")).toMatchObject([
      {
        kind: "synthetic",
        input: { sessionID: "parent", text: expect.stringContaining("denied recovery"), resume: true },
      },
    ])
  })
})

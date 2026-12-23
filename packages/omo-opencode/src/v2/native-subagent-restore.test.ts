import { afterEach, expect, it } from "bun:test"
import { V2NativeSubagentJobs } from "./native-subagent-jobs"
import { cleanupNativeFixtures, cleanups, completedFixture } from "./native-subagent-jobs-test-fixture"

afterEach(cleanupNativeFixtures)

it("replays an owed native report without loading its archived task", async () => {
  const f = await completedFixture()
  const receipt = f.rows.get(f.retained.nativeAdmissionID ?? "")
  if (!receipt?.run) throw new Error("Native fixture has no run")
  const run = receipt.run
  const replayed = Promise.withResolvers<typeof run>()
  const jobs = new V2NativeSubagentJobs(f.context, {
    ...f.domain,
    recoveryWork: async () => ({ active: [], reports: [run] }),
    ready: async ({ run }) => {
      replayed.resolve(run)
      return receipt
    },
  }, {
    activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
    restoreSkills: async () => ({ text: "" }),
    save: async () => {},
    notifyRecovery: async () => {},
  })
  cleanups.push(() => jobs.stop())

  await jobs.restore([], async () => {})
  expect(await replayed.promise).toEqual(run)
})

it("keeps 5,224 settled admission reads out of restore and still replays owed reports", async () => {
  // given the aged population of a large Location and a newer host that supports recovery scope
  const f = await completedFixture("completed", "test/model")
  const stored = f.rows.get(f.retained.nativeAdmissionID ?? "")
  if (!stored?.run) throw new Error("Settled native fixture has no run")
  const settled = Array.from({ length: 5224 }, (_, index) => ({
    ...f.retained,
    id: `settled-${index}`,
    nativeAdmissionID: `settled-${index}`,
    nativeRun: { childSessionID: stored.childSessionID, generation: `settled-${index}` },
  }))
  const catalog = new Map(settled.slice(0, -1).map((task) => [task.nativeAdmissionID, {
    ...stored, admissionID: task.nativeAdmissionID, run: task.nativeRun,
  }]))
  const notified = Promise.withResolvers<string>()
  const ready = new Set<string>()
  let reads = 0
  let replayCount = 0
  const jobs = new V2NativeSubagentJobs(f.context, {
    ...f.domain,
    reconcile: async (input) => {
      if (!(input && "scope" in input && input.scope === "recovery")) {
        reads += catalog.size
        return [...catalog.values()]
      }
      return []
    },
    get: async (target) => {
      reads++
      return "admissionID" in target ? catalog.get(target.admissionID) : undefined
    },
    ready: async ({ run }) => {
      replayCount++
      ready.add(run.generation)
      return { ...stored, run }
    },
  }, {
    activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
    restoreSkills: async () => ({ text: "" }),
    save: async () => {},
    notifyRecovery: async (task) => { notified.resolve(task.id) },
  })
  cleanups.push(() => jobs.stop())

  // when startup restores the Location
  await jobs.restore([], async () => {}, settled)

  // then receipt I/O and exactly one replay per available task happen outside startup
  expect(reads).toBe(0)
  expect(await notified.promise).toBe("settled-5223")
  expect(reads).toBe(5224)
  expect(replayCount).toBe(5223)
  expect(ready.size).toBe(5223)
})

it.each(["found", "missing"] as const)("does not change a successor when a deferred receipt is %s", async (result) => {
  // given a receipt lookup that starts only after restore, plus a later report as the sweep's completion signal
  const f = await completedFixture("completed", "test/model")
  const task = f.retained
  const oldID = task.nativeAdmissionID ?? ""
  const receipt = f.rows.get(oldID)
  if (!receipt?.run) throw new Error("Settled native fixture has no run")
  const lookup = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const swept = Promise.withResolvers<void>()
  const later = { ...task, id: "later", nativeAdmissionID: "later", nativeRun: { ...receipt.run, generation: "later" } }
  const replays: string[] = []
  const cancelled: unknown[] = []
  const jobs = new V2NativeSubagentJobs(f.context, {
    ...f.domain,
    reconcile: async () => [],
    get: async (target) => {
      if ("admissionID" in target && target.admissionID === oldID) {
        lookup.resolve()
        await release.promise
        return result === "found" ? receipt : undefined
      }
      return { ...receipt, admissionID: "later", run: later.nativeRun }
    },
    cancel: async (input) => {
      cancelled.push(input)
      return f.domain.cancel(input)
    },
    ready: async ({ run }) => {
      replays.push(run.generation)
      if (run.generation === "later") swept.resolve()
      return { ...receipt, run }
    },
  }, {
    activateSkills: async () => ({ text: "", activationIDs: [], selections: [] }),
    restoreSkills: async () => ({ text: "" }),
    save: async () => {},
    notifyRecovery: async () => {},
  })
  cleanups.push(() => { jobs.stop(); release.resolve() })
  await jobs.restore([], async () => {}, [task, later])
  await lookup.promise

  // when a continuation claims the task while the original admission is being read
  task.nativeAdmissionID = "successor"
  task.nativeRun = undefined
  task.status = "pending"
  release.resolve()

  // then only an available old report is replayed, and the successor is not cancelled or rewritten
  await swept.promise
  expect(replays).toEqual(result === "found" ? [receipt.run.generation, "later"] : ["later"])
  expect(cancelled).toEqual([])
  expect(task.nativeAdmissionID).toBe("successor")
  expect(task.nativeRun).toBeUndefined()
  expect(task.status).toBe("pending")
})

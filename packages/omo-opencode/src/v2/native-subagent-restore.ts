import { setImmediate } from "node:timers/promises"
import type { NativeRestoredTask } from "../features/background-agent/native-lifecycle"
import type { BackgroundTask } from "../features/background-agent/types"
import { log } from "../shared/logger"
import type { NativeSubagentDomain, NativeSubagentReceipt } from "./native-subagent-types"

type Recovery = {
  readonly domain: Pick<NativeSubagentDomain, "get" | "reconcile" | "recoveryWork" | "ready">
  readonly stopped: () => boolean
  readonly fail: (task: BackgroundTask, error: unknown) => Promise<NativeSubagentReceipt | undefined>
  readonly resume: (state: NativeRestoredTask) => Promise<void>
  readonly replay: (state: NativeRestoredTask) => Promise<void>
}

type DeferredAdmission = {
  readonly task: BackgroundTask
  readonly admissionID: string
}

const live = ({ receipt }: NativeRestoredTask) => receipt.status === "running" || receipt.status === "accepted"

export async function restoreNativeSubagents(
  input: {
    readonly tasks: readonly BackgroundTask[]
    readonly settled: readonly BackgroundTask[]
    readonly reconciled: (states: readonly NativeRestoredTask[]) => Promise<void>
  },
  recovery: Recovery,
): Promise<void> {
  if (recovery.stopped()) return
  const catalog = await recovery.domain.reconcile({ scope: "recovery" }).catch((error: unknown) => {
    log("[v2] Native subagent reconciliation failed", { severity: "error", error: String(error) })
    return undefined
  })
  const receipts = new Map(catalog?.map((receipt) => [receipt.admissionID, receipt]))
  const states: NativeRestoredTask[] = []
  const deferred: DeferredAdmission[] = []
  for (const task of [...input.tasks, ...input.settled]) {
    if (recovery.stopped()) return
    const admissionID = task.nativeAdmissionID
    if (!admissionID) continue
    const recorded = receipts.get(admissionID)
    // A successful recovery catalog includes all unfinished admissions. An older host may also return terminal receipts.
    if (catalog && !recorded && task.nativeRun && task.status !== "running" && task.status !== "pending") {
      if (!recovery.domain.recoveryWork) deferred.push({ task, admissionID })
      continue
    }
    const receipt = recorded ?? await readAdmission({ task, admissionID }, recovery, "restore")
    if (!receipt) continue
    states.push({ task, receipt })
    task.nativeRun = receipt.run
    if (receipt.run && (receipt.status === "running" || receipt.status === "accepted")) task.status = "running"
    if (!receipt.run) {
      task.status = receipt.status === "prepared" ? "pending" : "error"
      if (task.status === "error") task.error = receipt.error ?? "Native authorization did not finish before restart"
    }
  }
  if (recovery.stopped()) return
  await input.reconciled(states)
  for (const state of states.filter(live)) {
    if (recovery.stopped()) return
    await recovery.resume(state)
  }
  void sweepSettled(states.filter((state) => !live(state)), deferred, new Set(input.settled), recovery)
}

async function readAdmission(
  { task, admissionID }: DeferredAdmission,
  recovery: Recovery,
  phase: "restore" | "sweep",
) {
  try {
    const receipt = await recovery.domain.get({ admissionID })
    if (!receipt) throw new Error(`Native admission missing during restoration: ${admissionID}`)
    if (!recovery.stopped()) return receipt
  } catch (error) {
    if (recovery.stopped()) return
    if (task.nativeAdmissionID === admissionID) {
      const failure = await recovery.fail(task, error)
      return phase === "restore" ? failure : undefined
    }
    log("[v2] Native admission lookup failed after a continuation replaced it", { admissionID, error: String(error) })
  }
}

async function sweepSettled(
  states: readonly NativeRestoredTask[],
  deferred: readonly DeferredAdmission[],
  unowned: ReadonlySet<BackgroundTask>,
  recovery: Recovery,
): Promise<void> {
  try {
    if (recovery.domain.recoveryWork) {
      const { reports } = await recovery.domain.recoveryWork()
      for (const run of reports) {
        await setImmediate()
        if (recovery.stopped()) return
        await recovery.domain.ready({ run }).catch((error: unknown) => {
          log("[v2] Failed to replay a native report", { severity: "error", generation: run.generation, error: String(error) })
        })
      }
      return
    }
    for (const state of states) {
      if (recovery.stopped()) return
      if (unowned.has(state.task)) await recovery.replay(state)
      else await recovery.resume(state)
    }
    // Yield before each host read so a large Location cannot monopolize the host between reports.
    for (const admission of deferred) {
      await setImmediate()
      if (recovery.stopped()) return
      const receipt = await readAdmission(admission, recovery, "sweep")
      if (!receipt || recovery.stopped()) continue
      // Do not adopt a generation without a restored permit. A successful recovery catalog already includes live runs.
      const { task, admissionID } = admission
      const state = { task, receipt }
      if (live(state)) {
        log("[v2] Deferred native admission became active after reconciliation", { admissionID })
        continue
      }
      if (task.nativeAdmissionID === admissionID) task.nativeRun = receipt.run
      if (unowned.has(task)) await recovery.replay(state)
      else await recovery.resume(state)
    }
  } catch (error) {
    log("[v2] Settled native admission sweep failed", { severity: "error", error: String(error) })
  }
}

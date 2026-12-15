import {
  handedBackSyncSessions,
  subagentSessions,
  syncSubagentSessions,
} from "../../features/claude-code-session-state"
import { getTaskToastManager } from "../../features/task-toast-manager"
import type { ModelFallbackInfo } from "../../features/task-toast-manager/types"
import type { FallbackEntry } from "../../shared/model-requirements"
import { log } from "../../shared/logger"
import { scheduleSyncSessionDeletion } from "./sync-session-cleanup"
import { formatDetailedError } from "./error-formatting"
import type { ExecutorContext, ParentContext } from "./executor-types"
import { reserveSyncSubagentSpawn } from "./sync-spawn-reservation"
import { type SyncTaskDeps, syncTaskDeps } from "./sync-task-deps"
import { publishSyncTaskMetadata } from "./sync-task-metadata"
import { runSyncTaskLoop } from "./sync-task-runner"
import { cleanupSyncSessionSideEffects, registerSyncSessionSideEffects } from "./sync-session-lifecycle"
import { handOffTimedOutSyncSession } from "./sync-timeout-handoff"
import type { DelegatedModelConfig, DelegateTaskArgs, ToolContextWithMetadata } from "./types"
import { bindSyncLifecycleTask, createSyncLifecycleTask, finishSyncLifecycleTask } from "./sync-task-lifecycle"
import type { BackgroundTask } from "../../features/background-agent/types"

export async function executeSyncTask(
  args: DelegateTaskArgs,
  ctx: ToolContextWithMetadata,
  executorCtx: ExecutorContext,
  parentContext: ParentContext,
  agentToUse: string,
  categoryModel: DelegatedModelConfig | undefined,
  systemContent: string | undefined,
  modelInfo?: ModelFallbackInfo,
  fallbackChain?: FallbackEntry[],
  deps: SyncTaskDeps = syncTaskDeps,
): Promise<string> {
  const { client, directory, syncPollTimeoutMs, taskCleanupDelayMs } = executorCtx
  const toastManager = getTaskToastManager()
  let taskId: string | undefined
  let syncSessionID: string | undefined
  let handedOffSessionID: string | undefined
  let spawnReservation: Awaited<ReturnType<ExecutorContext["manager"]["reserveSubagentSpawn"]>> | undefined
  let concurrencyAcquired = false
  const concurrencyModel =
    categoryModel && typeof categoryModel.providerID === "string" && typeof categoryModel.modelID === "string"
      ? `${categoryModel.providerID}/${categoryModel.modelID}`
      : typeof agentToUse === "string"
        ? agentToUse
        : "default"
  const manager = executorCtx?.manager
  let lifecycleTask: BackgroundTask | undefined

  try {
    if (
      !subagentSessions.has(parentContext.sessionID) &&
      typeof manager?.acquireSyncSubagentConcurrency === "function"
    ) {
      await manager.acquireSyncSubagentConcurrency(concurrencyModel)
      concurrencyAcquired = true
    }
    const spawn = await reserveSyncSubagentSpawn(executorCtx, parentContext)
    spawnReservation = spawn.reservation
    const { spawnContext } = spawn

    const createSessionResult = await deps.createSyncSession(client, {
      parentSessionID: parentContext.sessionID,
      agentToUse,
      description: args.description,
      defaultDirectory: directory,
      category: args.category,
      categoryModel,
    })

    if (!createSessionResult.ok) {
      spawnReservation?.rollback()
      return createSessionResult.error
    }

    const sessionID = createSessionResult.sessionID
    spawnReservation?.commit()
    syncSessionID = sessionID
    lifecycleTask = createSyncLifecycleTask(args, parentContext, {
      agent: agentToUse,
      sessionID,
      spawnDepth: spawnContext.childDepth,
      startedAt: new Date(),
    })

    const registerSyncSession = async (
      newSessionID: string,
      currentModel: DelegatedModelConfig | undefined = categoryModel,
      notifySessionCreated = true,
    ): Promise<void> => {
      syncSessionID = newSessionID
      bindSyncLifecycleTask(lifecycleTask, newSessionID, currentModel)
      await registerSyncSessionSideEffects({
        args,
        executorCtx,
        sessionID: newSessionID,
        parentContext,
        agentToUse,
        categoryModel: currentModel,
        fallbackChain,
        systemContent,
        notifySessionCreated,
      })
    }

    const publishSyncMetadata = async (
      currentSessionID: string,
      currentModel: DelegatedModelConfig | undefined,
      spawnDepth: number,
    ): Promise<void> => {
      await publishSyncTaskMetadata({
        args,
        ctx,
        currentSessionID,
        currentModel,
        parentContext,
        agentToUse,
        spawnDepth,
      })
    }

    await registerSyncSession(sessionID)

    taskId = `sync_${sessionID.slice(0, 8)}`
    const startTime = new Date()
    if (lifecycleTask) {
      lifecycleTask.startedAt = startTime
      const attemptID = lifecycleTask.currentAttemptID
      const attempt = lifecycleTask.attempts?.find((item) => item.attemptId === attemptID)
      if (attempt) attempt.startedAt = startTime
    }

    if (toastManager) {
      toastManager.addTask({
        id: taskId,
        sessionID,
        description: args.description,
        agent: agentToUse,
        isBackground: false,
        category: args.category,
        skills: args.load_skills,
        modelInfo,
      })
    }
    await publishSyncMetadata(sessionID, categoryModel, spawnContext.childDepth)

    try {
      return await runSyncTaskLoop({
        lifecycleTask,
        args,
        ctx,
        executorCtx: {
          ...executorCtx,
          directory: createSessionResult.parentDirectory,
        },
        parentContext,
        agentToUse,
        categoryModel,
        fallbackChain,
        deps,
        sessionID,
        spawnDepth: spawnContext.childDepth,
        taskId,
        startTime,
        syncPollTimeoutMs,
        systemContent,
        toastManager: toastManager ?? undefined,
        registerSyncSession,
        publishSyncMetadata,
        handOffTimedOutSession: async (timedOutSessionID, pollMessage) => {
          const handOffMessage = await handOffTimedOutSyncSession({
            manager,
            sessionID: timedOutSessionID,
            parentSessionID: parentContext.sessionID,
            description: args.description,
            agent: agentToUse,
            parentAgent: parentContext.agent,
            category: args.category,
            lifecycleTask,
            pollMessage,
          })
          if (handOffMessage) handedOffSessionID = timedOutSessionID
          return handOffMessage
        },
      })
    } finally {
      if (toastManager && taskId !== undefined) {
        toastManager.removeTask(taskId)
      }
    }
  } catch (error) {
    spawnReservation?.rollback()
    const errorToFormat = error instanceof Error ? error : String(error)
    return formatDetailedError(errorToFormat, {
      operation: "Execute task",
      args,
      sessionID: syncSessionID,
      agent: agentToUse,
      category: args.category,
    })
  } finally {
    if (
      lifecycleTask &&
      !handedOffSessionID &&
      (lifecycleTask.status === "running" || lifecycleTask.status === "pending")
    ) {
      await finishSyncLifecycleTask(lifecycleTask, { status: ctx.abort?.aborted ? "cancelled" : "error" }, client)
    }
    if (syncSessionID && syncSessionID === handedOffSessionID) {
      // The background manager now owns the still-running child: keep it alive and tracked.
      syncSubagentSessions.delete(syncSessionID)
    } else if (syncSessionID) {
      cleanupSyncSessionSideEffects(syncSessionID, executorCtx)
      handedBackSyncSessions.add(syncSessionID)

      // Prevent todo-continuation-enforcer from re-awakening a completed sync subagent.
      // When a sync subagent finishes, its session may still exist and have incomplete
      // todos; without an explicit abort, the continuation hook sees session.idle and
      // injects a continuation prompt, causing the subagent to resume after the parent
      // has already moved on. This creates a race where two agents work concurrently.
      // Aborting an already-idle session emits no error event (opencode re-publishes
      // session.idle), so handedBackSyncSessions is the signal the enforcer keys on;
      // the abort still cancels the child's opencode-side background jobs.
      if (typeof client?.session?.abort === "function") {
        void client.session.abort({ path: { id: syncSessionID } }).catch((error: unknown) => {
          log(`[task] Failed to abort completed sync session:`, error)
        })
      }
      scheduleSyncSessionDeletion(client, syncSessionID, taskCleanupDelayMs)
    }
    spawnReservation?.release()
    if (concurrencyAcquired && typeof manager?.releaseSyncSubagentConcurrency === "function") {
      manager.releaseSyncSubagentConcurrency(concurrencyModel)
    }
  }
}

import { join } from "node:path"
import { createHash } from "node:crypto"
import { assertTeamSessionCanContinue, isTeamSessionDenied } from "../team-mode/team-session-registry"
import { isProviderExhaustionFallbackEligible } from "@oh-my-opencode/model-core"
import { withDispatchTimeout } from "@oh-my-opencode/utils/prompt-async-gate/timing"
import type { PluginInput } from "@opencode-ai/plugin"
import type { NativeBackgroundJobs, NativeBackgroundLifecycle } from "./native-lifecycle"
import type { NativeSubagentReceipt } from "../../v2/native-subagent-types"
import { nativeRecoveryState } from "../../v2/native-recovery-state"
import type { BackgroundTaskConfig, TmuxConfig } from "../../config/schema"
import type { ModelFallbackControllerAccessor } from "../../hooks/model-fallback"
import {
  dispatchInternalPrompt,
  fenceInternalPrompts,
  isInternalPromptFenced,
  releasePromptAsyncReservation,
  type PromptAsyncGateResult,
} from "../../hooks/shared/prompt-async-gate"
import { isSessionActive as isOpenCodeSessionActive } from "../../hooks/shared/session-idle-settle"
import { resolveDispatchClient } from "../../shared/live-server-route"
import {
  createInternalAgentTextPart,
  hasInternalInitiatorMarker,
  isAmbiguousPostDispatchPromptFailure,
  log,
  lowerReasoningForModel,
  messagesInDirectory,
  normalizePromptTools,
  normalizeSDKResponse,
  promptWithRetryInDirectory,
  resolveInheritedPromptTools,
} from "../../shared"
import {
  clearDelegatedChildSessionBootstrap,
  registerDelegatedChildSessionBootstrap,
} from "../../shared/delegated-child-session-bootstrap"
import { resolveMessageEventSessionID, resolveSessionEventID } from "../../shared/event-session-id"
import { hasMoreFallbacks, shouldRetryError } from "../../shared/model-error-classifier"
import {
  awaitLateRuntimeFallbackRecoveryDecision,
  awaitRuntimeFallbackRecoveryDecision,
} from "../../shared/runtime-fallback-recovery"
import { SessionCategoryRegistry } from "../../shared/session-category-registry"
import { applySessionPromptParams } from "../../shared/session-prompt-params-helpers"
import { setSessionTools } from "../../shared/session-tools-store"
import { isInsideTmux } from "../../shared/tmux"
import {
  clearSessionAgent,
  delegatedTaskSessions,
  setSessionAgent,
  subagentSessions,
  updateSessionAgent,
} from "../claude-code-session-state"
import { MESSAGE_STORAGE } from "../hook-message-injector"
import { getTaskToastManager } from "../task-toast-manager"
import { abortWithTimeout } from "./abort-with-timeout"
import { captureTaskTerminalEvidence } from "./task-terminal-evidence"
import {
  bindAttemptSession,
  ensureCurrentAttempt,
  finalizeAttempt,
  findAttemptBySession,
  startAttempt,
} from "./attempt-lifecycle"
import {
  type BackgroundTaskNotificationTask,
  buildBackgroundTaskNotificationText,
} from "./background-task-notification-template"
import {
  diagnoseLaunchDenial,
  diagnoseNativeAdmissionConflict,
  PreModelSkillAcceptanceError,
} from "./parent-visible-error-sanitizer"
import { writeBackgroundTaskMarker } from "./background-task-marker"
import {
  findNearestMessageExcludingCompaction,
  resolvePromptContextFromSessionMessages,
} from "./compaction-aware-message-resolver"
import { ConcurrencyManager } from "./concurrency"
import { TaskVisibleChanges } from "./task-visible-changes"
import { POLLING_INTERVAL_MS, type QueueItem, TASK_CLEANUP_DELAY_MS, TASK_TTL_MS } from "./constants"
import { formatDuration } from "./duration-formatter"
import {
  extractErrorMessage,
  extractErrorName,
  extractErrorStatusCode,
  getSessionErrorMessage,
  isAbortedSessionError,
  isRecord,
  isTerminalSessionError,
} from "./error-classifier"
import { formatRetrySessionTitle, tryFallbackRetry } from "./fallback-retry-handler"
import { isEmptyNoProgressAssistantTurnInfo } from "./empty-assistant-turn"
import {
  messageUpdatedInfoEndsParentWakeActivity,
  messageUpdatedInfoHasParentWakeActivity,
  messageUpdatedInfoHasParentWakeOutput,
} from "./message-updated-parent-wake-output"
import {
  type CircuitBreakerSettings,
  detectRepetitiveToolUse,
  recordToolCall,
  resolveCircuitBreakerSettings,
} from "./loop-detector"
import { ParentWakeNotifier, type ParentWakePromptContext } from "./parent-wake-notifier"
import type { PendingParentWake } from "./parent-wake-dedupe"
import {
  clearProviderAutoRetryDeferral,
  getProviderAutoRetryDeferral,
  type RetryStatusInfo,
} from "./provider-auto-retry-deferral"
import { registerManagerForCleanup, unregisterManagerForCleanup } from "./process-cleanup"
import { removeTaskToastTracking } from "./remove-task-toast-tracking"
import { MIN_SESSION_GONE_POLLS, verifySessionExists as verifySessionStillExists } from "./session-existence"
import { getStoppedSessionError, MIN_ERRORED_IDLE_POLLS } from "./session-stopped-on-error"
import { handleSessionIdleBackgroundEvent, type SessionOutputClassification } from "./session-idle-event-handler"
import {
  hasOutputSignalFromPart,
  isInternalInitiatorTextPart,
  isMessagePartForSession,
  resolveMessagePartInfo,
  resolveSessionNextPartInfo,
  SESSION_NEXT_EVENT_PREFIX,
} from "./session-stream-activity"
import { isActiveSessionStatus, isTerminalSessionStatus } from "./session-status-classifier"
import {
  buildFallbackBody,
  buildTaskPromptBody,
  cloneBackgroundTaskUserPermission,
  FALLBACK_AGENT,
  isAgentNotFoundError,
} from "./spawner"
import { invokeTmuxSessionCreatedCallback } from "./spawner/tmux-callback-invoker"
import {
  createSubagentDepthLimitError,
  createSubagentDescendantLimitError,
  getMaxLiveDescendantsPerRoot,
  getMaxSubagentDepth,
  resolveSubagentSpawnContext,
  type SubagentSpawnContext,
} from "./subagent-spawn-limits"
import { TaskHistory } from "./task-history"
import { checkAndInterruptStaleTasks, pruneStaleTasksAndNotifications, type SessionStatusMap } from "./task-poller"
import { toBackgroundTaskSnapshots } from "./task-snapshot"
import {
  archiveBackgroundTask,
  forgetBackgroundTask,
  getRegisteredBackgroundTask,
  isOwnerCancelledAttempt,
  MISSING_RETAINED_TASK_ERROR,
  rememberBackgroundTask,
  retainBackgroundTaskForReload,
  takeBackgroundTasksAfterReload,
  retainParentWakesForReload,
  takeParentWakesAfterReload,
} from "./task-registry"
import type { BackgroundTask, BackgroundTaskAttempt, BackgroundTaskSnapshot, LaunchInput, ResumeInput } from "./types"

type OpencodeClient = PluginInput["client"]

type ResumeTaskSnapshot = {
  prompt: string
  originalPrompt?: string
  queuedAt?: Date
  historyEntry?: import("./task-history").TaskHistoryEntry
  status: BackgroundTask["status"]
  completedAt?: Date
  error?: string
  startedAt?: Date
  progress?: BackgroundTask["progress"]
  parentSessionId: string
  parentMessageId: string
  parentModel?: BackgroundTask["parentModel"]
  parentAgent?: string
  parentTools?: Record<string, boolean>
  concurrencyKey?: string
  concurrencyGroup?: string
  skillContent?: string
}

type FallbackRetryResultRecord = {
  dispatchGeneration?: number
  dispatchFailure?: string
  readonly promise: Promise<boolean>
  cleanupTimer?: ReturnType<typeof setTimeout>
  waitForOutputUntil?: number
  result?: boolean
}

const TERMINAL_BACKGROUND_TASK_STATUSES = new Set<BackgroundTask["status"]>([
  "completed",
  "error",
  "cancelled",
  "interrupt",
])

const PENDING_PARENT_WAKE_RETRY_MS = 1_000
const PENDING_PARENT_WAKE_DEBOUNCE_MS = 100
const PARENT_WAKE_ACCEPTED_MESSAGE_SKEW_MS = 5_000
const PARENT_WAKE_TOOL_CALL_DEFER_MAX_MS = 5_000
/**
 * Window during which a freshly-arrived user message in the parent session
 * causes a queued parent-wake to defer instead of dispatching. Mitigates the
 * macOS/Electron sidecar crash where parent-wake `promptAsync` collides with a
 * user prompt and trips `@parcel/watcher` TSFN callbacks into a torn-down JS
 * env. See issue #4120.
 */
const PARENT_WAKE_USER_MESSAGE_IN_PROGRESS_WINDOW_MS = 2_000
const PARENT_WAKE_SESSION_ACTIVITY_IN_PROGRESS_WINDOW_MS = PARENT_WAKE_TOOL_CALL_DEFER_MAX_MS
const FALLBACK_RETRY_RESULT_RETENTION_MS = 1_000
const FALLBACK_RETRY_RESULT_SUCCESS_RETENTION_MS = 60_000
const FALLBACK_RETRY_OUTPUT_SETTLE_MS = 15_000
const MODEL_DISPATCH_RESERVATION_SOURCES = ["model-suggestion-retry", "model-suggestion-retry:retry"] as const
const NO_OUTPUT_IDLE_FALLBACK_ERROR_INFO = {
  name: "NoOutputIdleFallback",
  message: "Session became idle without assistant/tool output; treating as service unavailable for fallback recovery",
}

const TERMINAL_PROVIDER_ERROR_NAME_FRAGMENTS = [
  "authenticationerror",
  "authorizationerror",
  "autherror",
  "invalidapikeyerror",
  "loadapikeyerror",
  "missingapikeyerror",
  "modelnotfounderror",
  "providermodelnotfounderror",
  "unknownprovidererror",
]

const TERMINAL_PROVIDER_ERROR_MESSAGE_PATTERNS = [
  /all credentials for model/i,
  /api.?key/i,
  /auth(?:entication|orization)? failed/i,
  /invalid credentials/i,
  /permission denied/i,
  /unauthorized/i,
  /forbidden provider/i,
  /model(?:\s+is)?\s+not\s+supported/i,
  /model\s+not\s+found/i,
  /provider\s+(?:is\s+)?forbidden/i,
  /provider\s+not\s+found/i,
  /selected provider is forbidden/i,
  /unknown provider/i,
]

function isTerminalProviderModelOrAuthError(errorInfo: {
  name?: string
  message?: string
  statusCode?: number
}): boolean {
  if (errorInfo.statusCode === 401 || errorInfo.statusCode === 403) {
    return true
  }

  const normalizedName = errorInfo.name?.toLowerCase().replace(/[^a-z0-9]/g, "") ?? ""
  if (TERMINAL_PROVIDER_ERROR_NAME_FRAGMENTS.some((fragment) => normalizedName.includes(fragment))) {
    return true
  }

  const message = errorInfo.message ?? ""
  return TERMINAL_PROVIDER_ERROR_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
}

function isFallbackProviderRejection(errorInfo: { name?: string; message?: string; statusCode?: number }): boolean {
  return (
    isTerminalProviderModelOrAuthError(errorInfo) ||
    errorInfo.name === "ProviderUnavailableError" ||
    /\b(?:provider (?:is )?unavailable|no provider available)\b/i.test(errorInfo.message ?? "")
  )
}

interface EventProperties {
  sessionID?: string
  info?: { id?: string; sessionID?: string; role?: unknown; error?: unknown; [key: string]: unknown }
  [key: string]: unknown
}

interface Event {
  type: string
  properties?: EventProperties
}

interface Todo {
  content: string
  status: string
  priority: string
  id: string
}

type SessionPartWithContent = {
  readonly type?: string
  readonly text?: string
  readonly content?: string | readonly unknown[]
}

type SessionOutputClassificationContext = {
  readonly sessionStatusType?: string
  readonly fallbackDispatchedAt?: number
  readonly outputSince?: number
}

type SessionMessageTime = {
  readonly created?: number | string
  readonly completed?: number | string
}

type SessionMessageWithContent = {
  readonly info?: {
    readonly role?: string
    readonly finish?: string | true
    readonly time?: SessionMessageTime
    readonly error?: unknown
  }
  readonly role?: string
  readonly finish?: string | true
  readonly time?: SessionMessageTime
  readonly error?: unknown
  readonly parts?: readonly SessionPartWithContent[]
}

const EMPTY_SESSION_MESSAGES: readonly SessionMessageWithContent[] = []

function getSessionMessageRole(message: SessionMessageWithContent): string | undefined {
  return message.info?.role ?? message.role
}

function getSessionMessageFinish(message: SessionMessageWithContent): string | true | undefined {
  return message.info?.finish ?? message.finish
}

function getSessionMessageCreated(message: SessionMessageWithContent): number | undefined {
  const created = message.info?.time?.created ?? message.time?.created
  if (typeof created === "number" && Number.isFinite(created)) {
    return created
  }
  if (typeof created === "string" && created.length > 0) {
    const parsed = Date.parse(created)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function getLatestAssistantMessage(
  messages: readonly SessionMessageWithContent[],
): SessionMessageWithContent | undefined {
  let latest:
    { readonly message: SessionMessageWithContent; readonly index: number; readonly created?: number } | undefined
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message || getSessionMessageRole(message) !== "assistant") {
      continue
    }
    const created = getSessionMessageCreated(message)
    if (!latest) {
      latest = { message, index, created }
      continue
    }
    if (created !== undefined && latest.created !== undefined) {
      if (created >= latest.created) {
        latest = { message, index, created }
      }
      continue
    }
    if (created !== undefined || (latest.created === undefined && index >= latest.index)) {
      latest = { message, index, created }
    }
  }
  return latest?.message
}

function latestAssistantTurnIsIncomplete(message: SessionMessageWithContent): boolean {
  const finish = getSessionMessageFinish(message)
  return finish === "unknown" || finish === "tool-calls"
}

function sessionMessageHasToolEvidence(message: SessionMessageWithContent): boolean {
  const parts = message.parts ?? []
  return parts.some((part) => part.type === "tool" || part.type === "tool_result")
}

function sessionMessageHasMeaningfulOutput(message: SessionMessageWithContent): boolean {
  const parts = message.parts ?? []
  return parts.some(
    (part) =>
      (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) ||
      (part.type === "reasoning" && typeof part.text === "string" && part.text.trim().length > 0) ||
      part.type === "tool" ||
      (part.type === "tool_result" &&
        (typeof part.content === "string"
          ? part.content.trim().length > 0
          : Array.isArray(part.content) && part.content.length > 0)),
  )
}

function cloneAttempts(task: BackgroundTask): BackgroundTaskAttempt[] | undefined {
  if (!task.attempts) {
    return undefined
  }

  return task.attempts.map((attempt) => ({ ...attempt }))
}

export interface SubagentSessionCreatedEvent {
  sessionID: string
  parentID: string
  title: string
}

export type OnSubagentSessionCreated = (event: SubagentSessionCreatedEvent) => Promise<void>

export interface SubagentSessionDeletedEvent {
  sessionID: string
}

export type OnSubagentSessionDeleted = (event: SubagentSessionDeletedEvent) => Promise<void>

const MAX_TASK_REMOVAL_RESCHEDULES = 6
const MAX_COMPLETED_TASK_ARCHIVE_SIZE = 100
const PARENT_WAKE_FAILURE_REQUEUE_WINDOW_MS = 5_000

export interface BackgroundManagerConfig {
  nativeLifecycle?: NativeBackgroundLifecycle
  nativeJobs?: NativeBackgroundJobs
  pluginContext: PluginInput
  config?: BackgroundTaskConfig
  tmuxConfig?: TmuxConfig
  onSubagentSessionCreated?: OnSubagentSessionCreated
  onSubagentSessionDeleted?: OnSubagentSessionDeleted
  onTaskTerminal?: (
    task: Readonly<Pick<BackgroundTask, "id" | "sessionId" | "teamRunId" | "status" | "currentAttemptID">>,
  ) => Promise<void>
  onShutdown?: () => void | Promise<void>
  enableParentSessionNotifications?: boolean
  preserveSessionsOnShutdown?: boolean
  /** The host publishes assistant content only when a step streams (V2), so a running reply has no visible output yet. */
  awaitOpenAssistantOutput?: boolean
  modelFallbackControllerAccessor?: ModelFallbackControllerAccessor
  log?: typeof log
}

export class BackgroundManager {
  private tasks: Map<string, BackgroundTask>
  private readonly visibleChanges: TaskVisibleChanges
  private tasksByParentSession: Map<string, Set<string>>
  private notifications: Map<string, BackgroundTask[]>
  private pendingNotifications: Map<string, string[]>
  private pendingByParent: Map<string, Set<string>> // Track pending tasks per parent for batching
  private client: OpencodeClient
  private directory: string
  private pollingInterval?: ReturnType<typeof setInterval>
  private pollingInFlight = false
  private concurrencyManager: ConcurrencyManager
  private shutdownTriggered = false
  private readonly preserveSessionsOnShutdown: boolean
  private readonly nativeLifecycle?: NativeBackgroundLifecycle
  readonly nativeJobs?: NativeBackgroundJobs
  private nativeRestoring = false
  private readonly nativeSettlements = new Map<string, Promise<void>>()
  private readonly nativeSteers = new Map<
    string,
    { key: string; promise: Promise<void>; result?: Promise<BackgroundTask> }
  >()
  private readonly nativeLaunches = new Map<string, Promise<BackgroundTask>>()
  private readonly nativeStartWaiters = new Map<string, Set<() => void>>()
  private config?: BackgroundTaskConfig
  private tmuxEnabled: boolean
  private onSubagentSessionCreated?: OnSubagentSessionCreated
  private onSubagentSessionDeleted?: OnSubagentSessionDeleted
  private onTaskTerminal?: BackgroundManagerConfig["onTaskTerminal"]
  private terminalOutcomeUpdates = new Map<string, Promise<void>>()
  private onShutdown?: () => void | Promise<void>

  private queuesByKey: Map<string, QueueItem[]> = new Map()
  private processingKeys: Set<string> = new Set()
  private completionTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  private readonly syncAttachedSessions = new Set<string>()
  private readonly resumesAwaitingAdmission = new Set<string>()
  private readonly launchingSessions = new WeakMap<BackgroundTask, string>()
  private activeSyncClaims: Map<string, symbol> = new Map()
  private completedTaskArchive: Map<string, BackgroundTask> = new Map()
  private completedTaskSummaries: Map<string, BackgroundTaskNotificationTask[]> = new Map()
  private idleDeferralTimers: Map<string, ReturnType<typeof setTimeout>> = new Map()
  private notificationQueueByParent: Map<string, Promise<void>> = new Map()
  private readonly parentWakeNotifier: ParentWakeNotifier
  private parentWakeTextDeltaBuffers: Map<string, string> = new Map()
  private observedOutputSessions: Set<string> = new Set()
  private observedIncompleteTodosBySession: Map<string, boolean> = new Map()
  private fallbackRetryResultsBySession: Map<string, FallbackRetryResultRecord> = new Map()
  private rootDescendantCounts: Map<string, number>
  private preStartDescendantReservations: Set<string>
  private enableParentSessionNotifications: boolean
  private modelFallbackControllerAccessor?: ModelFallbackControllerAccessor
  private logger: typeof log
  private loggedSessionStatusUnavailable = false
  readonly taskHistory = new TaskHistory()
  private cachedCircuitBreakerSettings?: CircuitBreakerSettings
  private readonly scheduledFlushSettledCounts = new Map<string, number>()
  private readonly scheduledFlushSettledWaiters = new Map<string, Array<() => void>>()

  constructor(config: BackgroundManagerConfig) {
    const { pluginContext, ...options } = config
    this.tasks = new Map()
    this.tasksByParentSession = new Map()
    this.notifications = new Map()
    this.pendingNotifications = new Map()
    this.pendingByParent = new Map()
    this.client = pluginContext.client
    this.directory = pluginContext.directory
    this.preserveSessionsOnShutdown = options.preserveSessionsOnShutdown ?? false
    this.nativeLifecycle = options.nativeLifecycle
    this.nativeJobs = options.nativeJobs
    this.nativeRestoring = options.nativeJobs !== undefined
    this.concurrencyManager = new ConcurrencyManager(options.config)
    this.config = options.config
    this.tmuxEnabled = options?.tmuxConfig?.enabled ?? false
    this.onSubagentSessionCreated = options?.onSubagentSessionCreated
    this.onSubagentSessionDeleted = options?.onSubagentSessionDeleted
    this.onTaskTerminal = options?.onTaskTerminal
    this.onShutdown = options?.onShutdown
    this.rootDescendantCounts = new Map()
    this.preStartDescendantReservations = new Set()
    this.enableParentSessionNotifications = options?.enableParentSessionNotifications ?? true
    this.modelFallbackControllerAccessor = options?.modelFallbackControllerAccessor
    this.logger = options?.log ?? log
    this.visibleChanges = new TaskVisibleChanges(this.tasks, this.logger)
    this.parentWakeNotifier = new ParentWakeNotifier(
      {
        client: this.client,
        directory: this.directory,
        enqueueNotificationForParent: this.enqueueNotificationForParent.bind(this),
        onPendingWakeRequeued: (sessionID) => this.updateBackgroundTaskMarker(sessionID),
        onScheduledFlushSettled: (sessionID) => this.recordScheduledFlushSettled(sessionID),
      },
      {
        pendingRetryMs: PENDING_PARENT_WAKE_RETRY_MS,
        acceptedMessageSkewMs: PARENT_WAKE_ACCEPTED_MESSAGE_SKEW_MS,
        toolCallDeferMaxMs: PARENT_WAKE_TOOL_CALL_DEFER_MAX_MS,
        failureRequeueWindowMs: PARENT_WAKE_FAILURE_REQUEUE_WINDOW_MS,
        userMessageInProgressWindowMs: PARENT_WAKE_USER_MESSAGE_IN_PROGRESS_WINDOW_MS,
        parentSessionActivityInProgressWindowMs: PARENT_WAKE_SESSION_ACTIVITY_IN_PROGRESS_WINDOW_MS,
        awaitOpenAssistantOutput: options?.awaitOpenAssistantOutput ?? false,
      },
    )
    this.registerProcessCleanup()
    if (this.preserveSessionsOnShutdown) {
      if (!this.nativeLifecycle) {
        for (const task of takeBackgroundTasksAfterReload(this.directory)) this.adoptRetainedTask(task)
      }
      // Completion notices queued for a busy parent before the reload are delivered by this manager.
      for (const [sessionID, wake] of takeParentWakesAfterReload(this.directory)) {
        for (const notification of wake.notifications) {
          this.queuePendingParentWake(
            sessionID,
            notification,
            wake.promptContext,
            wake.shouldReply,
            PENDING_PARENT_WAKE_DEBOUNCE_MS,
          )
        }
      }
    }
  }

  private async abortSessionWithLogging(sessionID: string, reason: string): Promise<boolean> {
    try {
      const aborted = await abortWithTimeout(this.client, sessionID)
      if (!aborted) {
        log(`[background-agent] Session abort did not complete during ${reason}:`, {
          sessionID,
        })
      }
      return aborted
    } catch (error) {
      log(`[background-agent] Failed to abort session during ${reason}:`, {
        sessionID,
        error,
      })
      return false
    }
  }

  async assertCanSpawn(parentSessionID: string): Promise<SubagentSpawnContext> {
    const spawnContext = await resolveSubagentSpawnContext(this.client, parentSessionID, this.directory)
    const maxDepth = getMaxSubagentDepth(this.config)
    if (spawnContext.childDepth > maxDepth) {
      throw createSubagentDepthLimitError({
        childDepth: spawnContext.childDepth,
        maxDepth,
        parentSessionID,
        rootSessionID: spawnContext.rootSessionID,
      })
    }

    return spawnContext
  }

  async reserveSubagentSpawn(parentSessionID: string): Promise<{
    spawnContext: SubagentSpawnContext
    descendantCount: number
    commit: () => number
    rollback: () => void
    release: () => void
  }> {
    const spawnContext = await this.assertCanSpawn(parentSessionID)
    const maxDescendants = getMaxLiveDescendantsPerRoot(this.config)
    const currentCount = this.rootDescendantCounts.get(spawnContext.rootSessionID) ?? 0
    if (maxDescendants !== 0 && currentCount >= maxDescendants) {
      throw createSubagentDescendantLimitError({
        descendantCount: currentCount,
        maxDescendants,
        parentSessionID,
        rootSessionID: spawnContext.rootSessionID,
      })
    }
    const descendantCount = this.registerRootDescendant(spawnContext.rootSessionID)
    let settled = false
    let released = false
    const releaseSlot = (): void => {
      if (released) return
      released = true
      this.unregisterRootDescendant(spawnContext.rootSessionID)
    }

    return {
      spawnContext,
      descendantCount,
      commit: () => {
        settled = true
        return descendantCount
      },
      rollback: () => {
        if (settled) return
        settled = true
        releaseSlot()
      },
      // A blocking caller holds the slot only while its child runs: no background task carries
      // it, so no lifecycle path ever unregisters it (#10101). Idempotent, and safe after rollback.
      release: () => {
        settled = true
        releaseSlot()
      },
    }
  }

  async acquireSyncSubagentConcurrency(model: string, taskId?: string): Promise<void> {
    await this.concurrencyManager.acquire(model, taskId)
  }

  releaseSyncSubagentConcurrency(model: string): void {
    this.concurrencyManager.release(model)
  }

  private registerRootDescendant(rootSessionID: string): number {
    const nextCount = (this.rootDescendantCounts.get(rootSessionID) ?? 0) + 1
    this.rootDescendantCounts.set(rootSessionID, nextCount)
    return nextCount
  }

  private unregisterRootDescendant(rootSessionID: string): void {
    const currentCount = this.rootDescendantCounts.get(rootSessionID) ?? 0
    if (currentCount <= 1) {
      this.rootDescendantCounts.delete(rootSessionID)
      return
    }

    this.rootDescendantCounts.set(rootSessionID, currentCount - 1)
  }

  private markPreStartDescendantReservation(task: BackgroundTask): void {
    this.preStartDescendantReservations.add(task.id)
  }

  private settlePreStartDescendantReservation(task: BackgroundTask): void {
    this.preStartDescendantReservations.delete(task.id)
  }

  private rollbackPreStartDescendantReservation(task: BackgroundTask): void {
    if (!this.preStartDescendantReservations.delete(task.id)) {
      return
    }

    if (!task.rootSessionId) {
      return
    }

    this.unregisterRootDescendant(task.rootSessionId)
  }

  private addTask(task: BackgroundTask): void {
    const previous = this.tasks.get(task.id)
    this.visibleChanges.observe(task)
    this.completedTaskArchive.delete(task.id)
    this.tasks.set(task.id, task)
    rememberBackgroundTask(task)
    if (previous !== task) {
      if (previous && previous.parentSessionId !== task.parentSessionId)
        this.visibleChanges.notify(previous.parentSessionId)
      this.visibleChanges.notify(task.parentSessionId)
    }
    if (!task.parentSessionId) {
      return
    }

    const taskIDs = this.tasksByParentSession.get(task.parentSessionId) ?? new Set<string>()
    taskIDs.add(task.id)
    this.tasksByParentSession.set(task.parentSessionId, taskIDs)
  }

  private removeTask(task: BackgroundTask): void {
    this.clearFallbackRetryResultsForTask(task)
    this.archiveCompletedTask(task)
    archiveBackgroundTask(task)
    const removed = this.tasks.delete(task.id)
    this.removeTaskFromParentIndex(task.id, task.parentSessionId)
    if (removed) this.visibleChanges.notify(task.parentSessionId)
  }

  onVisibleChange(listener: (sessionID: string) => void): () => void {
    return this.visibleChanges.subscribe(listener)
  }

  private archiveCompletedTask(task: BackgroundTask): void {
    if (!task.sessionId) {
      return
    }
    if (task.status === "running" || task.status === "pending") {
      return
    }

    const archivedTask: BackgroundTask = {
      id: task.id,
      parentSessionId: task.parentSessionId,
      parentMessageId: task.parentMessageId,
      description: task.description,
      prompt: "[redacted]",
      agent: task.agent,
      sessionId: task.sessionId,
      status: task.status,
      queuedAt: task.queuedAt,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
      model: task.model,
      error: task.error,
      category: task.category,
    }

    this.completedTaskArchive.set(task.id, archivedTask)
    if (this.completedTaskArchive.size <= MAX_COMPLETED_TASK_ARCHIVE_SIZE) {
      return
    }

    const oldestTaskID = this.completedTaskArchive.keys().next().value
    if (typeof oldestTaskID === "string") {
      this.completedTaskArchive.delete(oldestTaskID)
    }
  }

  private updateTaskParent(task: BackgroundTask, parentSessionID: string): void {
    if (task.parentSessionId === parentSessionID) {
      return
    }

    this.removeTaskFromParentIndex(task.id, task.parentSessionId)
    task.parentSessionId = parentSessionID
    const taskIDs = this.tasksByParentSession.get(parentSessionID) ?? new Set<string>()
    taskIDs.add(task.id)
    this.tasksByParentSession.set(parentSessionID, taskIDs)
  }

  private captureResumeTaskSnapshot(task: BackgroundTask, resumeParentSessionID: string): ResumeTaskSnapshot {
    return {
      prompt: task.prompt,
      originalPrompt: task.originalPrompt,
      queuedAt: task.queuedAt,
      historyEntry: this.taskHistory.getByParentSession(resumeParentSessionID).find((entry) => entry.id === task.id),
      status: task.status,
      completedAt: task.completedAt,
      error: task.error,
      startedAt: task.startedAt,
      progress: task.progress,
      parentSessionId: task.parentSessionId,
      parentMessageId: task.parentMessageId,
      parentModel: task.parentModel,
      parentAgent: task.parentAgent,
      parentTools: task.parentTools,
      concurrencyKey: task.concurrencyKey,
      concurrencyGroup: task.concurrencyGroup,
      skillContent: task.skillContent,
    }
  }

  private restoreTaskAfterSkippedResume(
    task: BackgroundTask,
    snapshot: ResumeTaskSnapshot,
    skippedStatus: Exclude<PromptAsyncGateResult["status"], "dispatched" | "queued" | "failed">,
  ): void {
    if (this.shutdownTriggered) return
    log("[background-agent] Restoring task after skipped resume prompt:", {
      taskId: task.id,
      sessionID: task.sessionId,
      skippedStatus,
    })

    const resumeParentSessionID = task.parentSessionId
    this.cleanupPendingByParent(task)
    this.taskHistory.restoreEntry(resumeParentSessionID, task.id, snapshot.historyEntry)

    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
    }

    task.status = snapshot.status
    task.prompt = snapshot.prompt
    task.originalPrompt = snapshot.originalPrompt
    task.queuedAt = snapshot.queuedAt
    task.completedAt = snapshot.completedAt
    task.error = snapshot.error
    task.startedAt = snapshot.startedAt
    this.visibleChanges.updateProgress(task, snapshot.progress)
    task.parentMessageId = snapshot.parentMessageId
    task.parentModel = snapshot.parentModel
    task.parentAgent = snapshot.parentAgent
    task.parentTools = snapshot.parentTools
    task.concurrencyKey = snapshot.concurrencyKey
    task.concurrencyGroup = snapshot.concurrencyGroup
    task.skillContent = snapshot.skillContent
    this.updateTaskParent(task, snapshot.parentSessionId)

    removeTaskToastTracking(task.id)
    if (task.status !== "running" && task.status !== "pending") {
      this.scheduleTaskRemoval(task.id)
    }
    this.updateBackgroundTaskMarker(task.parentSessionId)
    if (resumeParentSessionID !== task.parentSessionId) {
      this.updateBackgroundTaskMarker(resumeParentSessionID)
    }
  }

  private removeTaskFromParentIndex(taskID: string, parentSessionID: string | undefined): void {
    if (!parentSessionID) {
      return
    }

    const taskIDs = this.tasksByParentSession.get(parentSessionID)
    if (!taskIDs) {
      return
    }

    taskIDs.delete(taskID)
    if (taskIDs.size === 0) {
      this.tasksByParentSession.delete(parentSessionID)
    }
  }

  async launch(input: LaunchInput): Promise<BackgroundTask> {
    if (!this.nativeJobs || !input.nativeInvocation) return this.launchPrepared(input)
    const taskID = `bg_${createHash("sha256")
      .update(JSON.stringify([input.parentSessionId, input.nativeInvocation, input.nativeTaskKey]))
      .digest("hex")
      .slice(0, 16)}`
    const previous = this.getTask(taskID)
    if (previous) return { ...previous }
    const inFlight = this.nativeLaunches.get(taskID)
    if (inFlight) return inFlight
    const launch = this.findFinishedTask(taskID).then((finished) => {
      if (!finished) return this.launchPrepared(input, taskID)
      this.adoptRetainedTask(finished)
      return { ...finished }
    })
    this.nativeLaunches.set(taskID, launch)
    try {
      return await launch
    } finally {
      this.nativeLaunches.delete(taskID)
    }
  }

  private async launchPrepared(input: LaunchInput, nativeTaskID?: string): Promise<BackgroundTask> {
    log("[background-agent] launch() called with:", {
      agent: input.agent,
      model: input.model,
      description: input.description,
      parentSessionID: input.parentSessionId,
    })

    if (!input.agent || input.agent.trim() === "") {
      throw new Error("Agent parameter is required")
    }

    input = {
      ...input,
      agent: input.agent
        .trim()
        .replace(/^[\\/"']+|[\\/"']+$/g, "")
        .trim(),
      userPermission: cloneBackgroundTaskUserPermission(input.userPermission),
    }

    if (!input.agent) {
      throw new Error("Agent parameter is required after sanitization")
    }

    const spawnReservation = await this.reserveSubagentSpawn(input.parentSessionId)

    try {
      log("[background-agent] spawn guard passed", {
        parentSessionID: input.parentSessionId,
        rootSessionID: spawnReservation.spawnContext.rootSessionID,
        childDepth: spawnReservation.spawnContext.childDepth,
        descendantCount: spawnReservation.descendantCount,
      })

      // Create task immediately with status="pending"
      const task: BackgroundTask = {
        decisionId: input.decisionId,
        id: nativeTaskID ?? `bg_${crypto.randomUUID().slice(0, 8)}`,
        status: "pending",
        queuedAt: new Date(),
        rootSessionId: spawnReservation.spawnContext.rootSessionID,
        // Do NOT set startedAt - will be set when running
        // Do NOT set sessionID - will be set when running
        description: input.description,
        prompt: input.prompt,
        agent: input.agent,
        spawnDepth: spawnReservation.spawnContext.childDepth,
        parentSessionId: input.parentSessionId,
        parentMessageId: input.parentMessageId,
        teamRunId: input.teamRunId,
        parentModel: input.parentModel,
        parentAgent: input.parentAgent,
        parentTools: input.parentTools,
        model: input.model,
        fallbackChain: input.fallbackChain,
        skillContent: input.skillContent,
        sessionPermission: input.sessionPermission,
        userPermission: input.userPermission,
        attemptCount: 0,
        category: input.category,
        cwd: input.cwd,
        onSessionCreated: input.onSessionCreated,
        nativeInvocation: input.nativeInvocation,
        nativeCompletionGroup: input.nativeCompletionGroup,
        nativeCompletion: input.nativeCompletion,
        nativeMode: input.nativeMode,
        nativeInheritedPermit: input.nativeInheritedPermit,
        nativePrompt: input.nativePrompt,
        nativeMetadata: input.nativeMetadata,
        nativeTaskKey: input.nativeTaskKey,
        skills: input.skills,
      }
      const firstAttempt = startAttempt(task, input.model)

      if (this.nativeJobs) {
        try {
          await this.nativeJobs.prepare(task, input, getMaxSubagentDepth(this.config))
        } catch (error) {
          finalizeAttempt(task, firstAttempt.attemptId, "error")
          throw error
        }
      }

      this.addTask(task)
      this.taskHistory.record(input.parentSessionId, {
        id: task.id,
        agent: input.agent,
        description: input.description,
        status: "pending",
        category: input.category,
      })

      // Track for batched notifications immediately (pending state)
      if (input.parentSessionId) {
        const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set()
        pending.add(task.id)
        this.pendingByParent.set(input.parentSessionId, pending)
      }

      // Add to queue
      const rawConcurrencyKey = this.getRawConcurrencyKeyFromInput(input)
      const key = this.getTaskQueueKey(task, rawConcurrencyKey)
      const queue = this.queuesByKey.get(key) ?? []
      queue.push({ task, input, attemptID: firstAttempt.attemptId, rawConcurrencyKey })
      this.queuesByKey.set(key, queue)

      log("[background-agent] Task queued:", { taskId: task.id, key, queueLength: queue.length })

      const toastManager = getTaskToastManager()
      if (toastManager) {
        toastManager.addTask({
          id: task.id,
          description: input.description,
          agent: input.agent,
          isBackground: true,
          status: "queued",
          skills: input.skills,
        })
      }

      spawnReservation.commit()
      this.markPreStartDescendantReservation(task)

      // Signal CLI run mode that background tasks are active
      this.updateBackgroundTaskMarker(input.parentSessionId)

      // Trigger processing (fire-and-forget)
      if (this.nativeLifecycle) await this.nativeLifecycle.save(task)
      void this.processKey(key)

      return { ...task }
    } catch (error) {
      spawnReservation.rollback()
      throw error
    }
  }

  private async processKey(key: string): Promise<void> {
    if (this.nativeRestoring) return
    if (this.processingKeys.has(key)) {
      return
    }

    this.processingKeys.add(key)

    try {
      const queue = this.queuesByKey.get(key)
      while (queue && queue.length > 0) {
        const item = queue.shift()
        if (!item) {
          continue
        }

        try {
          if (!item.task.nativeInheritedPermit)
            await this.concurrencyManager.acquire(item.rawConcurrencyKey ?? key, item.task.id)
        } catch (error) {
          if (item.task.status === "cancelled" || item.task.status === "error" || item.task.status === "interrupt") {
            this.rollbackPreStartDescendantReservation(item.task)
            continue
          }
          throw error
        }

        if (item.task.status === "cancelled" || item.task.status === "error" || item.task.status === "interrupt") {
          this.rollbackPreStartDescendantReservation(item.task)
          if (!item.task.nativeInheritedPermit) this.concurrencyManager.release(key)
          continue
        }

        if (this.nativeJobs && this.shutdownTriggered) {
          if (!item.task.nativeInheritedPermit) this.concurrencyManager.release(key)
          return
        }

        try {
          await this.startTask(item)
        } catch (error) {
          log("[background-agent] Error starting task:", error)
          this.rollbackPreStartDescendantReservation(item.task)
          if (this.getTask(item.task.id)?.status === "cancelled") {
            if (!item.task.nativeInheritedPermit) this.concurrencyManager.release(key)
            continue
          }
          const launchDenial = diagnoseLaunchDenial(error)
          const ownershipConflict = diagnoseNativeAdmissionConflict(error)
          const deferMailbox = ownershipConflict ? item.onNativeOwnershipConflict : undefined
          deferMailbox?.()
          const errorMessage = ownershipConflict ?? (error instanceof Error ? error.message : String(error))
          if (launchDenial) {
            item.task.launchDenial =
              error instanceof PreModelSkillAcceptanceError
                ? { ...launchDenial, phase: "before-model-execution" }
                : launchDenial
          }

          // Mark task as error so the parent polling loop detects the failure
          // instead of leaving it in a zombie "running" state with no prompt sent
          if (item.task.currentAttemptID) {
            finalizeAttempt(item.task, item.task.currentAttemptID, "error", errorMessage)
          } else {
            item.task.status = "error"
            item.task.error = errorMessage
            item.task.completedAt = new Date()
          }
          this.clearFallbackRetryResultsForTask(item.task)
          for (const resolve of this.nativeStartWaiters.get(item.task.id) ?? []) resolve()
          this.nativeStartWaiters.delete(item.task.id)

          if (item.task.concurrencyKey) {
            this.concurrencyManager.release(item.task.concurrencyKey)
            item.task.concurrencyKey = undefined
          } else if (!item.task.nativeInheritedPermit) {
            this.concurrencyManager.release(key)
          }

          removeTaskToastTracking(item.task.id)

          // Abort the orphaned session if one was created before the error
          if (item.task.sessionId) {
            clearDelegatedChildSessionBootstrap(item.task.sessionId)
            if (this.nativeJobs && item.task.nativeAdmissionID) {
              if (deferMailbox) {
                this.resumesAwaitingAdmission.add(item.task.id)
                try {
                  await this.nativeJobs.cancel(item.task)
                  await this.nativeLifecycle?.save(item.task)
                } finally {
                  this.resumesAwaitingAdmission.delete(item.task.id)
                  if (item.task.rootSessionId) this.unregisterRootDescendant(item.task.rootSessionId)
                  this.cleanupPendingByParent(item.task)
                  this.updateBackgroundTaskMarker(item.task.parentSessionId)
                }
                continue
              }
              // A failed cancellation must not hide the launch failure from the parent or stop the queue.
              await this.nativeJobs.cancel(item.task).catch((cancelError: unknown) =>
                log("[background-agent] Failed to cancel native admission after start error:", {
                  taskId: item.task.id,
                  error: String(cancelError),
                }),
              )
            } else await this.abortSessionWithLogging(item.task.sessionId, "startTask error cleanup")
          }

          // Update continuation marker for CLI run mode
          this.updateBackgroundTaskMarker(item.task.parentSessionId)

          this.markForNotification(item.task)
          // Schedule removal directly rather than relying on notifyParentSession's
          // tail call. If the async notification chain throws before reaching that
          // tail, the task would be pinned in both `tasks` and `notifications`
          // maps forever by the prune trap at task-poller.ts:47. This mirrors the
          // pattern used by handleSessionErrorEvent / cancelTask / failCrashedTask.
          this.scheduleTaskRemoval(item.task.id)
          this.enqueueNotificationForParent(item.task.parentSessionId, () => this.notifyParentSession(item.task)).catch(
            (err) => {
              log("[background-agent] Failed to notify on startTask error:", err)
            },
          )
        }
      }
    } finally {
      this.processingKeys.delete(key)
    }
  }

  private async startTask(item: QueueItem): Promise<void> {
    const { task, input } = item
    const attemptID = item.attemptID ?? ensureCurrentAttempt(task, input.model).attemptId

    log("[background-agent] Starting task:", {
      taskId: task.id,
      agent: input.agent,
      model: input.model,
    })

    const concurrencyKey = this.getConcurrencyKeyFromInput(input)

    const parentSession = await this.client.session
      .get({
        path: { id: input.parentSessionId },
        query: { directory: this.directory },
      })
      .catch((err) => {
        log(`[background-agent] Failed to get parent session: ${err}`)
        return null
      })
    const parentDirectory = parentSession?.data?.directory ?? this.directory
    const childDirectory = input.cwd ?? parentDirectory
    log(`[background-agent] Parent dir: ${parentSession?.data?.directory}, using: ${childDirectory}`)

    const pendingRetryAttempt = task.retryNotification
      ? task.attempts?.find((attempt) => attempt.attemptId === attemptID)
      : undefined
    const pendingRetryModel =
      pendingRetryAttempt?.providerId && pendingRetryAttempt.modelId
        ? ` on ${pendingRetryAttempt.providerId}/${pendingRetryAttempt.modelId}`
        : ""
    const titleDescription = `${input.category ? `[${input.category}] ` : ""}${input.description}`
    const sessionTitle = pendingRetryAttempt
      ? formatRetrySessionTitle(
          titleDescription,
          `retry ${pendingRetryAttempt.attemptNumber}${pendingRetryModel} (@${input.agent} subagent)`,
        )
      : formatRetrySessionTitle(titleDescription, `(@${input.agent} subagent)`)
    const launchSessionVariant =
      input.model?.reasoning !== undefined
        ? lowerReasoningForModel(input.model.reasoning, input.model).variant
        : input.model?.variant

    const isCancelled = () => task.status === "cancelled"
    if (isCancelled()) {
      this.concurrencyManager.release(concurrencyKey)
      return
    }

    const createResult =
      this.nativeJobs && task.sessionId
        ? { data: { id: task.sessionId }, error: undefined }
        : await this.client.session.create({
            body: {
              parentID: input.parentSessionId,
              title: sessionTitle,
              ...(input.sessionPermission ? { permission: input.sessionPermission } : {}),
              ...(input.model
                ? {
                    model: {
                      id: input.model.modelID,
                      providerID: input.model.providerID,
                      ...(launchSessionVariant ? { variant: launchSessionVariant } : {}),
                    },
                  }
                : {}),
            } as Record<string, unknown>,
            query: {
              directory: childDirectory,
            },
          })

    if (createResult.error) {
      throw new Error(`Failed to create background session: ${createResult.error}`)
    }

    if (!createResult.data?.id) {
      throw new Error("Failed to create background session: API returned no session ID")
    }

    const sessionID = createResult.data.id

    if (isCancelled()) {
      void fenceInternalPrompts(sessionID)
      clearDelegatedChildSessionBootstrap(sessionID)
      await this.abortSessionWithLogging(sessionID, "cancelled pre-start cleanup")
      if (!task.nativeInheritedPermit) this.concurrencyManager.release(concurrencyKey)
      return
    }

    this.launchingSessions.set(task, sessionID)
    try {
      await input.onSessionCreated?.(sessionID, input.model)
    } finally {
      this.launchingSessions.delete(task)
    }
    this.settlePreStartDescendantReservation(task)
    subagentSessions.add(sessionID)
    delegatedTaskSessions.add(sessionID)
    setSessionAgent(sessionID, input.agent)

    if (isCancelled()) {
      void fenceInternalPrompts(sessionID)
      clearDelegatedChildSessionBootstrap(sessionID)
      clearSessionAgent(sessionID)
      await this.abortSessionWithLogging(sessionID, "cancelled during launch setup")
      subagentSessions.delete(sessionID)
      if (task.rootSessionId) {
        this.unregisterRootDescendant(task.rootSessionId)
      }
      if (!task.nativeInheritedPermit) this.concurrencyManager.release(concurrencyKey)
      return
    }

    const boundAttempt = bindAttemptSession(task, attemptID, sessionID, input.model)
    if (!boundAttempt) {
      clearDelegatedChildSessionBootstrap(sessionID)
      clearSessionAgent(sessionID)
      await this.abortSessionWithLogging(sessionID, "stale attempt binding cleanup")
      subagentSessions.delete(sessionID)
      if (task.rootSessionId) {
        this.unregisterRootDescendant(task.rootSessionId)
      }
      if (!task.nativeInheritedPermit) this.concurrencyManager.release(concurrencyKey)
      return
    }

    this.visibleChanges.updateProgress(task, {
      toolCalls: 0,
      lastUpdate: new Date(),
    })
    task.concurrencyKey = task.nativeInheritedPermit ? undefined : concurrencyKey
    task.concurrencyGroup = concurrencyKey

    if (this.nativeLifecycle) await this.nativeLifecycle.save(task)

    if (task.retryNotification) {
      task.retryNotification = undefined
    }

    this.taskHistory.record(input.parentSessionId, {
      id: task.id,
      sessionID,
      agent: input.agent,
      description: input.description,
      status: "running",
      category: input.category,
      startedAt: task.startedAt,
    })
    this.startPolling()

    // Fire-and-forget prompt via promptAsync (no response body needed)
    // OpenCode prompt payload accepts model provider/model IDs and top-level variant only.
    // Temperature/topP and provider-specific options are applied through chat.params.
    if (input.model) {
      applySessionPromptParams(sessionID, input.model)
    }

    const promptBody = buildTaskPromptBody({
      kind: "launch",
      agent: input.agent,
      model: input.model,
      system: input.skillContent,
      prompt: input.prompt,
      includeTeamToolDenylist: input.teamRunId === undefined,
      userPermission: task.userPermission ?? input.userPermission,
    })
    const launchTools = promptBody.tools
    setSessionTools(sessionID, launchTools)

    log("[background-agent] Launching task:", { taskId: task.id, sessionID, agent: input.agent })
    registerDelegatedChildSessionBootstrap({
      sessionID,
      promptText: input.prompt,
      fallbackChain: input.fallbackChain,
      category: input.category,
      system: input.skillContent,
      tools: launchTools,
      modelFallbackControllerAccessor: this.modelFallbackControllerAccessor,
    })

    const toastManager = getTaskToastManager()
    if (toastManager) {
      toastManager.updateTask(task.id, "running")
    }

    log("[background-agent] Calling prompt (fire-and-forget) for launch with:", {
      sessionID,
      agent: input.agent,
      model: input.model,
      hasSkillContent: !!input.skillContent,
      promptLength: input.prompt.length,
    })

    if (this.nativeJobs) {
      if ((await this.nativeJobs.start(task, promptBody)) === "suspended") return
      this.observeNativeTask(task)
      invokeTmuxSessionCreatedCallback({
        callback: this.onSubagentSessionCreated,
        tmuxEnabled: this.tmuxEnabled,
        suppress: input.suppressTmuxSpawn === true,
        sessionID,
        parentID: input.parentSessionId,
        title: input.description,
        log,
      })
      return
    }

    promptWithRetryInDirectory(
      this.client,
      {
        path: { id: sessionID },
        body: promptBody,
      },
      childDirectory,
    ).catch(async (error) => {
      if (isInternalPromptFenced(sessionID)) return
      // Retry with fallback agent if the original agent was unregistered (e.g., after a model switch)
      if (isAgentNotFoundError(error) && input.agent !== FALLBACK_AGENT) {
        log("[background-agent] Agent not found, retrying with fallback agent", {
          original: input.agent,
          fallback: FALLBACK_AGENT,
          taskId: task.id,
        })
        try {
          const fallbackBody = buildFallbackBody(promptBody, FALLBACK_AGENT, {
            includeTeamToolDenylist: input.teamRunId === undefined,
          })
          const fallbackTools = fallbackBody.tools as Record<string, boolean>
          setSessionTools(sessionID, fallbackTools)
          updateSessionAgent(sessionID, FALLBACK_AGENT)
          registerDelegatedChildSessionBootstrap({
            sessionID,
            promptText: input.prompt,
            fallbackChain: input.fallbackChain,
            category: input.category,
            system: input.skillContent,
            tools: fallbackTools,
            modelFallbackControllerAccessor: this.modelFallbackControllerAccessor,
          })
          await promptWithRetryInDirectory(
            this.client,
            {
              path: { id: sessionID },
              body: fallbackBody,
            },
            childDirectory,
          )
          task.agent = FALLBACK_AGENT
          return
        } catch (retryError) {
          log("[background-agent] Fallback agent also failed:", retryError)
        }
      }

      log("[background-agent] promptAsync error:", error)
      const resolvedTask = this.resolveTaskAttemptBySession(sessionID)
      const existingTask = resolvedTask?.task
      if (resolvedTask && !resolvedTask.isCurrent) {
        log("[background-agent] Ignoring prompt error from stale attempt session", {
          sessionID,
          currentAttemptID: resolvedTask.task.currentAttemptID,
          attemptID: resolvedTask.attemptID,
        })
        return
      }
      if (existingTask) {
        const errorInfo = {
          name: extractErrorName(error),
          message: extractErrorMessage(error),
          statusCode: extractErrorStatusCode(error),
        }
        if (
          (await this.tryFallbackRetry(existingTask, errorInfo, "promptAsync.launch")) ||
          isInternalPromptFenced(sessionID)
        ) {
          return
        }

        const errorMessage = errorInfo.message ?? (error instanceof Error ? error.message : String(error))
        const terminalError =
          errorMessage.includes("agent.name") || errorMessage.includes("undefined") || isAgentNotFoundError(error)
            ? `Agent "${input.agent}" not found. Make sure the agent is registered in your opencode.json or provided by a plugin.`
            : errorMessage
        if (existingTask.currentAttemptID) {
          finalizeAttempt(existingTask, existingTask.currentAttemptID, "interrupt", terminalError)
        } else {
          existingTask.status = "interrupt"
          existingTask.error = terminalError
          existingTask.completedAt = new Date()
        }
        this.clearFallbackRetryResultsForTask(existingTask)
        if (existingTask.rootSessionId) {
          this.unregisterRootDescendant(existingTask.rootSessionId)
        }
        if (existingTask.concurrencyKey) {
          this.concurrencyManager.release(existingTask.concurrencyKey)
          existingTask.concurrencyKey = undefined
        }

        removeTaskToastTracking(existingTask.id)

        // Abort the session to prevent infinite polling hang
        // Awaited to prevent dangling promise during subagent teardown (Bun/WebKit SIGABRT)
        clearDelegatedChildSessionBootstrap(sessionID)
        await this.abortSessionWithLogging(sessionID, "launch error cleanup")

        this.markForNotification(existingTask)
        this.enqueueNotificationForParent(existingTask.parentSessionId, () =>
          this.notifyParentSession(existingTask),
        ).catch((err) => {
          log("[background-agent] Failed to notify on error:", err)
        })
      }
    })

    invokeTmuxSessionCreatedCallback({
      callback: this.onSubagentSessionCreated,
      tmuxEnabled: this.tmuxEnabled,
      suppress: input.suppressTmuxSpawn === true,
      sessionID,
      parentID: input.parentSessionId,
      title: input.description,
      log,
    })
  }

  getTask(id: string): BackgroundTask | undefined {
    return this.tasks.get(id) ?? this.completedTaskArchive.get(id) ?? getRegisteredBackgroundTask(id)
  }

  /** The stored record of a finished task that left memory, or that a restart did not adopt again. */
  async findFinishedTask(id: string): Promise<BackgroundTask | undefined> {
    return this.nativeLifecycle?.findFinished?.(id)
  }

  claimSyncContinuation(sessionID: string, parentSessionID: string): (() => void) | undefined {
    if (isInternalPromptFenced(sessionID)) throw new Error(`Session ${sessionID} is stopped`)
    assertTeamSessionCanContinue(sessionID)
    const task = this.findBySession(sessionID)
    if (!task) {
      return undefined
    }

    if (task.parentSessionId !== parentSessionID) {
      throw new Error(`Task ${task.id} belongs to a different parent session`)
    }
    if (!TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status)) {
      throw new Error(`Task ${task.id} is not terminal and cannot accept a sync continuation`)
    }
    if (this.activeSyncClaims.has(task.id)) {
      throw new Error(`Task ${task.id} already has an active sync continuation`)
    }

    const completionTimer = this.completionTimers.get(task.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(task.id)
    }

    const claim = Symbol(task.id)
    this.activeSyncClaims.set(task.id, claim)
    let released = false
    return () => {
      if (released) {
        return
      }
      released = true
      if (this.activeSyncClaims.get(task.id) !== claim) {
        return
      }

      this.activeSyncClaims.delete(task.id)
      if (this.tasks.get(task.id) === task && TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status)) {
        this.scheduleTaskRemoval(task.id)
      }
    }
  }

  getTasksSnapshot(): BackgroundTaskSnapshot[] {
    return toBackgroundTaskSnapshots(this.tasks.values())
  }

  getTasksByParentSession(sessionID: string): BackgroundTask[] {
    const taskIDs = this.tasksByParentSession.get(sessionID)
    if (!taskIDs) {
      const result: BackgroundTask[] = []
      for (const task of this.tasks.values()) {
        if (task.parentSessionId === sessionID) {
          result.push(task)
        }
      }
      return result
    }

    const tasks: BackgroundTask[] = []
    for (const taskID of taskIDs) {
      const task = this.tasks.get(taskID)
      if (task) {
        tasks.push(task)
      }
    }
    return tasks
  }

  /**
   * Return whether a session has direct child background tasks still in flight.
   *
   * Intentionally checks immediate children only, not all descendants. A
   * grandchild's completion wake is addressed to its immediate parent session,
   * never to this ancestor, so blocking on descendants would make the sync poll
   * loop wait for grandchildren it can never be woken for (returning a stale
   * pre-grandchild turn after the settle window, or hitting the sync timeout for
   * long-running descendants). When a deliverable genuinely depends on a
   * grandchild, the direct child stays running until that grandchild resolves, so
   * the immediate-child check already covers it; when the child fire-and-forgets
   * a grandchild, this session correctly does not wait for work it cannot consume.
   */
  hasActiveChildTasks(sessionID: string): boolean {
    return this.getTasksByParentSession(sessionID).some((t) => t.status === "running" || t.status === "pending")
  }

  /**
   * Return whether a parent-wake notification for this session is queued, scheduled,
   * mid-dispatch, or dispatched-but-not-yet-consumed. Lets a sync poll loop keep
   * waiting across the gap between "all children finished" and "the
   * notification-triggered turn started", instead of declaring the task complete
   * during that window. The in-flight check is essential: while a wake is being
   * dispatched the pending entry is already deleted and the dispatched entry is not
   * yet tracked, so the other three maps would all report false for several seconds.
   * The notification-preparation check covers the earlier window: a child is marked
   * terminal (so it no longer counts as active) before the completion path finishes
   * awaiting its session teardown and queues the wake, so without it the predicate
   * would report false between the status flip and the wake landing in the pending map.
   */
  hasPendingParentWake(sessionID: string): boolean {
    return this.hasUndeliveredParentWake(sessionID) || this.parentWakeNotifier.getDispatchedParentWakes().has(sessionID)
  }

  private hasUndeliveredParentWake(sessionID: string): boolean {
    return (
      this.parentWakeNotifier.hasNotificationPreparation(sessionID) ||
      this.parentWakeNotifier.getPendingParentWakes().has(sessionID) ||
      this.parentWakeNotifier.getPendingParentWakeTimers().has(sessionID) ||
      this.parentWakeNotifier.hasInFlightParentWakeDispatch(sessionID)
    )
  }

  private updateBackgroundTaskMarker(parentSessionID: string): void {
    const tasks = this.getTasksByParentSession(parentSessionID)
    const activeTasks = tasks.filter((t) => t.status === "running" || t.status === "pending")
    writeBackgroundTaskMarker({
      directory: this.directory,
      parentSessionID,
      activeTaskCount: activeTasks.length,
      hasUndeliveredParentWake: this.hasUndeliveredParentWake(parentSessionID),
    })
  }

  getAllDescendantTasks(sessionID: string): BackgroundTask[] {
    const result: BackgroundTask[] = []
    const directChildren = this.getTasksByParentSession(sessionID)

    for (const child of directChildren) {
      result.push(child)
      if (child.sessionId) {
        const descendants = this.getAllDescendantTasks(child.sessionId)
        result.push(...descendants)
      }
    }

    return result
  }

  findBySession(sessionID: string): BackgroundTask | undefined {
    for (const task of this.tasks.values()) {
      if (task.sessionId === sessionID) {
        return task
      }
      if (findAttemptBySession(task, sessionID)) {
        return task
      }
    }
    return undefined
  }

  /**
   * Marks a session as being polled by a run_in_background=false continuation so the
   * completion cleanup timer neither drops the task nor deletes the session underneath it.
   * The returned detach restarts the cleanup grace window once the waiter leaves.
   */
  attachSyncContinuation(sessionID: string): () => void {
    assertTeamSessionCanContinue(sessionID)
    this.syncAttachedSessions.add(sessionID)
    return () => {
      if (!this.syncAttachedSessions.delete(sessionID)) return
      const task = this.findBySession(sessionID)
      if (!task || !TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status)) return
      if (this.completionTimers.has(task.id)) return
      this.scheduleTaskRemoval(task.id)
    }
  }

  getFallbackRetryResult(sessionID: string): Promise<boolean> | undefined {
    return this.fallbackRetryResultsBySession.get(sessionID)?.promise
  }

  consumeFallbackRetryResult(sessionID: string): Promise<boolean> | undefined {
    const record = this.fallbackRetryResultsBySession.get(sessionID)
    if (!record) return undefined
    if (record.result !== undefined) {
      this.clearFallbackRetryResult(sessionID, record)
      return record.promise
    }
    void record.promise.finally(() => {
      this.clearFallbackRetryResult(sessionID, record)
    })
    return record.promise
  }

  async hasValidSessionOutput(sessionID: string): Promise<boolean> {
    return (await this.classifySessionOutput(sessionID)) === "ready"
  }

  private rememberFallbackRetryResult(sessionID: string | undefined, result: Promise<boolean>): void {
    if (!sessionID) return
    const task = this.findBySession(sessionID)
    if (!task) return
    const existing = this.fallbackRetryResultsBySession.get(sessionID)
    if (existing) {
      this.clearFallbackRetryResult(sessionID, existing)
    }
    const record: FallbackRetryResultRecord = {
      promise: result,
    }
    this.fallbackRetryResultsBySession.set(sessionID, record)
    void result.then(
      (retried) => {
        record.result = retried
        if (retried) {
          record.waitForOutputUntil = (task.fallbackDispatchedAt ?? Date.now()) + FALLBACK_RETRY_OUTPUT_SETTLE_MS
        } else {
          record.waitForOutputUntil = undefined
        }
        this.scheduleFallbackRetryResultCleanup(sessionID, record)
      },
      () => {
        record.waitForOutputUntil = undefined
        this.scheduleFallbackRetryResultCleanup(sessionID, record)
      },
    )
  }

  private shouldWaitForFallbackRetryOutput(task: BackgroundTask, source: string): boolean {
    const sessionID = task.sessionId
    if (!sessionID) return false
    const record = this.fallbackRetryResultsBySession.get(sessionID)
    if (!record || record.result === false) return false
    const waitForOutputUntil = record.waitForOutputUntil
    const now = Date.now()
    if (waitForOutputUntil === undefined || now >= waitForOutputUntil) return false
    log("[background-agent] Waiting for same-session fallback output before consuming another fallback:", {
      taskId: task.id,
      sessionID,
      source,
      retryResult: record.result,
      waitMs: waitForOutputUntil - now,
    })
    return true
  }

  private scheduleFallbackRetryResultCleanup(sessionID: string, record: FallbackRetryResultRecord): void {
    const retentionMs =
      record.result === true ? FALLBACK_RETRY_RESULT_SUCCESS_RETENTION_MS : FALLBACK_RETRY_RESULT_RETENTION_MS
    record.cleanupTimer = setTimeout(() => {
      this.clearFallbackRetryResult(sessionID, record)
    }, retentionMs)
  }

  private clearFallbackRetryResult(sessionID: string, record?: FallbackRetryResultRecord): void {
    const current = this.fallbackRetryResultsBySession.get(sessionID)
    if (!current || (record && current !== record)) return
    if (current.cleanupTimer) {
      clearTimeout(current.cleanupTimer)
    }
    this.fallbackRetryResultsBySession.delete(sessionID)
  }

  private clearFallbackRetryResultsForTask(task: BackgroundTask): void {
    if (task.sessionId) {
      this.clearFallbackRetryResult(task.sessionId)
    }
    for (const attempt of task.attempts ?? []) {
      if (attempt.sessionId) {
        this.clearFallbackRetryResult(attempt.sessionId)
      }
    }
  }

  private resolveTaskAttemptBySession(
    sessionID: string,
  ): { task: BackgroundTask; attemptID?: string; isCurrent: boolean } | undefined {
    const task = this.findBySession(sessionID)
    if (!task) {
      return undefined
    }

    const attempt = findAttemptBySession(task, sessionID)
    if (!attempt) {
      return {
        task,
        attemptID: undefined,
        isCurrent: task.sessionId === sessionID,
      }
    }

    return {
      task,
      attemptID: attempt.attemptId,
      isCurrent: task.currentAttemptID === attempt.attemptId,
    }
  }

  private getConcurrencyKeyFromInput(input: LaunchInput): string {
    return this.concurrencyManager.getConcurrencyKey(this.getRawConcurrencyKeyFromInput(input))
  }

  private getTaskQueueKey(task: BackgroundTask, rawKey: string): string {
    const key = this.concurrencyManager.getConcurrencyKey(rawKey)
    return task.nativeInheritedPermit ? `${key}:inherited:${task.id}` : key
  }

  private getRawConcurrencyKeyFromInput(input: LaunchInput): string {
    const modelKey = input.model ? `${input.model.providerID}/${input.model.modelID}` : input.agent

    return modelKey
  }

  private getRawConcurrencyKeyFromTask(task: Pick<BackgroundTask, "model" | "agent">): string {
    return task.model ? `${task.model.providerID}/${task.model.modelID}` : task.agent
  }

  /**
   * Track a task created elsewhere (e.g., from task) for notification tracking.
   * This allows tasks created by other tools to receive the same toast/prompt notifications.
   */
  async trackTask(input: {
    lifecycleTask?: BackgroundTask
    taskId: string
    sessionId: string
    parentSessionId: string
    description: string
    agent?: string
    parentAgent?: string
    concurrencyKey?: string
  }): Promise<BackgroundTask> {
    const existingTask = this.tasks.get(input.taskId)
    if (existingTask) {
      if (input.lifecycleTask?.decisionId) {
        existingTask.decisionId = input.lifecycleTask.decisionId
        existingTask.attempts = input.lifecycleTask.attempts
        existingTask.currentAttemptID = input.lifecycleTask.currentAttemptID
        existingTask.model = input.lifecycleTask.model
      }
      // P2 fix: Clean up old parent's pending set BEFORE changing parent
      // Otherwise cleanupPendingByParent would use the new parent ID
      const parentChanged = input.parentSessionId !== existingTask.parentSessionId
      if (parentChanged) {
        this.cleanupPendingByParent(existingTask) // Clean from OLD parent
        this.updateTaskParent(existingTask, input.parentSessionId)
      }
      if (input.parentAgent !== undefined) {
        existingTask.parentAgent = input.parentAgent
      }
      if (!existingTask.concurrencyGroup) {
        existingTask.concurrencyGroup = input.concurrencyKey ?? existingTask.agent
      }

      if (existingTask.sessionId) {
        subagentSessions.add(existingTask.sessionId)
      }
      this.startPolling()

      // Track for batched notifications if task is pending or running
      if (existingTask.status === "pending" || existingTask.status === "running") {
        const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set()
        pending.add(existingTask.id)
        this.pendingByParent.set(input.parentSessionId, pending)
      } else if (!parentChanged) {
        // Only clean up if parent didn't change (already cleaned above if it did)
        this.cleanupPendingByParent(existingTask)
      }

      log("[background-agent] External task already registered:", {
        taskId: existingTask.id,
        sessionID: existingTask.sessionId,
        status: existingTask.status,
      })

      if (this.nativeLifecycle) await this.nativeLifecycle.save(existingTask)

      return existingTask
    }

    const concurrencyGroup = input.concurrencyKey ?? input.agent ?? "task"

    // Acquire concurrency slot if a key is provided
    if (input.concurrencyKey) {
      await this.concurrencyManager.acquire(input.concurrencyKey)
    }

    const task: BackgroundTask = {
      id: input.taskId,
      decisionId: input.lifecycleTask?.decisionId,
      attempts: input.lifecycleTask?.attempts,
      currentAttemptID: input.lifecycleTask?.currentAttemptID,
      model: input.lifecycleTask?.model,
      sessionId: input.sessionId,
      parentSessionId: input.parentSessionId,
      parentMessageId: "",
      description: input.description,
      prompt: "",
      agent: input.agent || "task",
      status: "running",
      startedAt: new Date(),
      progress: {
        toolCalls: 0,
        lastUpdate: new Date(),
      },
      parentAgent: input.parentAgent,
      concurrencyKey: input.concurrencyKey,
      concurrencyGroup,
    }

    this.addTask(task)
    subagentSessions.add(input.sessionId)
    this.startPolling()
    this.taskHistory.record(input.parentSessionId, {
      id: task.id,
      sessionID: input.sessionId,
      agent: input.agent || "task",
      description: input.description,
      status: "running",
      startedAt: task.startedAt,
    })

    if (input.parentSessionId) {
      const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set()
      pending.add(task.id)
      this.pendingByParent.set(input.parentSessionId, pending)
    }

    log("[background-agent] Registered external task:", { taskId: task.id, sessionID: input.sessionId })

    if (this.nativeLifecycle) await this.nativeLifecycle.save(task)

    return task
  }

  /**
   * Take over a sync child whose parent-side poll budget ran out while the child still works.
   * A poll timeout never aborts the child; from here the manager polls it and sends the normal
   * terminal notification to the parent under the returned background task ID.
   */
  async adoptTimedOutSyncSession(input: {
    lifecycleTask?: BackgroundTask
    sessionId: string
    parentSessionId: string
    description: string
    agent?: string
    parentAgent?: string
  }): Promise<BackgroundTask> {
    const existingTask = this.findBySession(input.sessionId)
    if (!existingTask) {
      return this.trackTask({ ...input, taskId: input.lifecycleTask?.id ?? `bg_${crypto.randomUUID().slice(0, 8)}` })
    }
    if (existingTask.parentSessionId !== input.parentSessionId) {
      throw new Error(`Task ${existingTask.id} belongs to a different parent session`)
    }
    if (TERMINAL_BACKGROUND_TASK_STATUSES.has(existingTask.status)) {
      const completionTimer = this.completionTimers.get(existingTask.id)
      if (completionTimer) {
        clearTimeout(completionTimer)
        this.completionTimers.delete(existingTask.id)
      }
      existingTask.status = "running"
      existingTask.completedAt = undefined
      existingTask.error = undefined
      existingTask.startedAt = new Date()
      existingTask.progress = {
        ...existingTask.progress,
        toolCalls: existingTask.progress?.toolCalls ?? 0,
        lastUpdate: new Date(),
      }
    }
    return this.trackTask({ ...input, taskId: existingTask.id })
  }

  /**
   * Re-register a retained task after manager replacement, keeping its background task ID.
   * Running children resume polling without another prompt; completed records keep the
   * removal timer used by retained-session continuation recovery.
   */
  adoptRetainedTask(task: BackgroundTask): void {
    if (this.tasks.has(task.id) || (task.sessionId !== undefined && this.findBySession(task.sessionId))) {
      throw new Error(`Task ${task.id} is already tracked`)
    }
    const restoredAttempt = task.attempts?.find((attempt) => attempt.attemptId === task.currentAttemptID)
    if (task.decisionId && restoredAttempt && !restoredAttempt.lifecycleCompleted)
      restoredAttempt.lifecycleDetached = true
    this.addTask(task)
    if (this.nativeLifecycle && task.status === "pending" && (!task.sessionId || task.nativeAdmissionID)) {
      const input: LaunchInput = { ...task }
      const rawConcurrencyKey = this.getRawConcurrencyKeyFromInput(input)
      const key = this.getTaskQueueKey(task, rawConcurrencyKey)
      const queue = this.queuesByKey.get(key) ?? []
      queue.push({ task, input, attemptID: ensureCurrentAttempt(task, task.model).attemptId, rawConcurrencyKey })
      this.queuesByKey.set(key, queue)
      if (task.rootSessionId) this.registerRootDescendant(task.rootSessionId)
      this.markPreStartDescendantReservation(task)
      const pending = this.pendingByParent.get(task.parentSessionId) ?? new Set<string>()
      pending.add(task.id)
      this.pendingByParent.set(task.parentSessionId, pending)
      this.updateBackgroundTaskMarker(task.parentSessionId)
      void this.processKey(key)
      return
    }
    if (task.status === "running" && task.sessionId) {
      const key = this.getRawConcurrencyKeyFromTask(task)
      if (!task.nativeAdmissionID) this.concurrencyManager.restore(key)
      task.concurrencyKey = this.concurrencyManager.getConcurrencyKey(key)
      subagentSessions.add(task.sessionId)
      delegatedTaskSessions.add(task.sessionId)
      setSessionAgent(task.sessionId, task.agent)
      if (task.category) SessionCategoryRegistry.register(task.sessionId, task.category)
      if (this.nativeLifecycle) {
        const body = buildTaskPromptBody({
          kind: "launch",
          agent: task.agent,
          model: task.model,
          prompt: task.prompt,
          system: task.skillContent,
          includeTeamToolDenylist: task.teamRunId === undefined,
          userPermission: task.userPermission,
        })
        setSessionTools(task.sessionId, body.tools)
        if (task.model) applySessionPromptParams(task.sessionId, task.model)
        registerDelegatedChildSessionBootstrap({
          sessionID: task.sessionId,
          promptText: task.prompt,
          fallbackChain: task.fallbackChain,
          namedModelPlan: task.nativeMetadata?.namedModelPlan === true ? true : undefined,
          category: task.category,
          system: task.skillContent,
          tools: body.tools,
          modelFallbackControllerAccessor: this.modelFallbackControllerAccessor,
        })
      }
      if (task.rootSessionId) this.registerRootDescendant(task.rootSessionId)
      const pending = this.pendingByParent.get(task.parentSessionId) ?? new Set<string>()
      pending.add(task.id)
      this.pendingByParent.set(task.parentSessionId, pending)
      this.updateBackgroundTaskMarker(task.parentSessionId)
      this.startPolling()
    } else if (!task.teamRunId) {
      this.scheduleTaskRemoval(task.id)
    }
  }

  /** A finished team member stays in the archive after a restart until something needs its task again. */
  async findOrAdoptMember(sessionID: string, parentSessionID: string): Promise<BackgroundTask | undefined> {
    const tracked = this.findBySession(sessionID)
    if (tracked) return tracked
    const retained = await this.nativeLifecycle?.findRetainedTask?.(sessionID, parentSessionID)
    const adopted = this.findBySession(sessionID)
    if (adopted || !retained || retained.status === "running" || retained.status === "pending") return adopted
    this.adoptRetainedTask(retained)
    return retained
  }

  async completeNativeTask(sessionID: string): Promise<void> {
    const task = this.findBySession(sessionID)
    if (task?.nativeAdmissionID) return
    if (!this.nativeLifecycle || !task || this.hasActiveChildTasks(sessionID)) return
    await this.tryCompleteTask(task, "v2.idle")
  }

  async notifyNativeTask(taskID: string): Promise<void> {
    const task = this.getTask(taskID)
    if (!this.nativeLifecycle || !task) return
    await this.notifyParentSession(task)
  }

  /** `settled` tasks finished too long ago to track again; the host may still owe their parents a report. */
  async restoreNativeJobs(settled: readonly BackgroundTask[] = []): Promise<void> {
    if (!this.nativeJobs) return
    try {
      await this.nativeJobs.restore([...this.tasks.values()], async (states) => {
        const occupied = new Set<string>()
        for (const [key, queue] of this.queuesByKey)
          this.queuesByKey.set(
            key,
            queue.filter((item) => !item.task.nativeAdmissionID),
          )
        for (const { task, receipt } of states) {
          task.concurrencyKey = undefined
          if (receipt.run && (receipt.status === "running" || receipt.status === "accepted")) {
            if (!this.tasks.has(task.id)) this.adoptRetainedTask(task)
            const runKey = `${receipt.run.childSessionID}:${receipt.run.generation}`
            if (occupied.has(runKey)) continue
            occupied.add(runKey)
            const key = this.getRawConcurrencyKeyFromTask(task)
            if (!task.nativeInheritedPermit) {
              this.concurrencyManager.restore(key)
              task.concurrencyKey = this.concurrencyManager.getConcurrencyKey(key)
            }
          }
          if (!receipt.run && task.status === "error") {
            if (task.currentAttemptID) finalizeAttempt(task, task.currentAttemptID, "error", task.error)
            this.cleanupPendingByParent(task)
            this.updateBackgroundTaskMarker(task.parentSessionId)
            await this.nativeLifecycle?.save(task).catch((error: unknown) => {
              this.logger("[background-agent] Failed to persist native recovery outcome", { taskID: task.id, error })
            })
          }
          if (task.status !== "pending") continue
          const input: LaunchInput = { ...task, onSessionCreated: undefined, suppressTmuxSpawn: true }
          const rawConcurrencyKey = this.getRawConcurrencyKeyFromInput(input)
          const key = this.getTaskQueueKey(task, rawConcurrencyKey)
          const queue = this.queuesByKey.get(key) ?? []
          queue.push({ task, input, attemptID: ensureCurrentAttempt(task, task.model).attemptId, rawConcurrencyKey })
          this.queuesByKey.set(key, queue)
          this.markPreStartDescendantReservation(task)
        }
      }, settled)
      for (const task of this.tasks.values()) {
        if (task.nativeRun && task.status === "running") this.observeNativeTask(task)
      }
    } finally {
      this.nativeRestoring = false
      if (
        !this.shutdownTriggered &&
        !(
          "isStopped" in this.nativeJobs &&
          typeof this.nativeJobs.isStopped === "function" &&
          this.nativeJobs.isStopped()
        )
      ) {
        for (const key of this.queuesByKey.keys()) void this.processKey(key)
      }
    }
  }

  private async cancelInterruptedForegroundTask(taskID: string): Promise<void> {
    const task = this.getTask(taskID)
    // A child that never started has no transcript to continue.
    const started = task?.status === "running" && task.sessionId !== undefined
    const cancelled = await this.cancelTask(taskID, { source: "native-sync-interrupt", skipNotification: true })
    if (!cancelled || !task || !started) return
    try {
      await this.nativeJobs?.noteForegroundInterrupted?.(task)
    } catch (error) {
      log("[background-agent] Failed to note the interrupted foreground task for its parent", {
        taskID,
        error: String(error),
      })
    }
  }

  async waitForNativeTask(taskID: string, signal: AbortSignal): Promise<BackgroundTask> {
    const task = this.getTask(taskID)
    if (!task) throw new Error(`Task not found: ${taskID}`)
    if (signal.aborted) {
      await this.cancelInterruptedForegroundTask(taskID)
      signal.throwIfAborted()
    }
    if ((task.status === "pending" || task.status === "running") && !this.nativeSettlements.has(taskID)) {
      const started = Promise.withResolvers<void>()
      const listeners = this.nativeStartWaiters.get(taskID) ?? new Set<() => void>()
      listeners.add(started.resolve)
      this.nativeStartWaiters.set(taskID, listeners)
      const abort = () => {
        void this.cancelInterruptedForegroundTask(taskID).then(() => started.reject(signal.reason), started.reject)
      }
      signal.addEventListener("abort", abort, { once: true })
      try {
        signal.throwIfAborted()
        await started.promise
      } finally {
        signal.removeEventListener("abort", abort)
        listeners.delete(started.resolve)
      }
    }
    const interrupted = Promise.withResolvers<void>()
    const abort = () => {
      void this.cancelInterruptedForegroundTask(taskID).then(
        () => interrupted.reject(signal.reason),
        interrupted.reject,
      )
    }
    signal.addEventListener("abort", abort, { once: true })
    // The settlement comes from the background observer; this wait only tells the host that the parent's tool call
    // waits for the child, so a drain before a server restart does not hold every session on this call.
    const caller = new AbortController()
    void this.nativeJobs?.wait(task, { caller: task.parentSessionId, signal: caller.signal }).catch(() => undefined)
    try {
      signal.throwIfAborted()
      await Promise.race([this.nativeSettlements.get(taskID), interrupted.promise])
      signal.throwIfAborted()
      return task
    } finally {
      caller.abort()
      signal.removeEventListener("abort", abort)
    }
  }

  private observeNativeTask(task: BackgroundTask): void {
    const jobs = this.nativeJobs
    if (!jobs || !task.nativeRun) return
    const generation = task.nativeRun.generation
    const settlement = jobs.wait({ ...task }).then(async (receipt: NativeSubagentReceipt) => {
      const steering = this.nativeSteers.get(task.id)?.promise
      if (steering) await Promise.allSettled([steering])
      if (this.shutdownTriggered || task.nativeRun?.generation !== generation || task.status !== "running") return
      switch (receipt.status) {
        case "completed":
        case "error":
        case "cancelled":
          const contentFilterHandoff = task.sessionId
            ? nativeRecoveryState.contentFilterHandoffs.get(task.sessionId)
            : undefined
          task.result = contentFilterHandoff
            ? `Model handoff: ${contentFilterHandoff.from} -> ${contentFilterHandoff.to} (provider.content-filter)\n\n${receipt.output ?? ""}`
            : receipt.output
          task.producingModel =
            receipt.status === "completed" && receipt.outputModel
              ? `${receipt.outputModel.providerID}/${receipt.outputModel.id}`
              : undefined
          if (task.currentAttemptID)
            finalizeAttempt(
              task,
              task.currentAttemptID,
              receipt.status,
              receipt.error,
              task.decisionId ? captureTaskTerminalEvidence(task.sessionId, this.client) : undefined,
            )
          else {
            task.status = receipt.status
            task.completedAt = new Date()
            task.error = receipt.error
          }
          if (task.concurrencyKey) this.concurrencyManager.release(task.concurrencyKey)
          task.concurrencyKey = undefined
          if (task.rootSessionId) this.unregisterRootDescendant(task.rootSessionId)
          this.cleanupPendingByParent(task)
          removeTaskToastTracking(task.id)
          this.updateBackgroundTaskMarker(task.parentSessionId)
          this.recordTerminalOutcome(task)
          await this.nativeLifecycle?.save(task)
          if (!task.teamRunId) this.scheduleTaskRemoval(task.id)
          return
        case "authorizing":
        case "prepared":
        case "accepted":
        case "running":
          throw new Error(`Native wait returned a nonterminal receipt: ${receipt.status}`)
      }
    })
    this.nativeSettlements.set(task.id, settlement)
    void settlement.catch((error: unknown) =>
      this.logger("[background-agent] Native task settlement failed", { taskID: task.id, error }),
    )
    for (const resolve of this.nativeStartWaiters.get(task.id) ?? []) resolve()
    this.nativeStartWaiters.delete(task.id)
  }

  async tryResumeNativeTeamMailbox(input: ResumeInput, onOwnershipConflict?: () => void): Promise<boolean> {
    if (!this.canResumeNativeTeamMailbox(input.sessionId)) return false

    try {
      const resumed = await this.resume(input, onOwnershipConflict)
      // Preparation may return a run reference; only observation follows a successful start.
      return resumed.nativePromptID === input.nativePromptID && this.nativeSettlements.has(resumed.id)
    } catch (error) {
      if (!onOwnershipConflict || !diagnoseNativeAdmissionConflict(error)) throw error
      onOwnershipConflict()
      return false
    }
  }

  canResumeNativeTeamMailbox(sessionId: string): boolean {
    const task = this.findBySession(sessionId)
    return !!task && !this.shutdownTriggered && !this.nativeRestoring && task.status !== "pending" &&
      !this.resumesAwaitingAdmission.has(task.id) && !this.activeSyncClaims.has(task.id) &&
      !this.nativeSteers.has(task.id) && !(task.status === "running" && (!task.nativeRun || task.nativeCompletion === "parent"))
  }

  async resume(input: ResumeInput, onNativeOwnershipConflict?: () => void): Promise<BackgroundTask> {
    if (isInternalPromptFenced(input.sessionId)) throw new Error(`Session ${input.sessionId} is stopped`)
    assertTeamSessionCanContinue(input.sessionId)
    const existingTask = this.findBySession(input.sessionId)
    if (!existingTask) {
      throw new Error(`Task not found for session: ${input.sessionId}`)
    }

    if (!existingTask.sessionId) {
      throw new Error(`Task has no sessionID: ${existingTask.id}`)
    }

    // Restored cancellations outlive the process-local prompt fence.
    if (this.nativeJobs && existingTask.nativeAdmissionID && existingTask.status === "cancelled") {
      if (existingTask.parentSessionId === input.parentSessionId && isOwnerCancelledAttempt(existingTask)) {
        await this.nativeJobs.recover?.(input.sessionId, input.parentSessionId, existingTask)
      }
      throw new Error(MISSING_RETAINED_TASK_ERROR)
    }

    if (this.activeSyncClaims.has(existingTask.id)) {
      throw new Error(`Task ${existingTask.id} already has an active sync continuation`)
    }

    if (
      this.nativeJobs &&
      input.nativeInvocation?.kind === "tool" &&
      existingTask.nativeAdmissionID &&
      existingTask.nativeRun &&
      existingTask.status !== "pending"
    ) {
      const previous = existingTask.nativeInvocation
      if (
        existingTask.nativeContinued &&
        previous?.kind === "tool" &&
        previous.agent === input.nativeInvocation.agent &&
        previous.messageID === input.nativeInvocation.messageID &&
        previous.toolCallID === input.nativeInvocation.toolCallID &&
        existingTask.parentSessionId === input.parentSessionId
      ) {
        await this.nativeJobs.reconcileAdmission(existingTask)
        return existingTask
      }
      const key = JSON.stringify([
        input.parentSessionId,
        input.nativeInvocation,
        input.prompt,
        input.system,
        input.skills,
        input.nativePrompt,
        input.nativeMetadata,
        input.nativeCompletion,
        input.nativeMode,
        input.nativeCompletionGroup,
      ])
      const active = this.nativeSteers.get(existingTask.id)
      if (active) {
        if (active.key !== key) throw new Error(`Task ${existingTask.id} already has a continuation being admitted`)
        if (active.result) return active.result
        throw new Error(`Task ${existingTask.id} already has a continuation being admitted`)
      }
      if (this.resumesAwaitingAdmission.has(existingTask.id))
        throw new Error(`Task ${existingTask.id} is already being resumed`)
      const jobs = this.nativeJobs
      const wasRunning = existingTask.status === "running"
      const admission = jobs.steer(existingTask, input)
      const promise = admission.then(
        () => {},
        () => {},
      )
      const result = (async () => {
        try {
          const outcome = await admission
          if (outcome.kind === "joined-existing-run") return existingTask
        } finally {
          this.nativeSteers.delete(existingTask.id)
        }
        this.resumesAwaitingAdmission.add(existingTask.id)
        try {
          await this.nativeSettlements.get(existingTask.id)
          if (wasRunning && existingTask.status === "cancelled")
            throw new Error(`Task ${existingTask.id} was cancelled`)
          return await this.queueNativeResume(existingTask, input)
        } finally {
          this.resumesAwaitingAdmission.delete(existingTask.id)
        }
      })()
      this.nativeSteers.set(existingTask.id, { key, promise, result })
      return result
    }

    if (existingTask.status === "running") {
      if (this.nativeJobs && input.nativeInvocation?.kind === "team") {
        const jobs = this.nativeJobs
        const steering = (async () => {
          const prepared = { ...existingTask, skills: input.skills ?? [] }
          await jobs.prepare(prepared, input, getMaxSubagentDepth(this.config))
          const outcome = await jobs.start(
            prepared,
            buildTaskPromptBody({
              kind: "resume",
              agent: existingTask.agent,
              model: existingTask.model,
              prompt: input.prompt,
              system: existingTask.skillContent,
              includeTeamToolDenylist: false,
              userPermission: existingTask.userPermission,
            }),
          )
          if (outcome !== "started" || existingTask.status !== "running") return
          existingTask.nativeAdmissionID = prepared.nativeAdmissionID
          existingTask.nativePromptID = prepared.nativePromptID
          existingTask.nativeInvocation = prepared.nativeInvocation
          existingTask.skills = prepared.skills
          existingTask.nativeAcceptedSkillsAdmissionID = prepared.nativeAcceptedSkillsAdmissionID
          existingTask.nativeSkillActivationIDs = prepared.nativeSkillActivationIDs
          existingTask.nativeSkillSelections = prepared.nativeSkillSelections
          const changedGeneration = existingTask.nativeRun?.generation !== prepared.nativeRun?.generation
          existingTask.nativeRun = prepared.nativeRun
          if (changedGeneration) this.observeNativeTask(existingTask)
        })()
        this.nativeSteers.set(existingTask.id, { key: "team", promise: steering })
        try {
          await steering
        } finally {
          this.nativeSteers.delete(existingTask.id)
        }
        return existingTask
      }
      throw new Error(
        `Task ${existingTask.id} is currently running and cannot accept a continuation prompt. ` +
          "Wait for it to complete before resuming it with task_id.",
      )
    }

    if (existingTask.status === "pending" && (existingTask.pendingResume || this.nativeJobs)) {
      throw new Error(
        `Task ${existingTask.id} already has a continuation queued for admission and cannot accept another one. ` +
          "Wait for it to start and complete before resuming it with task_id.",
      )
    }

    if (this.resumesAwaitingAdmission.has(existingTask.id)) {
      throw new Error(
        `Task ${existingTask.id} is already being resumed and cannot accept another continuation. ` +
          "Wait for it to complete before resuming it with task_id.",
      )
    }

    if (this.nativeJobs) return this.queueNativeResume(existingTask, input, onNativeOwnershipConflict)

    const resumeSnapshot = this.captureResumeTaskSnapshot(existingTask, input.parentSessionId)
    const completionTimer = this.completionTimers.get(existingTask.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(existingTask.id)
    }

    // Re-acquire concurrency using the persisted concurrency group
    const concurrencyKey = this.concurrencyManager.getConcurrencyKey(
      existingTask.concurrencyGroup ?? existingTask.agent,
    )
    if (this.concurrencyManager.tryAcquire(concurrencyKey)) {
      // Reserve the task before yielding: a concurrent resume in the same turn must be refused, not queued behind this one.
      this.resumesAwaitingAdmission.add(existingTask.id)
      try {
        // Yield one turn so a same-turn second resume observes the reservation before this task flips to running.
        await Promise.resolve()
        return await this.startResumedTask(existingTask, input, resumeSnapshot, concurrencyKey)
      } finally {
        this.resumesAwaitingAdmission.delete(existingTask.id)
      }
    }
    const admission = this.concurrencyManager.acquire(concurrencyKey, existingTask.id)
    const resumeToken = {}
    existingTask.pendingResume = resumeToken
    existingTask.status = "pending"
    existingTask.queuedAt = new Date()
    existingTask.completedAt = undefined
    existingTask.error = undefined
    this.updateTaskParent(existingTask, input.parentSessionId)
    existingTask.parentMessageId = input.parentMessageId
    existingTask.parentModel = input.parentModel
    existingTask.parentAgent = input.parentAgent
    if (input.parentTools) existingTask.parentTools = input.parentTools
    if (input.parentSessionId) {
      const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set<string>()
      pending.add(existingTask.id)
      this.pendingByParent.set(input.parentSessionId, pending)
    }
    this.taskHistory.record(input.parentSessionId, {
      id: existingTask.id,
      sessionID: existingTask.sessionId,
      agent: existingTask.agent,
      description: existingTask.description,
      status: "pending",
      category: existingTask.category,
    })
    getTaskToastManager()?.addTask({
      id: existingTask.id,
      description: existingTask.description,
      agent: existingTask.agent,
      isBackground: true,
      status: "queued",
    })
    this.updateBackgroundTaskMarker(existingTask.parentSessionId)
    admission
      .then(async () => {
        if (this.shutdownTriggered || existingTask.status !== "pending" || existingTask.pendingResume !== resumeToken) {
          this.concurrencyManager.release(concurrencyKey)
          return
        }
        await this.startResumedTask(existingTask, input, resumeSnapshot, concurrencyKey)
      })
      .catch((error: unknown) => {
        this.logger("[background-agent] Queued resume was not admitted:", {
          taskId: existingTask.id,
          error: error instanceof Error ? error.message : String(error),
        })
        if (this.shutdownTriggered || existingTask.status !== "pending" || existingTask.pendingResume !== resumeToken)
          return
        existingTask.pendingResume = undefined
        this.restoreTaskAfterSkippedResume(existingTask, resumeSnapshot, "unavailable")
      })
    return existingTask
  }

  private async queueNativeResume(
    task: BackgroundTask,
    input: ResumeInput,
    onNativeOwnershipConflict?: () => void,
  ): Promise<BackgroundTask> {
    const jobs = this.nativeJobs
    if (!jobs || !task.sessionId) throw new Error("Native continuation has no execution owner")
    this.resumesAwaitingAdmission.add(task.id)
    try {
      const prepared: BackgroundTask = {
        ...task,
        nativeContinued: true,
        prompt: input.prompt,
        skillContent: input.system ?? task.skillContent,
        nativePrompt: input.nativePrompt,
        nativeMetadata: input.nativeMetadata,
        nativeInheritedPermit: input.nativeInheritedPermit ?? false,
        skills: input.skills ?? [],
        nativeCompletionGroup: input.nativeCompletionGroup,
        nativeCompletion: input.nativeCompletion ?? task.nativeCompletion,
        nativeMode: input.nativeMode ?? task.nativeMode,
        parentMessageId: input.parentMessageId,
        onSessionCreated: undefined,
        parentAgent: input.parentAgent,
        parentModel: input.parentModel,
        queuedAt: new Date(),
        result: undefined,
      }
      const attempt = startAttempt(prepared, task.model, "continuation")
      prepared.sessionId = task.sessionId
      try {
        await jobs.prepare(prepared, input, getMaxSubagentDepth(this.config))
        await this.nativeLifecycle?.save(prepared)
      } catch (error) {
        finalizeAttempt(prepared, attempt.attemptId, "error", error instanceof Error ? error.message : String(error))
        if (prepared.nativeAdmissionID !== task.nativeAdmissionID) {
          await jobs.cancel(prepared)
          await this.nativeLifecycle?.save(task)
        }
        throw error
      }
      const timer = this.completionTimers.get(task.id)
      if (timer) {
        clearTimeout(timer)
        this.completionTimers.delete(task.id)
      }
      Object.assign(task, prepared)
      this.nativeSettlements.delete(task.id)
      const launchInput: LaunchInput = { ...task, suppressTmuxSpawn: true }
      const rawConcurrencyKey = this.getRawConcurrencyKeyFromInput(launchInput)
      const key = this.getTaskQueueKey(task, rawConcurrencyKey)
      const queue = this.queuesByKey.get(key) ?? []
      queue.push({ task, input: launchInput, attemptID: attempt.attemptId, rawConcurrencyKey, onNativeOwnershipConflict })
      this.queuesByKey.set(key, queue)
      if (task.rootSessionId) this.registerRootDescendant(task.rootSessionId)
      this.markPreStartDescendantReservation(task)
      const pending = this.pendingByParent.get(task.parentSessionId) ?? new Set<string>()
      pending.add(task.id)
      this.pendingByParent.set(task.parentSessionId, pending)
      void this.processKey(key)
      return task
    } finally {
      this.resumesAwaitingAdmission.delete(task.id)
    }
  }

  private async startResumedTask(
    existingTask: BackgroundTask,
    input: ResumeInput,
    resumeSnapshot: ResumeTaskSnapshot,
    concurrencyKey: string,
  ): Promise<BackgroundTask> {
    if (this.shutdownTriggered || isInternalPromptFenced(input.sessionId)) {
      this.concurrencyManager.release(concurrencyKey)
      return existingTask
    }
    // The team may have removed this member while the resume waited for a slot.
    try {
      assertTeamSessionCanContinue(input.sessionId)
    } catch (error) {
      this.concurrencyManager.release(concurrencyKey)
      throw error
    }
    if (!existingTask.sessionId) throw new Error(`Task has no sessionID: ${existingTask.id}`)
    existingTask.pendingResume = undefined
    if (existingTask.decisionId) {
      const continuation = startAttempt(existingTask, existingTask.model, "continuation")
      bindAttemptSession(existingTask, continuation.attemptId, input.sessionId, existingTask.model)
    }
    existingTask.originalPrompt ??= existingTask.prompt
    existingTask.prompt = input.prompt
    existingTask.concurrencyKey = concurrencyKey
    existingTask.concurrencyGroup = concurrencyKey
    existingTask.status = "running"
    existingTask.completedAt = undefined
    existingTask.error = undefined
    existingTask.parentMessageId = input.parentMessageId
    existingTask.parentModel = input.parentModel
    existingTask.parentAgent = input.parentAgent
    if (input.parentTools) {
      existingTask.parentTools = input.parentTools
    }
    existingTask.prompt = input.prompt
    existingTask.skillContent = input.system
    // Reset startedAt on resume to prevent immediate completion
    // The MIN_IDLE_TIME_MS check uses startedAt, so resumed tasks need fresh timing
    existingTask.startedAt = new Date()
    existingTask.runOutputSince = existingTask.startedAt.getTime()
    this.taskHistory.record(input.parentSessionId, {
      id: existingTask.id,
      sessionID: existingTask.sessionId,
      agent: existingTask.agent,
      description: existingTask.description,
      status: "running",
      category: existingTask.category,
      startedAt: existingTask.startedAt,
    })

    existingTask.progress = {
      toolCalls: existingTask.progress?.toolCalls ?? 0,
      toolCallWindow: existingTask.progress?.toolCallWindow,
      countedToolPartIDs: existingTask.progress?.countedToolPartIDs,
      lastUpdate: new Date(),
    }

    this.startPolling()
    if (existingTask.sessionId) {
      subagentSessions.add(existingTask.sessionId)
    }

    if (input.parentSessionId) {
      const pending = this.pendingByParent.get(input.parentSessionId) ?? new Set()
      pending.add(existingTask.id)
      this.pendingByParent.set(input.parentSessionId, pending)
    }

    const toastManager = getTaskToastManager()
    if (toastManager) {
      toastManager.addTask({
        id: existingTask.id,
        description: existingTask.description,
        agent: existingTask.agent,
        isBackground: true,
      })
    }

    log("[background-agent] Resuming task:", { taskId: existingTask.id, sessionID: existingTask.sessionId })

    log("[background-agent] Resuming task - calling prompt (fire-and-forget) with:", {
      sessionID: existingTask.sessionId,
      agent: existingTask.agent,
      model: existingTask.model,
      promptLength: input.prompt.length,
    })

    // Await promptAsync gate acknowledgment; model execution remains asynchronous.
    if (existingTask.model) {
      applySessionPromptParams(existingTask.sessionId!, existingTask.model)
    }

    const resumePromptBody = buildTaskPromptBody({
      kind: "resume",
      agent: existingTask.agent,
      model: existingTask.model,
      prompt: input.prompt,
      system: input.system,
      includeTeamToolDenylist: existingTask.teamRunId === undefined,
      userPermission: existingTask.userPermission,
    })
    setSessionTools(existingTask.sessionId!, resumePromptBody.tools)

    if (this.nativeLifecycle) await this.nativeLifecycle.save(existingTask)

    await dispatchInternalPrompt({
      mode: "async",
      client: this.client,
      sessionID: existingTask.sessionId,
      source: "background-agent-resume",
      settleMs: 0,
      queueBehavior: "defer",
      input: {
        path: { id: existingTask.sessionId },
        body: resumePromptBody,
        query: { directory: existingTask.cwd ?? this.directory },
      },
    })
      .then((promptResult) => {
        if (isInternalPromptFenced(input.sessionId)) return
        if (promptResult.status === "failed") {
          if (isAmbiguousPostDispatchPromptFailure(promptResult)) {
            log(
              "[background-agent] resume prompt may have been accepted before ambiguous failure; continuing to poll",
              {
                taskId: existingTask.id,
                sessionID: existingTask.sessionId,
                error: promptResult.error instanceof Error ? promptResult.error.message : String(promptResult.error),
              },
            )
            return
          }
          throw promptResult.error
        }
        if (promptResult.status === "queued") {
          log("[background-agent] resume prompt queued by prompt dispatcher:", {
            taskId: existingTask.id,
            sessionID: existingTask.sessionId,
            queuedBy: promptResult.queuedBy,
          })
          return
        }
        if (promptResult.status !== "dispatched") {
          log("[background-agent] resume prompt skipped by promptAsync gate:", {
            taskId: existingTask.id,
            sessionID: existingTask.sessionId,
            status: promptResult.status,
          })
          this.restoreTaskAfterSkippedResume(existingTask, resumeSnapshot, promptResult.status)
        }
      })
      .catch(async (error) => {
        log("[background-agent] resume prompt error:", error)
        const errorInfo = {
          name: extractErrorName(error),
          message: extractErrorMessage(error),
          statusCode: extractErrorStatusCode(error),
        }
        if (
          (await this.tryFallbackRetry(existingTask, errorInfo, "promptAsync.resume")) ||
          isInternalPromptFenced(input.sessionId)
        ) {
          return
        }

        existingTask.status = "interrupt"
        const errorMessage = errorInfo.message ?? (error instanceof Error ? error.message : String(error))
        existingTask.error = errorMessage
        existingTask.completedAt = new Date()
        this.taskHistory.record(existingTask.parentSessionId, {
          id: existingTask.id,
          sessionID: existingTask.sessionId,
          agent: existingTask.agent,
          description: existingTask.description,
          status: "interrupt",
          category: existingTask.category,
          startedAt: existingTask.startedAt,
          completedAt: existingTask.completedAt,
        })
        this.clearFallbackRetryResultsForTask(existingTask)
        if (existingTask.rootSessionId) {
          this.unregisterRootDescendant(existingTask.rootSessionId)
        }

        // Release concurrency on error to prevent slot leaks
        if (existingTask.concurrencyKey) {
          this.concurrencyManager.release(existingTask.concurrencyKey)
          existingTask.concurrencyKey = undefined
        }

        removeTaskToastTracking(existingTask.id)

        // Abort the session to prevent infinite polling hang
        // Awaited to prevent dangling promise during subagent teardown (Bun/WebKit SIGABRT)
        if (existingTask.sessionId) {
          clearDelegatedChildSessionBootstrap(existingTask.sessionId)
          await this.abortSessionWithLogging(existingTask.sessionId, "resume error cleanup")
        }

        this.markForNotification(existingTask)
        this.enqueueNotificationForParent(existingTask.parentSessionId, () =>
          this.notifyParentSession(existingTask),
        ).catch((err) => {
          log("[background-agent] Failed to notify on resume error:", err)
        })
      })

    return existingTask
  }

  private async checkSessionTodos(sessionID: string): Promise<boolean> {
    const observedIncompleteTodos = this.observedIncompleteTodosBySession.get(sessionID)
    if (observedIncompleteTodos === false) {
      return false
    }

    try {
      const response = await this.client.session.todo({
        path: { id: sessionID },
      })
      const todos = normalizeSDKResponse(response, [] as Todo[], { preferResponseOnMissingData: true })
      if (!todos || todos.length === 0) {
        this.observedIncompleteTodosBySession.set(sessionID, false)
        return false
      }

      const incomplete = todos.filter((t) => t.status !== "completed" && t.status !== "cancelled")
      const hasIncompleteTodos = incomplete.length > 0
      this.observedIncompleteTodosBySession.set(sessionID, hasIncompleteTodos)
      return hasIncompleteTodos
    } catch (error) {
      log("[background-agent] Failed to check session todos:", {
        sessionID,
        error,
      })
      return false
    }
  }

  private markSessionOutputObserved(sessionID: string): void {
    this.observedOutputSessions.add(sessionID)
  }

  private clearDispatchedParentWake(sessionID: string): void {
    this.clearParentWakeTextDeltaBuffers(sessionID)
    this.parentWakeNotifier.clearDispatchedParentWake(sessionID)
  }

  private async requeueDispatchedParentWake(sessionID: string, reason: string): Promise<boolean> {
    return this.parentWakeNotifier.requeueDispatchedParentWake(sessionID, reason)
  }

  private clearSessionOutputObserved(sessionID: string): void {
    this.observedOutputSessions.delete(sessionID)
  }

  invalidateSessionTodoObservation(sessionID: string): void {
    this.clearSessionTodoObservation(sessionID)
  }

  private clearSessionTodoObservation(sessionID: string): void {
    this.observedIncompleteTodosBySession.delete(sessionID)
  }

  private shouldHoldDispatchedParentWakeForTextDelta(
    eventType: string,
    partInfo: ReturnType<typeof resolveMessagePartInfo>,
    sessionID: string,
    wake: PendingParentWake | undefined,
  ): boolean {
    if (eventType !== "message.part.delta") {
      return false
    }
    if (!wake) {
      return false
    }
    if (!partInfo || typeof partInfo.delta !== "string") {
      return false
    }
    if (partInfo.field !== "text" && partInfo.type !== "text") {
      return false
    }

    const key = this.parentWakeTextDeltaBufferKey(sessionID, partInfo)
    const candidate = `${this.parentWakeTextDeltaBuffers.get(key) ?? ""}${partInfo.delta}`
    const expectedInternalWakeText = createInternalAgentTextPart(wake.notifications.join("\n\n")).text
    const expectedVisibleInternalWakeText = expectedInternalWakeText.replace(/<\/?system-reminder>/g, "")
    const shouldHold =
      expectedInternalWakeText.startsWith(candidate) ||
      expectedVisibleInternalWakeText.startsWith(candidate) ||
      hasInternalInitiatorMarker(candidate)
    if (shouldHold) {
      this.parentWakeTextDeltaBuffers.set(key, candidate)
    } else {
      this.parentWakeTextDeltaBuffers.delete(key)
    }
    return shouldHold
  }

  private parentWakeTextDeltaBufferKey(sessionID: string, partInfo: ReturnType<typeof resolveMessagePartInfo>): string {
    return `${sessionID}:${partInfo?.id ?? "unknown"}`
  }

  private clearParentWakeTextDeltaBuffers(sessionID: string): void {
    const prefix = `${sessionID}:`
    for (const key of this.parentWakeTextDeltaBuffers.keys()) {
      if (key.startsWith(prefix)) {
        this.parentWakeTextDeltaBuffers.delete(key)
      }
    }
  }

  handleEvent(event: Event, scope: "local" | "owned-child-error" = "local"): void {
    if (this.preserveSessionsOnShutdown && this.shutdownTriggered) return
    if (scope === "owned-child-error" && event.type !== "session.error") return
    const props = event.properties

    if (event.type.startsWith(SESSION_NEXT_EVENT_PREFIX)) {
      const sessionID = resolveSessionEventID(props)
      const partInfo = resolveSessionNextPartInfo(event.type, props)
      if (!sessionID || !partInfo) return

      this.handleEvent({
        type: "message.part.updated",
        properties: { sessionID, part: partInfo },
      })
      return
    }

    if (event.type === "message.updated") {
      const info = props?.info
      if (!isRecord(info)) return

      const sessionID = resolveMessageEventSessionID(props)
      const role = info.role
      if (!sessionID) return
      if (isEmptyNoProgressAssistantTurnInfo(info)) {
        const dispatchedWake = this.parentWakeNotifier.getDispatchedParentWakes().get(sessionID)
        if (dispatchedWake) {
          this.parentWakeNotifier.requeueDispatchedParentWakeAfterEmptyAssistantTurn(sessionID)
          return
        }
      }
      if (messageUpdatedInfoEndsParentWakeActivity(info, role)) {
        this.parentWakeNotifier.clearParentSessionActivity(sessionID)
      } else if (messageUpdatedInfoHasParentWakeActivity(info, role)) {
        this.parentWakeNotifier.recordParentSessionActivity(sessionID)
      }

      if (messageUpdatedInfoHasParentWakeOutput(info, role)) {
        this.clearDispatchedParentWake(sessionID)
      }

      if (role === "tool") {
        this.markSessionOutputObserved(sessionID)
      }

      if (role !== "assistant") return

      const resolved = this.resolveTaskAttemptBySession(sessionID)
      if (!resolved?.isCurrent) return

      const { task } = resolved
      if (task.status !== "running") return

      const assistantError = info.error
      if (!assistantError) return

      const errorInfo = {
        name: extractErrorName(assistantError),
        message: extractErrorMessage(assistantError),
        statusCode: extractErrorStatusCode(assistantError),
      }
      void this.tryFallbackRetry(task, errorInfo, "message.updated").catch((error) => {
        log("[background-agent] Error handling message.updated fallback retry:", {
          error,
          taskId: task.id,
        })
      })
    }

    if (event.type === "message.part.updated" || event.type === "message.part.delta") {
      const partInfo = resolveMessagePartInfo(props)
      const sessionID = resolveMessageEventSessionID(props)
      if (!sessionID) return
      if (!isMessagePartForSession(partInfo, sessionID)) return
      const isUserPart = partInfo?.role === "user"
      const isInternalWakePart = isInternalInitiatorTextPart(partInfo, sessionID)
      const dispatchedWake = this.parentWakeNotifier.getDispatchedParentWakes().get(sessionID)
      const holdDispatchedWakeForTextDelta = this.shouldHoldDispatchedParentWakeForTextDelta(
        event.type,
        partInfo,
        sessionID,
        dispatchedWake,
      )
      const hasParentWakeOutput =
        hasOutputSignalFromPart(partInfo, sessionID) &&
        !isUserPart &&
        !isInternalWakePart &&
        !holdDispatchedWakeForTextDelta
      if (hasParentWakeOutput) {
        this.clearDispatchedParentWake(sessionID)
      }
      if (!isUserPart && !isInternalWakePart && !holdDispatchedWakeForTextDelta) {
        this.parentWakeNotifier.recordParentSessionActivity(sessionID)
      }

      const resolved = this.resolveTaskAttemptBySession(sessionID)
      if (!resolved?.isCurrent) return

      const { task } = resolved

      if (hasParentWakeOutput) {
        this.markSessionOutputObserved(sessionID)
      }

      // Clear any pending idle deferral timer since the task is still active
      const existingTimer = this.idleDeferralTimers.get(task.id)
      if (existingTimer) {
        clearTimeout(existingTimer)
        this.idleDeferralTimers.delete(task.id)
      }

      if (!task.progress) {
        task.progress = {
          toolCalls: 0,
          lastUpdate: partInfo?.activityTime ?? new Date(),
        }
        this.visibleChanges.notify(task.parentSessionId)
      }
      task.progress.lastUpdate = partInfo?.activityTime ?? new Date()

      if (partInfo?.type === "tool" || partInfo?.tool) {
        const countedToolPartIDs = task.progress.countedToolPartIDs ?? new Set<string>()
        const shouldCountToolCall =
          !partInfo.id || partInfo.state?.status !== "running" || !countedToolPartIDs.has(partInfo.id)

        if (!shouldCountToolCall) {
          return
        }

        if (partInfo.id && partInfo.state?.status === "running") {
          countedToolPartIDs.add(partInfo.id)
          task.progress.countedToolPartIDs = countedToolPartIDs
        }

        task.progress.toolCalls += 1
        task.progress.lastTool = partInfo.tool
        this.visibleChanges.notify(task.parentSessionId)
        const circuitBreaker = this.cachedCircuitBreakerSettings ?? resolveCircuitBreakerSettings(this.config)
        this.cachedCircuitBreakerSettings = circuitBreaker
        if (partInfo.tool) {
          const toolInput = partInfo.state?.input ?? partInfo.input
          task.progress.toolCallWindow = recordToolCall(
            task.progress.toolCallWindow,
            partInfo.tool,
            circuitBreaker,
            toolInput,
          )

          if (circuitBreaker.enabled) {
            const loopDetection = detectRepetitiveToolUse(task.progress.toolCallWindow)
            if (loopDetection.triggered) {
              log("[background-agent] Circuit breaker: consecutive tool usage detected", {
                taskId: task.id,
                agent: task.agent,
                sessionID,
                toolName: loopDetection.toolName,
                repeatedCount: loopDetection.repeatedCount,
              })
              void this.cancelTask(task.id, {
                source: "circuit-breaker",
                reason: `Subagent called ${loopDetection.toolName} ${loopDetection.repeatedCount} consecutive times (threshold: ${circuitBreaker.consecutiveThreshold}). This usually indicates an infinite loop. The task was automatically cancelled to prevent excessive token usage.`,
              })
              return
            }
          }
        }

        const maxToolCalls = circuitBreaker.maxToolCalls
        if (task.progress.toolCalls >= maxToolCalls) {
          log("[background-agent] Circuit breaker: tool call limit reached", {
            taskId: task.id,
            toolCalls: task.progress.toolCalls,
            maxToolCalls,
            agent: task.agent,
            sessionID,
          })
          void this.cancelTask(task.id, {
            source: "circuit-breaker",
            reason: `Subagent exceeded maximum tool call limit (${maxToolCalls}). This usually indicates an infinite loop. The task was automatically cancelled to prevent excessive token usage.`,
          })
        }
      }
    }

    if (event.type === "todo.updated") {
      const sessionID = resolveSessionEventID(props)
      const todos = Array.isArray(props?.todos) ? props.todos : undefined
      if (!sessionID || !todos) return

      const hasIncompleteTodos = todos.some((todo) => {
        if (!todo || typeof todo !== "object") return false
        const status = (todo as { status?: unknown }).status
        return status !== "completed" && status !== "cancelled"
      })
      this.observedIncompleteTodosBySession.set(sessionID, hasIncompleteTodos)
      return
    }

    if (event.type === "session.idle") {
      if (!props || typeof props !== "object") return
      const sessionID = resolveSessionEventID(props)
      if (sessionID) {
        void this.enqueueNotificationForParent(sessionID, () => this.flushPendingParentWake(sessionID)).catch(
          (error) => {
            log("[background-agent] Failed to flush pending parent wake:", { sessionID, error })
          },
        )
      }
      if (this.nativeLifecycle) return
      handleSessionIdleBackgroundEvent({
        properties: props as Record<string, unknown>,
        findBySession: (id) => {
          const resolved = this.resolveTaskAttemptBySession(id)
          return resolved?.isCurrent ? resolved.task : undefined
        },
        idleDeferralTimers: this.idleDeferralTimers,
        classifySessionOutput: (id, fallbackDispatchedAt, outputSince) =>
          this.classifySessionOutput(id, { sessionStatusType: "idle", fallbackDispatchedAt, outputSince }),
        checkSessionTodos: (id) => this.checkSessionTodos(id),
        tryCompleteTask: (task, source) => this.tryCompleteTask(task, source),
        tryFallbackForNoOutputIdle: (task, source) => this.tryNoOutputIdleFallback(task, source),
        failNoOutputIdle: (task, source) => this.failNoOutputTask(task, source),
        emitIdleEvent: (sessionID) => this.handleEvent({ type: "session.idle", properties: { sessionID } }),
      })
    }

    if (event.type === "session.error") {
      const sessionID = resolveSessionEventID(props)
      if (!sessionID) return

      const resolved = this.resolveTaskAttemptBySession(sessionID)
      if (scope === "local" && (this.parentWakeNotifier.getDispatchedParentWakes().has(sessionID) || !resolved?.isCurrent)) {
        void this.requeueDispatchedParentWake(sessionID, "session.error")
          .then(() => {
            this.clearParentWakeTextDeltaBuffers(sessionID)
          })
          .catch((error) => {
            log("[background-agent] Failed to requeue dispatched parent wake:", { sessionID, error })
          })
        return
      }

      if (!resolved?.isCurrent) return
      const { task } = resolved
      if (task.status !== "running") return

      const errorObj = props?.error as { name?: string; message?: string } | undefined
      const errorName = errorObj?.name
      const errorMessage = props ? getSessionErrorMessage(props) : undefined
      const errorStatusCode = extractErrorStatusCode(errorObj)

      const errorInfo = { name: errorName, message: errorMessage, statusCode: errorStatusCode }
      void this.handleSessionErrorEvent({
        event,
        errorInfo,
        errorMessage,
        errorName,
        task,
      }).catch((error) => {
        log("[background-agent] Error handling session.error event:", {
          error,
          taskId: task.id,
        })
      })
      return
    }

    if (event.type === "session.deleted") {
      const sessionID = resolveSessionEventID(props)
      if (!sessionID) return
      this.clearSessionOutputObserved(sessionID)
      this.clearSessionTodoObservation(sessionID)

      const tasksToCancel = new Map<string, BackgroundTask>()
      const directTask = this.resolveTaskAttemptBySession(sessionID)
      if (directTask?.isCurrent) {
        tasksToCancel.set(directTask.task.id, directTask.task)
      }
      for (const descendant of this.getAllDescendantTasks(sessionID)) {
        tasksToCancel.set(descendant.id, descendant)
      }

      this.pendingNotifications.delete(sessionID)

      if (tasksToCancel.size === 0) {
        this.clearTaskHistoryWhenParentTasksGone(sessionID)
        clearSessionAgent(sessionID)
        return
      }

      const parentSessionsToClear = new Set<string>()

      const deletedSessionIDs = new Set<string>([sessionID])
      for (const task of tasksToCancel.values()) {
        if (task.sessionId) {
          deletedSessionIDs.add(task.sessionId)
        }
      }

      for (const task of tasksToCancel.values()) {
        parentSessionsToClear.add(task.parentSessionId)

        if (task.status === "running" || task.status === "pending") {
          void this.cancelTask(task.id, {
            source: "session.deleted",
            reason: "Session deleted",
          })
            .then(() => {
              if (deletedSessionIDs.has(task.parentSessionId)) {
                this.pendingNotifications.delete(task.parentSessionId)
              }
            })
            .catch((err) => {
              if (deletedSessionIDs.has(task.parentSessionId)) {
                this.pendingNotifications.delete(task.parentSessionId)
              }
              log("[background-agent] Failed to cancel task on session.deleted:", { taskId: task.id, error: err })
            })
        }
      }

      for (const parentSessionID of parentSessionsToClear) {
        this.clearTaskHistoryWhenParentTasksGone(parentSessionID)
      }

      this.rootDescendantCounts.delete(sessionID)
      clearDelegatedChildSessionBootstrap(sessionID)
      clearSessionAgent(sessionID)
      SessionCategoryRegistry.remove(sessionID)
    }

    if (event.type === "session.status") {
      const sessionID = resolveSessionEventID(props)
      const status = props?.status as { type?: string; message?: string; attempt?: unknown; next?: unknown } | undefined
      if (!sessionID || !status?.type) return

      const resolved = this.resolveTaskAttemptBySession(sessionID)
      if (status.type !== "retry") {
        if (resolved?.isCurrent) {
          clearProviderAutoRetryDeferral(resolved.task)
        }

        if (status.type === "idle") {
          this.handleEvent({ type: "session.idle", properties: { sessionID } })
        }
        return
      }

      if (!resolved?.isCurrent) return

      const { task } = resolved
      if (task.status !== "running") return

      const errorMessage = typeof status.message === "string" ? status.message : undefined
      const autoRetryDeferral = getProviderAutoRetryDeferral(task, status)
      if (autoRetryDeferral) {
        log("[background-agent] session.status retry deferred to provider auto-retry", {
          taskId: task.id,
          sessionID,
          retryAttempt: autoRetryDeferral.retryAttempt,
          providerRetryAttemptsBeforeFallback: autoRetryDeferral.providerRetryAttemptsBeforeFallback,
          retryMessage: errorMessage,
        })
        return
      }
      const errorInfo = { name: "SessionRetry", message: errorMessage }
      void this.tryFallbackRetry(task, errorInfo, "session.status").catch((error) => {
        log("[background-agent] Error handling session.status fallback retry:", {
          error,
          taskId: task.id,
        })
      })
    }
  }

  private async interruptTaskFromAsyncPromptFailure(
    task: BackgroundTask,
    errorMessage: string,
    reason: string,
  ): Promise<void> {
    // Reserve a notification-preparation slot for the parent BEFORE flipping the
    // child to a terminal status, for the same reason as the completion path: the
    // status flip drops the child from hasActiveChildTasks() immediately, but the
    // parent wake is not queued until after the awaited session abort below. The
    // notification is fire-and-forget here, so the reservation is released when that
    // promise settles (see the `.finally` on the enqueue call).
    const notificationParentSessionID = task.parentSessionId
    if (notificationParentSessionID) {
      this.parentWakeNotifier.reserveNotificationPreparation(notificationParentSessionID)
    }
    const releaseNotificationPreparation = (): void => {
      if (notificationParentSessionID) {
        this.parentWakeNotifier.releaseNotificationPreparation(notificationParentSessionID)
        this.updateBackgroundTaskMarker(notificationParentSessionID)
      }
    }

    if (task.currentAttemptID) {
      finalizeAttempt(task, task.currentAttemptID, "interrupt", errorMessage)
    } else {
      task.status = "interrupt"
      task.error = errorMessage
      task.completedAt = new Date()
    }
    this.clearFallbackRetryResultsForTask(task)

    if (task.rootSessionId) {
      this.unregisterRootDescendant(task.rootSessionId)
    }
    this.taskHistory.record(task.parentSessionId, {
      id: task.id,
      sessionID: task.sessionId,
      agent: task.agent,
      description: task.description,
      status: "interrupt",
      category: task.category,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    })

    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
      task.concurrencyKey = undefined
    }

    const completionTimer = this.completionTimers.get(task.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(task.id)
    }

    const idleTimer = this.idleDeferralTimers.get(task.id)
    if (idleTimer) {
      clearTimeout(idleTimer)
      this.idleDeferralTimers.delete(task.id)
    }

    this.cleanupPendingByParent(task)
    this.clearNotificationsForTask(task.id)
    removeTaskToastTracking(task.id)
    this.scheduleTaskRemoval(task.id)

    if (task.sessionId) {
      clearDelegatedChildSessionBootstrap(task.sessionId)
      SessionCategoryRegistry.remove(task.sessionId)
      await this.abortSessionWithLogging(task.sessionId, `${reason} cleanup`)
    }

    this.updateBackgroundTaskMarker(task.parentSessionId)
    this.markForNotification(task)
    this.enqueueNotificationForParent(task.parentSessionId, () => this.notifyParentSession(task))
      .catch((err) => {
        log("[background-agent] Failed to notify on async prompt failure:", { taskId: task.id, error: err })
      })
      .finally(releaseNotificationPreparation)
  }

  private async handleSessionErrorEvent(args: {
    event?: Event
    task: BackgroundTask
    errorInfo: { name?: string; message?: string; statusCode?: number }
    errorName: string | undefined
    errorMessage: string | undefined
    source?: string
  }): Promise<void> {
    const { task, errorInfo, errorMessage, errorName, source = "session.error" } = args
    if (task.nativeAdmissionID) return

    if (!task.fallbackChain && task.sessionId) {
      const sessionFallbackChain = this.modelFallbackControllerAccessor?.getSessionFallbackChain(task.sessionId)
      if (sessionFallbackChain?.length) {
        task.fallbackChain = sessionFallbackChain
      }
    }

    if (isAgentNotFoundError({ message: errorInfo.message ?? "" })) {
      log("[background-agent] Handling async agent-not-found session.error:", {
        taskId: task.id,
        errorMessage: errorInfo.message?.slice(0, 100),
      })
      await this.interruptTaskFromAsyncPromptFailure(
        task,
        `Agent "${task.agent}" not found. Make sure the agent is registered in your opencode.json or provided by a plugin.`,
        "agent-not-found session.error",
      )
      return
    }

    // runtime-fallback retries inside this session, so a replacement session or a terminal error here
    // would leave its generation running unobserved. It decides first; only a declined recovery falls through.
    const runtimeFallbackDecision = args.event ? awaitRuntimeFallbackRecoveryDecision(args.event) : undefined
    if (runtimeFallbackDecision) {
      const sessionID = task.sessionId
      const attemptID = task.currentAttemptID
      const decision = await runtimeFallbackDecision
      const isSameAttempt = () =>
        task.status === "running" && task.sessionId === sessionID && task.currentAttemptID === attemptID
      if (!isSameAttempt()) return
      if (decision === "timed-out") {
        // A timeout is not a refusal. Keep listening: a late `declined` still ends the task with this error.
        void (args.event ? awaitLateRuntimeFallbackRecoveryDecision(args.event) : undefined)?.then(
          async (lateDecision) => {
            if (lateDecision !== "declined" || !isSameAttempt()) return
            await this.recoverDeclinedSessionError(task, errorInfo, errorName, errorMessage, source)
          },
        )
      }
      if (decision !== "declined") {
        task.consecutiveErroredIdlePolls = 0
        log("[background-agent] session.error recovery not declined by runtime-fallback; keeping task running:", {
          taskId: task.id,
          decision,
          sessionID: task.sessionId,
          errorName,
          errorMessage: errorMessage?.slice(0, 200),
        })
        return
      }
    }

    await this.recoverDeclinedSessionError(task, errorInfo, errorName, errorMessage, source)
  }

  private async recoverDeclinedSessionError(
    task: BackgroundTask,
    errorInfo: { name?: string; message?: string; statusCode?: number },
    errorName: string | undefined,
    errorMessage: string | undefined,
    source: string,
  ): Promise<void> {
    const sessionID = task.sessionId
    const fallbackProviderRejection = task.fallbackDispatchedAt !== undefined && isFallbackProviderRejection(errorInfo)
    const pendingRetry = sessionID ? this.fallbackRetryResultsBySession.get(sessionID) : undefined
    if (sessionID && fallbackProviderRejection && pendingRetry && pendingRetry.result === undefined) {
      // OpenCode may publish the error before promptAsync returns. Let the dispatch commit its cursor first.
      const generation = pendingRetry.dispatchGeneration
      if (generation === undefined || !(await pendingRetry.promise)) return
      if (task.status !== "running" || task.sessionId !== sessionID || task.fallbackDispatchGeneration !== generation) {
        return
      }
    }
    if ((await this.tryFallbackRetry(task, errorInfo, source)) || task.status !== "running") {
      return
    }

    const dispatchFailure = sessionID ? this.fallbackRetryResultsBySession.get(sessionID)?.dispatchFailure : undefined
    const errorMsg = dispatchFailure ?? errorMessage ?? "Session error"
    const canRetry =
      shouldRetryError(errorInfo) &&
      !!task.fallbackChain &&
      hasMoreFallbacks(task.fallbackChain, task.attemptCount ?? 0)
    log("[background-agent] Session error - no retry:", {
      taskId: task.id,
      errorName,
      errorMessage: errorMsg?.slice(0, 100),
      hasFallbackChain: !!task.fallbackChain,
      canRetry,
    })

    const sessionId = task.sessionId
    const terminalProviderErrorWithoutRetry = fallbackProviderRejection || isTerminalProviderModelOrAuthError(errorInfo)
    const retryStatusWithoutFallback = errorInfo.name === "SessionRetry"
    const fallbackEligibleErrorWithoutFallback =
      shouldRetryError(errorInfo) || isProviderExhaustionFallbackEligible(errorInfo)
    if (
      sessionId &&
      !terminalProviderErrorWithoutRetry &&
      !retryStatusWithoutFallback &&
      !fallbackEligibleErrorWithoutFallback
    ) {
      const sessionStillAlive = await this.verifySessionExists(sessionId)
      if (sessionStillAlive && !isTerminalSessionError(errorInfo)) {
        this.logger("[background-agent] session.error received but session still alive, treating as transient:", {
          taskId: task.id,
          sessionId,
          errorMessage: errorMsg?.slice(0, 200),
        })
        return
      }
      if (sessionStillAlive && isTerminalSessionError(errorInfo)) {
        this.logger(
          "[background-agent] Finalizing task after terminal session.error (session shell alive but will never produce output):",
          {
            taskId: task.id,
            sessionId,
            errorName,
            errorMessage: errorMsg?.slice(0, 200),
          },
        )
      }
    }
    if (terminalProviderErrorWithoutRetry || retryStatusWithoutFallback || fallbackEligibleErrorWithoutFallback) {
      this.logger("[background-agent] terminal session error has no viable fallback, failing task:", {
        taskId: task.id,
        sessionId,
        errorName,
        errorMessage: errorMsg?.slice(0, 200),
        source,
      })
      if (sessionId) {
        await this.abortSessionWithLogging(sessionId, `${source} without fallback`)
      }
    }

    if (task.status !== "running") return

    if (task.currentAttemptID) {
      finalizeAttempt(task, task.currentAttemptID, "error", errorMsg)
    } else {
      task.status = "error"
      task.error = errorMsg
      task.completedAt = new Date()
    }
    this.clearFallbackRetryResultsForTask(task)
    if (task.rootSessionId) {
      this.unregisterRootDescendant(task.rootSessionId)
    }
    this.taskHistory.record(task.parentSessionId, {
      id: task.id,
      sessionID: task.sessionId,
      agent: task.agent,
      description: task.description,
      status: "error",
      category: task.category,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    })

    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
      task.concurrencyKey = undefined
    }

    const completionTimer = this.completionTimers.get(task.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(task.id)
    }

    const idleTimer = this.idleDeferralTimers.get(task.id)
    if (idleTimer) {
      clearTimeout(idleTimer)
      this.idleDeferralTimers.delete(task.id)
    }

    this.cleanupPendingByParent(task)
    this.clearNotificationsForTask(task.id)
    const toastManager = getTaskToastManager()
    if (toastManager) {
      toastManager.removeTask(task.id)
    }
    this.scheduleTaskRemoval(task.id)
    if (task.sessionId) {
      clearDelegatedChildSessionBootstrap(task.sessionId)
      SessionCategoryRegistry.remove(task.sessionId)
    }

    // Update continuation marker for CLI run mode
    if (task.parentSessionId) {
      this.updateBackgroundTaskMarker(task.parentSessionId)
    }

    this.markForNotification(task)
    this.enqueueNotificationForParent(task.parentSessionId, () => this.notifyParentSession(task)).catch((err) => {
      log("[background-agent] Error in notifyParentSession for errored task:", { taskId: task.id, error: err })
    })
  }

  private async tryNoOutputIdleFallback(task: BackgroundTask, source: string): Promise<boolean> {
    return this.tryFallbackRetry(task, NO_OUTPUT_IDLE_FALLBACK_ERROR_INFO, source)
  }

  private async failNoOutputTask(task: BackgroundTask, source: string): Promise<void> {
    const dispatchFailure = task.sessionId
      ? this.fallbackRetryResultsBySession.get(task.sessionId)?.dispatchFailure
      : undefined
    const errorMessage =
      dispatchFailure ??
      "Subagent session became idle without assistant/tool output and no fallback retry was available."
    if (task.sessionId) {
      await this.abortSessionWithLogging(task.sessionId, `${source} without output`)
    }
    await this.failCrashedTask(task, errorMessage)
  }

  private async tryFallbackRetry(
    task: BackgroundTask,
    errorInfo: { name?: string; message?: string; statusCode?: number },
    source: string,
  ): Promise<boolean> {
    if (task.status === "cancelled") return false
    if (task.nativeAdmissionID) return false
    if (task.sessionId && isTeamSessionDenied(task.sessionId)) return false
    const previousSessionID = task.sessionId
    const existing = previousSessionID ? this.fallbackRetryResultsBySession.get(previousSessionID) : undefined
    if (existing && existing.result === undefined) return true
    if (!isFallbackProviderRejection(errorInfo) && this.shouldWaitForFallbackRetryOutput(task, source)) {
      return true
    }

    const sameSessionRetry = async ({
      task,
      sessionID,
      nextModel,
    }: {
      task: BackgroundTask
      sessionID: string
      nextModel: NonNullable<BackgroundTask["model"]>
    }): Promise<boolean> => {
      const promptBody = buildTaskPromptBody({
        kind: "launch",
        agent: task.agent,
        model: nextModel,
        system: task.skillContent,
        prompt: task.prompt,
        includeTeamToolDenylist: task.teamRunId === undefined,
        userPermission: task.userPermission,
      })
      setSessionTools(sessionID, promptBody.tools)
      applySessionPromptParams(sessionID, nextModel)
      registerDelegatedChildSessionBootstrap({
        sessionID,
        promptText: task.prompt,
        fallbackChain: task.fallbackChain,
        category: task.category,
        system: task.skillContent,
        tools: promptBody.tools,
        modelFallbackControllerAccessor: this.modelFallbackControllerAccessor,
      })

      releasePromptAsyncReservation(sessionID, "background-agent:same-session-fallback", {
        reservedBy: MODEL_DISPATCH_RESERVATION_SOURCES,
        logOnMismatch: false,
      })

      task.fallbackDispatchGeneration = (task.fallbackDispatchGeneration ?? 0) + 1
      const record = this.fallbackRetryResultsBySession.get(sessionID)
      if (record) {
        record.dispatchGeneration = task.fallbackDispatchGeneration
        record.dispatchFailure = undefined
      }
      task.fallbackDispatchedAt = Date.now()
      this.clearSessionOutputObserved(sessionID)
      await promptWithRetryInDirectory(
        this.client,
        {
          path: { id: sessionID },
          body: promptBody,
        },
        this.directory,
        {
          queueBehavior: "defer",
          checkStatus: false,
          checkToolState: false,
        },
      ).catch((error: unknown) => {
        if (record) {
          const message = extractErrorMessage(error) ?? "OpenCode rejected the retry prompt."
          record.dispatchFailure = `Fallback dispatch failed for ${nextModel.providerID}/${nextModel.modelID}: ${message}`
        }
        throw error
      })

      return true
    }
    const result = tryFallbackRetry({
      task,
      errorInfo,
      confirmedProviderRejection: task.fallbackDispatchedAt !== undefined && isFallbackProviderRejection(errorInfo),
      source,
      concurrencyManager: this.concurrencyManager,
      client: this.client,
      idleDeferralTimers: this.idleDeferralTimers,
      queuesByKey: this.queuesByKey,
      processKey: (key: string) => this.processKey(key),
      directory: this.directory,
      onSameSessionRetry: sameSessionRetry,
    })
    this.rememberFallbackRetryResult(previousSessionID, result)
    const retried = await result
    if (retried && previousSessionID && task.sessionId !== previousSessionID) {
      this.clearSessionOutputObserved(previousSessionID)
      this.clearSessionTodoObservation(previousSessionID)
      clearDelegatedChildSessionBootstrap(previousSessionID)
      subagentSessions.delete(previousSessionID)
    }
    return retried
  }

  markForNotification(task: BackgroundTask): void {
    this.recordTerminalOutcome(task)
    const queue = this.notifications.get(task.parentSessionId) ?? []
    queue.push(task)
    this.notifications.set(task.parentSessionId, queue)
  }

  private recordTerminalOutcome(task: BackgroundTask): void {
    if (!this.onTaskTerminal || !task.teamRunId || task.status === "pending" || task.status === "running") return
    const { id, sessionId, teamRunId, status, currentAttemptID } = task
    const update = this.onTaskTerminal({ id, sessionId, teamRunId, status, currentAttemptID }).catch((error) =>
      log("[background-agent] team terminal outcome update failed", { taskId: id, error: String(error) }),
    )
    this.terminalOutcomeUpdates.set(id, update)
    void update.finally(() => {
      if (this.terminalOutcomeUpdates.get(id) === update) this.terminalOutcomeUpdates.delete(id)
    })
  }

  getPendingNotifications(sessionID: string): BackgroundTask[] {
    return this.notifications.get(sessionID) ?? []
  }

  clearNotifications(sessionID: string): void {
    this.notifications.delete(sessionID)
  }

  queuePendingNotification(sessionID: string | undefined, notification: string): void {
    if (!sessionID) return
    const existingNotifications = this.pendingNotifications.get(sessionID) ?? []
    existingNotifications.push(notification)
    this.pendingNotifications.set(sessionID, existingNotifications)
  }

  injectPendingNotificationsIntoChatMessage(
    _output: { parts: Array<{ type: string; text?: string; [key: string]: unknown }> },
    sessionID: string,
  ): void {
    const pendingNotifications = this.pendingNotifications.get(sessionID)
    if (!pendingNotifications || pendingNotifications.length === 0) {
      return
    }

    const notificationContent = pendingNotifications.join("\n\n")
    this.pendingNotifications.delete(sessionID)
    this.queuePendingParentWake(sessionID, notificationContent, {}, false, PENDING_PARENT_WAKE_DEBOUNCE_MS)
  }

  /**
   * Classifies assistant/tool output before marking complete.
   * Prevents premature completion when session.idle fires before agent responds.
   */
  private async classifySessionOutput(
    sessionID: string,
    context: SessionOutputClassificationContext = {},
  ): Promise<SessionOutputClassification> {
    try {
      const response = await messagesInDirectory(
        this.client,
        {
          path: { id: sessionID },
        },
        this.directory,
      )

      const messages = normalizeSDKResponse(response, EMPTY_SESSION_MESSAGES, { preferResponseOnMissingData: true })

      const outputSince = context.outputSince
      const currentRunMessages =
        outputSince === undefined
          ? messages
          : messages.filter((message) => (getSessionMessageCreated(message) ?? 0) >= outputSince)

      const fallbackDispatchedAt = context.fallbackDispatchedAt
      if (fallbackDispatchedAt !== undefined) {
        const hasAttributableOutput = currentRunMessages.some((message) => {
          const role = getSessionMessageRole(message)
          return (
            (role === "assistant" || role === "tool") &&
            sessionMessageHasMeaningfulOutput(message) &&
            (getSessionMessageCreated(message) ?? fallbackDispatchedAt) > fallbackDispatchedAt
          )
        })
        if (!hasAttributableOutput) {
          return Date.now() - fallbackDispatchedAt < FALLBACK_RETRY_OUTPUT_SETTLE_MS
            ? "awaiting-dispatch-output"
            : "no-output"
        }
      }

      const latestAssistantMessage = getLatestAssistantMessage(currentRunMessages)
      const latestMessage = currentRunMessages.at(-1)
      if (
        latestAssistantMessage &&
        (latestAssistantMessage.info?.error ?? latestAssistantMessage.error) !== undefined &&
        latestMessage &&
        getSessionMessageRole(latestMessage) === "user"
      ) {
        const recoveryDispatchedAt =
          getSessionMessageCreated(latestMessage) ?? this.findBySession(sessionID)?.startedAt?.getTime()
        const now = Date.now()
        return recoveryDispatchedAt !== undefined &&
          recoveryDispatchedAt <= now &&
          now - recoveryDispatchedAt < FALLBACK_RETRY_OUTPUT_SETTLE_MS
          ? "awaiting-dispatch-output"
          : "no-output"
      }
      if (latestAssistantMessage && latestAssistantTurnIsIncomplete(latestAssistantMessage)) {
        const terminalOrIdle =
          context.sessionStatusType === "idle" ||
          (context.sessionStatusType !== undefined && isTerminalSessionStatus(context.sessionStatusType))
        if (terminalOrIdle && !sessionMessageHasToolEvidence(latestAssistantMessage)) {
          log("[background-agent] Latest assistant turn is idle and incomplete, treating as no-output:", sessionID)
          return "no-output"
        }
        log("[background-agent] Latest assistant turn is incomplete, waiting:", sessionID)
        return "incomplete-latest-assistant"
      }

      // Check for at least one assistant or tool message
      const hasAssistantOrToolMessage = currentRunMessages.some((message) => {
        const role = getSessionMessageRole(message)
        return role === "assistant" || role === "tool"
      })

      if (!hasAssistantOrToolMessage) {
        log("[background-agent] No assistant/tool messages found in session:", sessionID)
        return outputSince === undefined && this.observedOutputSessions.has(sessionID) ? "ready" : "no-output"
      }

      // OpenCode API uses different part types than Anthropic's API:
      // - "reasoning" with .text property (thinking/reasoning content)
      // - "tool" with .state.output property (tool call results)
      // - "text" with .text property (final text output)
      // - "step-start"/"step-finish" (metadata, no content)
      const hasContent = currentRunMessages.some((m) => {
        const role = getSessionMessageRole(m)
        if (role !== "assistant" && role !== "tool") return false
        return sessionMessageHasMeaningfulOutput(m)
      })

      if (!hasContent) {
        log("[background-agent] Messages exist but no content found in session:", sessionID)
        return outputSince === undefined && this.observedOutputSessions.has(sessionID) ? "ready" : "no-output"
      }

      this.markSessionOutputObserved(sessionID)
      return "ready"
    } catch (error) {
      log("[background-agent] Error validating session output:", error)
      // On error, allow completion to proceed (don't block indefinitely)
      return "ready"
    }
  }

  private async readStoppedSessionError(sessionID: string): Promise<string | undefined> {
    try {
      const response = await messagesInDirectory(
        this.client,
        {
          path: { id: sessionID },
        },
        this.directory,
      )
      const messages = normalizeSDKResponse(response, [] as Array<{ info?: { role?: string; error?: unknown } }>, {
        preferResponseOnMissingData: true,
      })
      return getStoppedSessionError(messages)
    } catch (error) {
      log("[background-agent] Error reading session messages for stopped-session check:", error)
      return undefined
    }
  }

  private clearNotificationsForTask(taskId: string): void {
    for (const [sessionID, tasks] of this.notifications.entries()) {
      const filtered = tasks.filter((t) => t.id !== taskId)
      if (filtered.length === 0) {
        this.notifications.delete(sessionID)
      } else {
        this.notifications.set(sessionID, filtered)
      }
    }
  }

  /**
   * Remove task from pending tracking for its parent session.
   * Cleans up the parent entry if no pending tasks remain.
   */
  private cleanupPendingByParent(task: BackgroundTask): void {
    if (!task.parentSessionId) return
    const pending = this.pendingByParent.get(task.parentSessionId)
    if (pending) {
      pending.delete(task.id)
      if (pending.size === 0) {
        this.pendingByParent.delete(task.parentSessionId)
      }
    }
  }

  private clearTaskHistoryWhenParentTasksGone(parentSessionID: string | undefined): void {
    if (!parentSessionID) return
    if (this.getTasksByParentSession(parentSessionID).length > 0) return
    this.taskHistory.clearSession(parentSessionID)
    this.completedTaskSummaries.delete(parentSessionID)
  }

  private scheduleTaskRemoval(taskId: string, rescheduleCount = 0): void {
    const existingTimer = this.completionTimers.get(taskId)
    if (existingTimer) {
      clearTimeout(existingTimer)
      this.completionTimers.delete(taskId)
    }

    let timer: ReturnType<typeof setTimeout>
    timer = setTimeout(async () => {
      if (this.completionTimers.get(taskId) !== timer) return
      this.completionTimers.delete(taskId)
      const task = this.tasks.get(taskId)
      if (!task) return
      if (this.activeSyncClaims.has(taskId)) return

      // A sync waiter is still polling this session; its detach re-arms removal.
      if (task.sessionId && this.syncAttachedSessions.has(task.sessionId)) return

      if (task.parentSessionId) {
        const siblings = this.getTasksByParentSession(task.parentSessionId)
        const runningOrPendingSiblings = siblings.filter(
          (sibling) => sibling.id !== taskId && (sibling.status === "running" || sibling.status === "pending"),
        )
        const completedAtTimestamp = task.completedAt?.getTime()
        const reachedTaskTtl = completedAtTimestamp !== undefined && Date.now() - completedAtTimestamp >= TASK_TTL_MS
        if (runningOrPendingSiblings.length > 0 && rescheduleCount < MAX_TASK_REMOVAL_RESCHEDULES && !reachedTaskTtl) {
          this.scheduleTaskRemoval(taskId, rescheduleCount + 1)
          return
        }
      }

      this.clearNotificationsForTask(taskId)
      this.removeTask(task)
      this.clearTaskHistoryWhenParentTasksGone(task.parentSessionId)
      if (task.sessionId) {
        subagentSessions.delete(task.sessionId)
        clearDelegatedChildSessionBootstrap(task.sessionId)
        SessionCategoryRegistry.remove(task.sessionId)
        // Keep the SDK session available for later task_id resumption.
      }
      log("[background-agent] Removed completed task from memory:", taskId)
    }, this.config?.taskCleanupDelayMs ?? TASK_CLEANUP_DELAY_MS)

    this.completionTimers.set(taskId, timer)
  }

  async cancelTask(
    taskId: string,
    options?: {
      source?: string
      ownerSessionID?: string
      reason?: string
      abortSession?: boolean
      skipNotification?: boolean
      revokeTeamProvisioning?: true
    },
  ): Promise<boolean> {
    const task = this.tasks.get(taskId)
    // Membership end revokes the team anchor in every task state; the host keeps the historical receipt.
    if (task && options?.revokeTeamProvisioning && this.nativeJobs) await this.nativeJobs.revokeProvisioning(task)
    if (!task || (task.status !== "running" && task.status !== "pending")) {
      return false
    }

    const source = options?.source ?? "cancel"
    const terminalCancellation = source === "background_cancel"
    const ownerCancelledAttemptID =
      terminalCancellation && options?.ownerSessionID === task.parentSessionId ? task.currentAttemptID : undefined
    const abortSession = options?.abortSession !== false
    const reason = options?.reason

    if (task.nativeAdmissionID && this.nativeJobs) await this.nativeJobs.cancel(task)

    if (task.status === "pending") {
      const rawKey = this.getRawConcurrencyKeyFromTask(task)
      const key = this.getTaskQueueKey(task, rawKey)
      const queue = this.queuesByKey.get(key)
      if (queue) {
        const index = queue.findIndex((item) => item.task.id === taskId)
        if (index !== -1) {
          queue.splice(index, 1)
          if (queue.length === 0) {
            this.queuesByKey.delete(key)
          }
        }
      }
      this.rollbackPreStartDescendantReservation(task)
      this.concurrencyManager.cancelWaiter(rawKey, taskId)
      log("[background-agent] Cancelled pending task:", { taskId, key })
    }

    const wasRunning = task.status === "running"
    const sessionID = task.sessionId ?? this.launchingSessions.get(task)
    const stoppedSessions = new Set<string>()
    if (terminalCancellation) {
      if (sessionID) stoppedSessions.add(sessionID)
      for (const attempt of task.attempts ?? []) {
        if (attempt.sessionId) stoppedSessions.add(attempt.sessionId)
      }
    }
    const dispatchDrain = Promise.all([...stoppedSessions].map(fenceInternalPrompts))

    if (!terminalCancellation && wasRunning && abortSession && task.sessionId && !task.nativeAdmissionID) {
      const aborted = await this.abortSessionWithLogging(task.sessionId, `task cancellation (${source})`)
      if (!aborted) return false

      clearDelegatedChildSessionBootstrap(task.sessionId)
      SessionCategoryRegistry.remove(task.sessionId)
    }
    if (task.currentAttemptID) {
      finalizeAttempt(task, task.currentAttemptID, "cancelled", reason)
    } else {
      task.status = "cancelled"
      task.completedAt = new Date()
      if (reason) {
        task.error = reason
      }
    }
    if (ownerCancelledAttemptID && task.currentAttemptID === ownerCancelledAttemptID && task.nativeRun) {
      task.ownerCancelledAttemptID = ownerCancelledAttemptID
    }
    this.clearFallbackRetryResultsForTask(task)
    clearProviderAutoRetryDeferral(task)
    if (wasRunning && task.rootSessionId) {
      this.unregisterRootDescendant(task.rootSessionId)
    }
    for (const resolve of this.nativeStartWaiters.get(task.id) ?? []) resolve()
    this.nativeStartWaiters.delete(task.id)
    this.taskHistory.record(task.parentSessionId, {
      id: task.id,
      sessionID: task.sessionId,
      agent: task.agent,
      description: task.description,
      status: "cancelled",
      category: task.category,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    })

    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
      task.concurrencyKey = undefined
    }

    const existingTimer = this.completionTimers.get(task.id)
    if (existingTimer) {
      clearTimeout(existingTimer)
      this.completionTimers.delete(task.id)
    }

    const idleTimer = this.idleDeferralTimers.get(task.id)
    if (idleTimer) {
      clearTimeout(idleTimer)
      this.idleDeferralTimers.delete(task.id)
    }

    removeTaskToastTracking(task.id)

    // Update continuation marker for CLI run mode
    if (task.parentSessionId) {
      this.updateBackgroundTaskMarker(task.parentSessionId)
    }

    let stopped = true
    if (stoppedSessions.size > 0) {
      const drained = await withDispatchTimeout(dispatchDrain, 10_000, "background cancellation dispatch drain").then(
        () => true,
        (error: unknown) => {
          log("[background-agent] Failed to drain prompts during cancellation:", { taskId, error })
          return false
        },
      )
      const aborted =
        sessionID && !task.nativeAdmissionID
          ? await this.abortSessionWithLogging(sessionID, `task cancellation (${source})`)
          : true
      stopped = drained && aborted
      for (const id of stoppedSessions) {
        clearDelegatedChildSessionBootstrap(id)
        SessionCategoryRegistry.remove(id)
      }
    }

    if (options?.skipNotification || task.nativeRun) {
      await this.nativeLifecycle?.save(task)
      this.recordTerminalOutcome(task)
      this.cleanupPendingByParent(task)
      this.scheduleTaskRemoval(task.id)
      log(`[background-agent] Task cancelled via ${source} (notification skipped):`, task.id)
      return stopped
    }

    this.markForNotification(task)

    try {
      await this.enqueueNotificationForParent(task.parentSessionId, () => this.notifyParentSession(task))
      log(`[background-agent] Task cancelled via ${source}:`, task.id)
    } catch (err) {
      log("[background-agent] Error in notifyParentSession for cancelled task:", { taskId: task.id, error: err })
    }

    return stopped
  }

  /**
   * Cancels a pending task by removing it from queue and marking as cancelled.
   * Does NOT abort session (no session exists yet) or release concurrency slot (wasn't acquired).
   */
  cancelPendingTask(taskId: string): boolean {
    const task = this.tasks.get(taskId)
    if (!task || task.status !== "pending") {
      return false
    }

    void this.cancelTask(taskId, { source: "cancelPendingTask", abortSession: false })
    return true
  }

  private startPolling(): void {
    if (this.pollingInterval) return

    this.pollingInterval = setInterval(() => {
      this.pollRunningTasks()
    }, POLLING_INTERVAL_MS)
    this.pollingInterval.unref()
  }

  private stopPolling(): void {
    if (this.pollingInterval) {
      clearInterval(this.pollingInterval)
      this.pollingInterval = undefined
    }
  }

  private registerProcessCleanup(): void {
    registerManagerForCleanup(this)
  }

  private unregisterProcessCleanup(): void {
    unregisterManagerForCleanup(this)
  }

  /**
   * Get all running tasks (for compaction hook)
   */
  getRunningTasks(): BackgroundTask[] {
    return Array.from(this.tasks.values()).filter((t) => t.status === "running")
  }

  /**
   * Get all non-running tasks still in memory (for compaction hook)
   */
  getNonRunningTasks(): BackgroundTask[] {
    return Array.from(this.tasks.values()).filter((t) => t.status !== "running")
  }

  /**
   * Safely complete a task with race condition protection.
   * Returns true if task was successfully completed, false if already completed by another path.
   */
  private async tryCompleteTask(task: BackgroundTask, source: string): Promise<boolean> {
    if (this.nativeLifecycle && source !== "v2.idle") return false
    if (this.preserveSessionsOnShutdown && this.shutdownTriggered) return false
    // Guard: Check if task is still running (could have been completed by another path)
    if (task.status !== "running") {
      log("[background-agent] Task already completed, skipping:", { taskId: task.id, status: task.status, source })
      return false
    }

    // message.updated and session.status start fallback retries without awaiting them. While such a
    // retry still aborts the failed attempt, the task looks running and idle; completing it here would
    // report the failed attempt as COMPLETED and arm a removal timer that later drops the retried task.
    const inFlightRetry = task.sessionId ? this.fallbackRetryResultsBySession.get(task.sessionId) : undefined
    if (inFlightRetry && inFlightRetry.result === undefined) {
      const retried = await inFlightRetry.promise.catch(() => false)
      if (retried || task.status !== "running") {
        log("[background-agent] Completion skipped: a fallback retry took over the attempt:", {
          taskId: task.id,
          source,
          retried,
        })
        return false
      }
    }

    // Reserve a notification-preparation slot for the parent BEFORE flipping the
    // child to a terminal status. The instant status becomes "completed",
    // hasActiveChildTasks() returns false, yet the parent wake is not queued until
    // after the awaited session teardown below (abort carries a 10s timeout, plus
    // the tmux callback). Without this reservation a parent sync poller would see
    // "no active children and no pending wake" during that window and settle on a
    // stale, pre-result turn. The reservation is released in `finally`, by which
    // point the wake has been queued (or notification has otherwise concluded).
    const notificationParentSessionID = task.parentSessionId
    if (notificationParentSessionID) {
      this.parentWakeNotifier.reserveNotificationPreparation(notificationParentSessionID)
    }
    try {
      // Atomically mark as completed to prevent race conditions
      if (task.currentAttemptID) {
        finalizeAttempt(
          task,
          task.currentAttemptID,
          "completed",
          undefined,
          task.decisionId ? captureTaskTerminalEvidence(task.sessionId, this.client) : undefined,
        )
      } else {
        task.status = "completed"
        task.completedAt = new Date()
      }
      this.taskHistory.record(task.parentSessionId, {
        id: task.id,
        sessionID: task.sessionId,
        agent: task.agent,
        description: task.description,
        status: "completed",
        category: task.category,
        startedAt: task.startedAt,
        completedAt: task.completedAt,
      })
      this.clearFallbackRetryResultsForTask(task)

      if (task.rootSessionId) {
        this.unregisterRootDescendant(task.rootSessionId)
      }

      removeTaskToastTracking(task.id)

      // Release concurrency BEFORE any async operations to prevent slot leaks
      if (task.concurrencyKey) {
        this.concurrencyManager.release(task.concurrencyKey)
        task.concurrencyKey = undefined
      }

      this.markForNotification(task)
      // Schedule removal directly rather than relying on notifyParentSession's
      // tail call. If the notification chain throws before reaching that tail
      // (e.g. from the unprotected setup region at the top of notifyParentSession,
      // the toast manager, or the notification text builder), the task would be
      // pinned in both `tasks` and `notifications` maps forever by the prune trap
      // at task-poller.ts:47. This mirrors the pattern used by
      // handleSessionErrorEvent / cancelTask / failCrashedTask.
      this.scheduleTaskRemoval(task.id)

      const idleTimer = this.idleDeferralTimers.get(task.id)
      if (idleTimer) {
        clearTimeout(idleTimer)
        this.idleDeferralTimers.delete(task.id)
      }

      if (task.sessionId) {
        subagentSessions.delete(task.sessionId)
        clearSessionAgent(task.sessionId)
        clearDelegatedChildSessionBootstrap(task.sessionId)
        SessionCategoryRegistry.remove(task.sessionId)

        // Awaited to prevent dangling promise during subagent teardown (Bun/WebKit SIGABRT)
        if (!this.nativeLifecycle) await this.abortSessionWithLogging(task.sessionId, `task completion (${source})`)

        // @allow Notify tmux to close the pane immediately. client.session.abort() does not
        // reliably emit session.deleted, so the polling fallback (60-min SESSION_TIMEOUT_MS)
        // leaves panes orphaned for too long. See #4773.
        await this.onSubagentSessionDeleted?.({ sessionID: task.sessionId }).catch((error) => {
          log("[background-agent] onSubagentSessionDeleted callback failed:", {
            taskId: task.id,
            sessionID: task.sessionId,
            error: String(error),
          })
        })
      }

      // Update continuation marker for CLI run mode
      if (task.parentSessionId) {
        this.updateBackgroundTaskMarker(task.parentSessionId)
      }

      try {
        await this.enqueueNotificationForParent(task.parentSessionId, () => this.notifyParentSession(task))
        log(`[background-agent] Task completed via ${source}:`, task.id)
      } catch (err) {
        log("[background-agent] Error in notifyParentSession:", { taskId: task.id, error: err })
        // Concurrency already released, notification failed but task is complete
      }

      return true
    } finally {
      if (notificationParentSessionID) {
        this.parentWakeNotifier.releaseNotificationPreparation(notificationParentSessionID)
        this.updateBackgroundTaskMarker(notificationParentSessionID)
      }
    }
  }

  private async notifyParentSession(task: BackgroundTask): Promise<void> {
    if (task.nativeRun) {
      this.cleanupPendingByParent(task)
      await this.nativeLifecycle?.save(task)
      return
    }
    await this.terminalOutcomeUpdates.get(task.id)
    if (this.nativeLifecycle) await this.nativeLifecycle.save(task)
    const duration = formatDuration(task.startedAt ?? new Date(), task.completedAt)

    log("[background-agent] notifyParentSession called for task:", task.id)

    // Show toast notification
    const toastManager = getTaskToastManager()
    if (toastManager) {
      toastManager.showCompletionToast({
        id: task.id,
        description: task.description,
        duration,
      })
    }

    if (!this.completedTaskSummaries.has(task.parentSessionId)) {
      this.completedTaskSummaries.set(task.parentSessionId, [])
    }
    this.completedTaskSummaries.get(task.parentSessionId)!.push({
      id: task.id,
      description: task.description,
      status: task.status,
      error: task.error,
      launchDenial: task.launchDenial,
      attempts: cloneAttempts(task),
    })

    // Update pending tracking and check if all tasks complete
    const pendingSet = this.pendingByParent.get(task.parentSessionId)
    let allComplete = false
    let remainingCount = 0
    if (pendingSet) {
      pendingSet.delete(task.id)
      remainingCount = pendingSet.size
      allComplete = remainingCount === 0
      if (allComplete) {
        this.pendingByParent.delete(task.parentSessionId)
      }
    } else {
      remainingCount = Array.from(this.tasks.values()).filter(
        (t) =>
          t.parentSessionId === task.parentSessionId &&
          t.id !== task.id &&
          (t.status === "running" || t.status === "pending"),
      ).length
      allComplete = remainingCount === 0
    }

    const activeTaskCountForParent = Array.from(this.tasks.values()).filter(
      (t) =>
        t.parentSessionId === task.parentSessionId &&
        t.id !== task.id &&
        (t.status === "running" || t.status === "pending"),
    ).length
    const allTasksComplete = allComplete && activeTaskCountForParent === 0

    const completedTasks = allComplete
      ? (this.completedTaskSummaries.get(task.parentSessionId) ?? [
          {
            id: task.id,
            description: task.description,
            status: task.status,
            error: task.error,
            launchDenial: task.launchDenial,
            attempts: cloneAttempts(task),
          },
        ])
      : []

    if (allComplete) {
      this.completedTaskSummaries.delete(task.parentSessionId)
    }

    const statusText =
      task.status === "completed"
        ? "COMPLETED"
        : task.status === "interrupt"
          ? "INTERRUPTED"
          : task.status === "error"
            ? "ERROR"
            : "CANCELLED"
    const notification = buildBackgroundTaskNotificationText({
      task,
      duration,
      statusText,
      allComplete,
      allTasksComplete,
      remainingCount: allTasksComplete ? remainingCount : activeTaskCountForParent,
      completedTasks,
    })

    if (this.enableParentSessionNotifications && this.nativeLifecycle) {
      await this.nativeLifecycle.notify(task, notification)
    } else if (this.enableParentSessionNotifications) {
      const parentPromptContext = await this.resolveParentWakePromptContext(task)

      log("[background-agent] notifyParentSession context:", {
        taskId: task.id,
        resolvedAgent: parentPromptContext.agent,
        resolvedModel: parentPromptContext.model,
      })

      const isTaskFailure = task.status === "error" || task.status === "cancelled" || task.status === "interrupt"
      const shouldReply = allComplete || isTaskFailure

      const shouldDeferNotification = await this.isSessionActive(task.parentSessionId)

      if (shouldDeferNotification) {
        this.queuePendingParentWake(
          task.parentSessionId,
          notification,
          parentPromptContext,
          shouldReply,
          PENDING_PARENT_WAKE_DEBOUNCE_MS,
        )
        log("[background-agent] Queued notification while parent session is active:", {
          taskId: task.id,
          allComplete,
          isTaskFailure,
          shouldReply,
        })
      } else {
        this.queuePendingParentWake(
          task.parentSessionId,
          notification,
          parentPromptContext,
          shouldReply,
          PENDING_PARENT_WAKE_DEBOUNCE_MS,
        )
        log("[background-agent] Queued notification for short-debounce flush to idle parent:", {
          taskId: task.id,
          allComplete,
          isTaskFailure,
          shouldReply,
        })
      }
    } else {
      log("[background-agent] Parent session notifications disabled, skipping prompt injection:", {
        taskId: task.id,
        parentSessionID: task.parentSessionId,
      })
    }

    if (task.status !== "running" && task.status !== "pending") {
      this.scheduleTaskRemoval(task.id)
    }
  }

  private async resolveParentWakePromptContext(task: BackgroundTask): Promise<ParentWakePromptContext> {
    let agent: string | undefined = task.parentAgent
    let model: { providerID: string; modelID: string } | undefined
    let tools: Record<string, boolean> | undefined = task.parentTools
    let variant: string | undefined

    try {
      const messagesResp = await messagesInDirectory(
        this.client,
        {
          path: { id: task.parentSessionId },
        },
        this.directory,
      )
      const messages = normalizeSDKResponse(
        messagesResp,
        [] as Array<{
          info?: {
            agent?: string
            model?: { providerID: string; modelID: string; variant?: string }
            modelID?: string
            providerID?: string
            tools?: Record<string, boolean | "allow" | "deny" | "ask">
          }
        }>,
      )
      const promptContext = resolvePromptContextFromSessionMessages(messages, task.parentSessionId)
      const normalizedTools = isRecord(promptContext?.tools) ? normalizePromptTools(promptContext.tools) : undefined

      if (promptContext?.agent || promptContext?.model || normalizedTools) {
        agent = promptContext?.agent ?? task.parentAgent
        model =
          promptContext?.model?.providerID && promptContext.model.modelID
            ? { providerID: promptContext.model.providerID, modelID: promptContext.model.modelID }
            : undefined
        variant = promptContext?.model?.variant
        tools = normalizedTools ?? tools
      }
    } catch (error) {
      if (isAbortedSessionError(error)) {
        log("[background-agent] Parent session aborted while loading messages; using messageDir fallback:", {
          taskId: task.id,
          parentSessionID: task.parentSessionId,
        })
      }
      const messageDir = join(MESSAGE_STORAGE, task.parentSessionId)
      const currentMessage = messageDir ? findNearestMessageExcludingCompaction(messageDir, task.parentSessionId) : null
      agent = currentMessage?.agent ?? task.parentAgent
      model =
        currentMessage?.model?.providerID && currentMessage?.model?.modelID
          ? { providerID: currentMessage.model.providerID, modelID: currentMessage.model.modelID }
          : undefined
      variant = currentMessage?.model?.variant
      tools = normalizePromptTools(currentMessage?.tools) ?? tools
    }

    const resolvedTools = resolveInheritedPromptTools(task.parentSessionId, tools)
    return {
      ...(agent !== undefined ? { agent } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(variant !== undefined ? { variant } : {}),
      ...(resolvedTools ? { tools: resolvedTools } : {}),
    }
  }

  private async isSessionActive(sessionID: string): Promise<boolean> {
    const resolved = await resolveDispatchClient(this.client, sessionID)
    return isOpenCodeSessionActive(resolved.client as Parameters<typeof isOpenCodeSessionActive>[0], sessionID)
  }

  private recordScheduledFlushSettled(sessionID: string): void {
    this.updateBackgroundTaskMarker(sessionID)
    this.scheduledFlushSettledCounts.set(sessionID, (this.scheduledFlushSettledCounts.get(sessionID) ?? 0) + 1)
    const waiters = this.scheduledFlushSettledWaiters.get(sessionID)
    if (waiters && waiters.length > 0) {
      this.scheduledFlushSettledWaiters.set(sessionID, [])
      for (const waiter of waiters) {
        waiter()
      }
    }
  }

  /**
   * Test-only: monotonic count of scheduled parent-wake flushes that have settled
   * for this session (the real onScheduledFlushSettled signal). Capture this
   * BEFORE triggering a flush, then awaitScheduledFlush(sessionID, captured) so a
   * settle that races between trigger and await is not missed.
   */
  getScheduledFlushSettledCount(sessionID: string): number {
    return this.scheduledFlushSettledCounts.get(sessionID) ?? 0
  }

  /**
   * Test-only: resolves once the settled-flush count for this session exceeds
   * `sinceCount` (captured before the flush was triggered). Deterministic — no
   * blind sleep past the debounce, and no registration-after-settle race.
   */
  awaitScheduledFlush(sessionID: string, sinceCount: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const arm = (): void => {
        if ((this.scheduledFlushSettledCounts.get(sessionID) ?? 0) > sinceCount) {
          resolve()
          return
        }
        const waiters = this.scheduledFlushSettledWaiters.get(sessionID) ?? []
        waiters.push(arm)
        this.scheduledFlushSettledWaiters.set(sessionID, waiters)
      }
      arm()
    })
  }

  private queuePendingParentWake(
    sessionID: string,
    notification: string,
    promptContext: ParentWakePromptContext,
    shouldReply: boolean,
    delayMs?: number,
  ): void {
    this.parentWakeNotifier.queuePendingParentWake(sessionID, notification, promptContext, shouldReply, delayMs)
    this.updateBackgroundTaskMarker(sessionID)
  }

  private async flushPendingParentWake(sessionID: string): Promise<void> {
    try {
      await this.parentWakeNotifier.flushPendingParentWake(sessionID)
    } finally {
      this.updateBackgroundTaskMarker(sessionID)
    }
  }

  private hasRunningTasks(): boolean {
    for (const task of this.tasks.values()) {
      if (task.status === "running") return true
    }
    return false
  }

  private pruneStaleTasksAndNotifications(allStatuses?: SessionStatusMap): void {
    pruneStaleTasksAndNotifications({
      tasks: this.tasks,
      notifications: this.notifications,
      taskTtlMs: this.config?.taskTtlMs,
      taskCleanupDelayMs: this.config?.taskCleanupDelayMs,
      sessionStatuses: allStatuses,
      hasPendingRemovalTimer: (taskId) => this.completionTimers.has(taskId),
      hasAttachedSyncSession: (sessionID) => this.syncAttachedSessions.has(sessionID),
      onTaskRemoved: (task) => this.visibleChanges.notify(task.parentSessionId),
      onTaskPruned: (taskId, task, errorMessage) => {
        const wasPending = task.status === "pending"
        log("[background-agent] Pruning stale task:", {
          taskId,
          status: task.status,
          age:
            Math.round(
              ((wasPending ? task.queuedAt?.getTime() : task.startedAt?.getTime())
                ? Date.now() - (wasPending ? task.queuedAt!.getTime() : task.startedAt!.getTime())
                : 0) / 1000,
            ) + "s",
        })
        if (task.currentAttemptID) {
          finalizeAttempt(task, task.currentAttemptID, "error", errorMessage)
        } else {
          task.status = "error"
          task.error = errorMessage
          task.completedAt = new Date()
        }
        this.clearFallbackRetryResultsForTask(task)
        if (!wasPending && task.rootSessionId) {
          this.unregisterRootDescendant(task.rootSessionId)
        }
        this.taskHistory.record(task.parentSessionId, {
          id: task.id,
          sessionID: task.sessionId,
          agent: task.agent,
          description: task.description,
          status: "error",
          category: task.category,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
        })
        if (task.concurrencyKey) {
          this.concurrencyManager.release(task.concurrencyKey)
          task.concurrencyKey = undefined
        }
        removeTaskToastTracking(task.id)
        const existingTimer = this.completionTimers.get(taskId)
        if (existingTimer) {
          clearTimeout(existingTimer)
          this.completionTimers.delete(taskId)
        }
        const idleTimer = this.idleDeferralTimers.get(taskId)
        if (idleTimer) {
          clearTimeout(idleTimer)
          this.idleDeferralTimers.delete(taskId)
        }
        if (wasPending) {
          const key = this.concurrencyManager.getConcurrencyKey(this.getRawConcurrencyKeyFromTask(task))
          const queue = this.queuesByKey.get(key)
          if (queue) {
            const index = queue.findIndex((item) => item.task.id === taskId)
            if (index !== -1) {
              queue.splice(index, 1)
              if (queue.length === 0) {
                this.queuesByKey.delete(key)
              }
            }
          }
        }
        this.cleanupPendingByParent(task)
        // Update continuation marker for CLI run mode
        if (task.parentSessionId) {
          this.updateBackgroundTaskMarker(task.parentSessionId)
        }
        this.markForNotification(task)
        this.enqueueNotificationForParent(task.parentSessionId, () => this.notifyParentSession(task)).catch((err) => {
          log("[background-agent] Error in notifyParentSession for stale-pruned task:", { taskId: task.id, error: err })
        })
      },
    })
  }

  private async checkAndInterruptStaleTasks(allStatuses: SessionStatusMap | undefined): Promise<void> {
    await checkAndInterruptStaleTasks({
      tasks: this.tasks.values(),
      client: this.client,
      directory: this.directory,
      config: this.config,
      concurrencyManager: this.concurrencyManager,
      notifyParentSession: (task) =>
        this.enqueueNotificationForParent(task.parentSessionId, () => this.notifyParentSession(task)),
      sessionStatuses: allStatuses,
      onTaskInterrupted: (task) => {
        this.clearFallbackRetryResultsForTask(task)
        removeTaskToastTracking(task.id)
      },
    })
  }

  private async verifySessionExists(sessionID: string): Promise<boolean> {
    return verifySessionStillExists(this.client, sessionID, this.directory)
  }

  private async failCrashedTask(task: BackgroundTask, errorMessage: string): Promise<void> {
    if (task.status === "cancelled") return

    if (task.currentAttemptID) {
      finalizeAttempt(task, task.currentAttemptID, "error", errorMessage)
    } else {
      task.status = "error"
      task.error = errorMessage
      task.completedAt = new Date()
    }
    this.clearFallbackRetryResultsForTask(task)
    if (task.rootSessionId) {
      this.unregisterRootDescendant(task.rootSessionId)
    }
    this.taskHistory.record(task.parentSessionId, {
      id: task.id,
      sessionID: task.sessionId,
      agent: task.agent,
      description: task.description,
      status: "error",
      category: task.category,
      startedAt: task.startedAt,
      completedAt: task.completedAt,
    })
    if (task.concurrencyKey) {
      this.concurrencyManager.release(task.concurrencyKey)
      task.concurrencyKey = undefined
    }

    const completionTimer = this.completionTimers.get(task.id)
    if (completionTimer) {
      clearTimeout(completionTimer)
      this.completionTimers.delete(task.id)
    }
    const idleTimer = this.idleDeferralTimers.get(task.id)
    if (idleTimer) {
      clearTimeout(idleTimer)
      this.idleDeferralTimers.delete(task.id)
    }

    this.cleanupPendingByParent(task)
    this.clearNotificationsForTask(task.id)
    removeTaskToastTracking(task.id)
    this.scheduleTaskRemoval(task.id)
    if (task.sessionId) {
      clearDelegatedChildSessionBootstrap(task.sessionId)
      SessionCategoryRegistry.remove(task.sessionId)
    }

    // Update continuation marker for CLI run mode
    if (task.parentSessionId) {
      this.updateBackgroundTaskMarker(task.parentSessionId)
    }

    this.markForNotification(task)
    this.enqueueNotificationForParent(task.parentSessionId, () => this.notifyParentSession(task)).catch((err) => {
      log("[background-agent] Error in notifyParentSession for crashed task:", { taskId: task.id, error: err })
    })
  }

  private async pollRunningTasks(): Promise<void> {
    if (this.nativeLifecycle) return
    if (this.preserveSessionsOnShutdown && this.shutdownTriggered) return
    if (this.pollingInFlight) return
    this.pollingInFlight = true
    try {
      let allStatuses: SessionStatusMap | undefined
      const sessionStatusMethod = this.client?.session?.status
      if (typeof sessionStatusMethod !== "function") {
        if (!this.loggedSessionStatusUnavailable) {
          log("[background-agent] Unable to poll session statuses:", {
            reason: "session.status unavailable",
          })
          this.loggedSessionStatusUnavailable = true
        }
      } else {
        try {
          const statusResult = await this.client.session.status()
          allStatuses = normalizeSDKResponse(statusResult, {})
        } catch (error) {
          if (!this.loggedSessionStatusUnavailable) {
            log("[background-agent] Error polling session statuses:", { error })
            this.loggedSessionStatusUnavailable = true
          }
        }
      }

      if (this.preserveSessionsOnShutdown && this.shutdownTriggered) return
      this.pruneStaleTasksAndNotifications(allStatuses)

      await this.checkAndInterruptStaleTasks(allStatuses)

      for (const task of this.tasks.values()) {
        if (task.status !== "running") continue

        const sessionID = task.sessionId
        if (!sessionID) continue

        try {
          const sessionStatus = allStatuses?.[sessionID]
          if (allStatuses !== undefined && sessionStatus?.type !== "retry") {
            clearProviderAutoRetryDeferral(task)
          }
          // Handle retry before checking running state
          if (sessionStatus?.type === "retry") {
            const retryMessage = typeof sessionStatus.message === "string" ? sessionStatus.message : undefined
            const retryStatusInfo: RetryStatusInfo = {
              attempt: sessionStatus.attempt,
              message: retryMessage,
              next: sessionStatus.next,
            }
            const autoRetryDeferral = getProviderAutoRetryDeferral(task, retryStatusInfo)
            if (autoRetryDeferral) {
              log("[background-agent] polling session.status retry deferred to provider auto-retry", {
                taskId: task.id,
                sessionID,
                retryAttempt: autoRetryDeferral.retryAttempt,
                providerRetryAttemptsBeforeFallback: autoRetryDeferral.providerRetryAttemptsBeforeFallback,
                retryMessage,
              })
              continue
            }
            const errorInfo = { name: "SessionRetry", message: retryMessage }
            await this.handleSessionErrorEvent({
              task,
              errorInfo,
              errorName: "SessionRetry",
              errorMessage: retryMessage ?? "Session entered retry state and no fallback retry was available.",
              source: "polling:session.status",
            })
            continue
          }

          // Only skip completion when session status is actively running.
          // Unknown or terminal statuses still need output/todo validation before completion.
          if (sessionStatus && isActiveSessionStatus(sessionStatus.type)) {
            task.consecutiveErroredIdlePolls = 0
            log("[background-agent] Session still running, relying on event-based progress:", {
              taskId: task.id,
              sessionID,
              sessionStatus: sessionStatus.type,
              toolCalls: task.progress?.toolCalls ?? 0,
            })
            continue
          }

          if (sessionStatus && sessionStatus.type !== "idle" && !isTerminalSessionStatus(sessionStatus.type)) {
            log("[background-agent] Unknown session status, treating as potentially idle:", {
              taskId: task.id,
              sessionID,
              sessionStatus: sessionStatus.type,
            })
          }

          if (allStatuses === undefined) {
            continue
          }

          // Session is idle or no longer in status response (completed/disappeared)
          const sessionGoneFromStatus = allStatuses !== undefined && !sessionStatus
          const sessionGoneThresholdReached =
            sessionGoneFromStatus && (task.consecutiveMissedPolls ?? 0) >= MIN_SESSION_GONE_POLLS
          const completionSource =
            sessionStatus?.type === "idle"
              ? "polling (idle status)"
              : sessionStatus && isTerminalSessionStatus(sessionStatus.type)
                ? `polling (terminal session status: ${sessionStatus.type})`
                : "polling (session gone from status)"
          const fallbackDispatchGeneration = task.fallbackDispatchGeneration
          const sessionOutput = await this.classifySessionOutput(sessionID, {
            sessionStatusType: sessionStatus?.type,
            fallbackDispatchedAt: task.fallbackDispatchedAt,
            outputSince: task.runOutputSince,
          })
          if (this.preserveSessionsOnShutdown && this.shutdownTriggered) return
          if (task.fallbackDispatchGeneration !== fallbackDispatchGeneration) continue
          switch (sessionOutput) {
            case "ready":
              break
            case "no-output": {
              const stoppedError =
                task.fallbackDispatchedAt === undefined ? await this.readStoppedSessionError(sessionID) : undefined
              if (stoppedError) {
                task.consecutiveErroredIdlePolls = (task.consecutiveErroredIdlePolls ?? 0) + 1
                if (task.consecutiveErroredIdlePolls >= MIN_ERRORED_IDLE_POLLS) {
                  await this.failCrashedTask(
                    task,
                    `Subagent session stopped on an error without producing output: ${stoppedError}`,
                  )
                }
                continue
              }
              task.consecutiveErroredIdlePolls = 0
              if (sessionGoneThresholdReached) {
                const sessionExists = await this.verifySessionExists(sessionID)
                if (!sessionExists) {
                  log("[background-agent] Session no longer exists (crashed), marking task as error:", task.id)
                  await this.failCrashedTask(
                    task,
                    "Subagent session no longer exists (process likely crashed). The session disappeared without producing any output.",
                  )
                  continue
                }

                task.consecutiveMissedPolls = 0
              }
              if (
                task.fallbackDispatchedAt !== undefined ||
                sessionStatus?.type === "idle" ||
                (sessionStatus && isTerminalSessionStatus(sessionStatus.type))
              ) {
                const source = `polling:session.${sessionStatus?.type ?? "missing"} no-output`
                const retried = await this.tryNoOutputIdleFallback(task, source)
                if (retried) {
                  log("[background-agent] Polling no-output fallback retry started:", task.id)
                  continue
                }
                await this.failNoOutputTask(task, source)
                continue
              }
              log("[background-agent] Polling idle/gone but no output yet, waiting:", task.id)
              continue
            }
            case "incomplete-latest-assistant": {
              if (sessionGoneThresholdReached) {
                const sessionExists = await this.verifySessionExists(sessionID)
                if (!sessionExists) {
                  log("[background-agent] Session no longer exists (crashed), marking task as error:", task.id)
                  await this.failCrashedTask(
                    task,
                    "Subagent session no longer exists (process likely crashed) while the latest assistant turn was incomplete.",
                  )
                  continue
                }

                task.consecutiveMissedPolls = 0
              }
              if (sessionStatus?.type === "idle" || (sessionStatus && isTerminalSessionStatus(sessionStatus.type))) {
                const retried = await this.tryNoOutputIdleFallback(
                  task,
                  `polling:session.${sessionStatus.type} incomplete-latest-assistant`,
                )
                if (retried) {
                  log("[background-agent] Polling incomplete-latest-assistant fallback retry started:", task.id)
                  continue
                }
              }
              log("[background-agent] Polling found incomplete latest assistant turn, waiting:", task.id)
              continue
            }
            case "awaiting-dispatch-output":
              log("[background-agent] Polling is awaiting output from the current fallback dispatch:", task.id)
              continue
            default: {
              const exhaustive: never = sessionOutput
              return exhaustive
            }
          }

          // Re-check status after async operation
          if (task.status !== "running" || task.fallbackDispatchGeneration !== fallbackDispatchGeneration) continue

          const hasIncompleteTodos = await this.checkSessionTodos(sessionID)
          if (task.status !== "running" || task.fallbackDispatchGeneration !== fallbackDispatchGeneration) continue
          if (hasIncompleteTodos) {
            log("[background-agent] Task has incomplete todos via polling, waiting:", task.id)
            continue
          }

          await this.tryCompleteTask(task, completionSource)
        } catch (error) {
          log("[background-agent] Poll error for task:", { taskId: task.id, error })
        }
      }

      if (!this.hasRunningTasks()) {
        this.stopPolling()
      }
    } finally {
      this.pollingInFlight = false
    }
  }

  /**
   * Shutdown the manager gracefully.
   * Cancels all pending concurrency waiters and clears timers.
   * Should be called when the plugin is unloaded.
   */
  async shutdown(): Promise<void> {
    if (this.shutdownTriggered) return
    this.shutdownTriggered = true
    this.nativeJobs?.stop()
    log("[background-agent] Shutting down BackgroundManager")
    this.stopPolling()
    const nativeLifecycle = this.nativeLifecycle
    if (nativeLifecycle) await Promise.all([...this.tasks.values()].map((task) => nativeLifecycle.save(task)))
    const retainedTaskIDs = new Set<string>()
    if (this.preserveSessionsOnShutdown) {
      for (const task of this.tasks.values()) {
        if (task.status !== "running" || !task.sessionId) continue
        retainBackgroundTaskForReload(task, this.directory)
        retainedTaskIDs.add(task.id)
      }
    }
    const trackedSessionIDs = new Set<string>()
    const abortRequests: Array<{ sessionID: string; promise: Promise<unknown> }> = []
    const queuedResumeParents = new Set<string>()

    // Abort all running sessions to prevent zombie processes (#1240)
    for (const task of this.tasks.values()) {
      if (task.pendingResume) {
        queuedResumeParents.add(task.parentSessionId)
        task.pendingResume = undefined
        task.status = "cancelled"
        task.completedAt = new Date()
        this.concurrencyManager.cancelWaiter(task.concurrencyGroup ?? task.agent, task.id)
        this.cleanupPendingByParent(task)
        removeTaskToastTracking(task.id)
        // Shutdown clears task history and rewrites these markers below; recording either here would be wiped by the same call.
      }
      if (task.sessionId) {
        trackedSessionIDs.add(task.sessionId)
      }

      if (task.status === "running" && task.sessionId && !retainedTaskIDs.has(task.id)) {
        abortRequests.push({
          sessionID: task.sessionId,
          promise: abortWithTimeout(this.client, task.sessionId),
        })
      }
    }

    if (abortRequests.length > 0) {
      const abortResults = await Promise.allSettled(abortRequests.map((request) => request.promise))
      for (const [index, abortResult] of abortResults.entries()) {
        if (abortResult.status === "fulfilled") continue

        log("[background-agent] Error aborting session during shutdown:", {
          error: abortResult.reason,
          sessionID: abortRequests[index]?.sessionID,
        })
      }
    }

    // Notify shutdown listeners (e.g., tmux cleanup)
    if (this.onShutdown) {
      try {
        await this.onShutdown()
      } catch (error) {
        log("[background-agent] Error in onShutdown callback:", error)
      }
    }

    // Release concurrency for all running tasks
    for (const task of this.tasks.values()) {
      if (TERMINAL_BACKGROUND_TASK_STATUSES.has(task.status)) {
        archiveBackgroundTask(task)
      } else if (!retainedTaskIDs.has(task.id)) {
        forgetBackgroundTask(task.id)
      }

      if (task.concurrencyKey) {
        this.concurrencyManager.release(task.concurrencyKey)
        task.concurrencyKey = undefined
      }
    }

    for (const timer of this.completionTimers.values()) {
      clearTimeout(timer)
    }
    this.completionTimers.clear()
    this.syncAttachedSessions.clear()
    this.activeSyncClaims.clear()

    for (const timer of this.idleDeferralTimers.values()) {
      clearTimeout(timer)
    }
    this.idleDeferralTimers.clear()

    if (this.preserveSessionsOnShutdown)
      retainParentWakesForReload(this.directory, this.parentWakeNotifier.getPendingParentWakes())
    this.parentWakeNotifier.shutdown()

    for (const sessionID of trackedSessionIDs) {
      subagentSessions.delete(sessionID)
      clearDelegatedChildSessionBootstrap(sessionID)
      SessionCategoryRegistry.remove(sessionID)
    }

    this.concurrencyManager.clear()
    const visibleParentSessionIDs = new Set([...this.tasks.values()].map((task) => task.parentSessionId))
    this.tasks.clear()
    this.tasksByParentSession.clear()
    for (const sessionID of visibleParentSessionIDs) this.visibleChanges.notify(sessionID)
    this.notifications.clear()
    this.pendingNotifications.clear()
    this.pendingByParent.clear()
    this.notificationQueueByParent.clear()
    for (const record of this.fallbackRetryResultsBySession.values()) {
      if (record.cleanupTimer) {
        clearTimeout(record.cleanupTimer)
      }
    }
    this.fallbackRetryResultsBySession.clear()
    this.rootDescendantCounts.clear()
    this.queuesByKey.clear()
    this.processingKeys.clear()
    this.taskHistory.clearAll()
    for (const parentSessionID of queuedResumeParents) {
      this.updateBackgroundTaskMarker(parentSessionID)
    }
    this.completedTaskSummaries.clear()
    this.unregisterProcessCleanup()
    log("[background-agent] Shutdown complete")
  }

  private enqueueNotificationForParent(
    parentSessionID: string | undefined,
    operation: () => Promise<void>,
  ): Promise<void> {
    if (!parentSessionID) {
      return operation()
    }

    const previous = this.notificationQueueByParent.get(parentSessionID) ?? Promise.resolve()
    const cleanupQueueEntry = (): void => {
      if (this.notificationQueueByParent.get(parentSessionID) === current) {
        this.notificationQueueByParent.delete(parentSessionID)
      }
    }

    const current = previous
      .catch((error) => {
        log("[background-agent] Continuing notification queue after previous failure:", {
          parentSessionID,
          error,
        })
      })
      .then(operation)

    this.notificationQueueByParent.set(parentSessionID, current)

    void current.then(cleanupQueueEntry, cleanupQueueEntry)

    return current
  }
}

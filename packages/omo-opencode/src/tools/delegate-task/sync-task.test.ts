/// <reference types="bun-types" />
import { describe, test, expect, beforeEach, afterEach, mock, spyOn } from "bun:test"

function clearRequireCache(modulePath: string): void {
  const resolvedPath = require.resolve(modulePath)
  if (require.cache?.[resolvedPath]) {
    delete require.cache[resolvedPath]
  }
}

type AddTaskArg = Parameters<import("../../features/task-toast-manager/manager").TaskToastManager["addTask"]>[0]
type CapturedMetadata = { title?: string; metadata: Record<string, unknown> }

describe("executeSyncTask - cleanup on error paths", () => {
  let removeTaskCalls: string[] = []
  let addTaskCalls: AddTaskArg[] = []
  let deleteCalls: string[] = []
  let addCalls: string[] = []
  let resetToastManager: (() => void) | null = null

  beforeEach(() => {
    const { __setTimingConfig } = require("./timing")
    __setTimingConfig({
      POLL_INTERVAL_MS: 10,
      MIN_STABILITY_TIME_MS: 0,
      STABILITY_POLLS_REQUIRED: 1,
      MAX_POLL_TIME_MS: 100,
    })

    removeTaskCalls = []
    addTaskCalls = []
    deleteCalls = []
    addCalls = []
    const { clearAllDelegatedChildSessionBootstrap } = require("../../shared/delegated-child-session-bootstrap")
    clearAllDelegatedChildSessionBootstrap()

    clearRequireCache("./sync-task")

    const {
      initTaskToastManager,
      _resetTaskToastManagerForTesting,
    } = require("../../features/task-toast-manager/manager")
    _resetTaskToastManagerForTesting()
    resetToastManager = _resetTaskToastManagerForTesting

    const toastManager = initTaskToastManager({
      tui: { showToast: mock(() => Promise.resolve()) },
    })

    spyOn(toastManager, "addTask").mockImplementation((task: AddTaskArg) => {
      addTaskCalls.push(task)
    })
    spyOn(toastManager, "removeTask").mockImplementation((id: string) => {
      removeTaskCalls.push(id)
    })

    const { subagentSessions, syncSubagentSessions } = require("../../features/claude-code-session-state")
    subagentSessions.clear()
    syncSubagentSessions.clear()
    const addSubagentSession = subagentSessions.add.bind(subagentSessions)
    const deleteSubagentSession = subagentSessions.delete.bind(subagentSessions)
    spyOn(subagentSessions, "add").mockImplementation((id: string) => {
      addCalls.push(id)
      return addSubagentSession(id)
    })
    spyOn(subagentSessions, "delete").mockImplementation((id: string) => {
      deleteCalls.push(id)
      return deleteSubagentSession(id)
    })
  })

  afterEach(() => {
    const { __resetTimingConfig } = require("./timing")
    __resetTimingConfig()

    mock.restore()
    const { subagentSessions, syncSubagentSessions } = require("../../features/claude-code-session-state")
    subagentSessions.clear()
    syncSubagentSessions.clear()
    resetToastManager?.()
    resetToastManager = null
    const { clearAllDelegatedChildSessionBootstrap } = require("../../shared/delegated-child-session-bootstrap")
    clearAllDelegatedChildSessionBootstrap()
  })

  test("cleans up toast and subagentSessions when fetchSyncResult returns ok: false", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => null,
      fetchSyncResult: async () => ({ ok: false as const, error: "Fetch failed" }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when - executeSyncTask with fetchSyncResult failing
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then - should return error and cleanup resources
    expect(result).toBe("Fetch failed")
    expect(removeTaskCalls.length).toBe(1)
    expect(removeTaskCalls[0]).toBe("sync_ses_test")
    expect(deleteCalls.length).toBe(1)
    expect(deleteCalls[0]).toBe("ses_test_12345678")
  })

  test("rolls back reserved descendant quota when sync session creation fails", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")

    const commit = mock(() => 1)
    const rollback = mock(() => {})
    const reserveSubagentSpawn = mock(async () => ({
      spawnContext: { rootSessionID: "parent-session", parentDepth: 0, childDepth: 1 },
      descendantCount: 1,
      commit,
      rollback,
      release: mock(() => {}),
    }))

    const deps = {
      createSyncSession: async () => ({ ok: false as const, error: "Failed to create session" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => null,
      fetchSyncResult: async () => ({ ok: true as const, textContent: "Result" }),
      getSyncMessageCount: async () => ({ ok: true as const, count: 0 }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      manager: { reserveSubagentSpawn },
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then
    expect(result).toBe("Failed to create session")
    expect(reserveSubagentSpawn).toHaveBeenCalledWith("parent-session")
    expect(commit).toHaveBeenCalledTimes(0)
    expect(rollback).toHaveBeenCalledTimes(1)
  })

  test("recovers from MessageAbortedError poll error when result already exists", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => "MessageAbortedError: aborted by user",
      fetchSyncResult: async () => ({ ok: true as const, textContent: "Result" }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when - executeSyncTask with MessageAbortedError poll error
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then - should recover via fetchSyncResult and cleanup resources
    expect(result).toContain("Task completed in")
    expect(result).toContain("Result")
    expect(removeTaskCalls.length).toBe(1)
    expect(removeTaskCalls[0]).toBe("sync_ses_test")
    expect(deleteCalls.length).toBe(1)
    expect(deleteCalls[0]).toBe("ses_test_12345678")
  })

  test("recovers from canonical aborted-operation message", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => "The operation was aborted.",
      fetchSyncResult: async () => ({ ok: true as const, textContent: "Recovered result" }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then
    expect(result).toContain("Task completed in")
    expect(result).toContain("Recovered result")
  })

  test("does not recover from non-abort poll error containing abort-like words", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")
    let fetchSyncResultCalled = false

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => "Task aborted: subagent exceeded 5 assistant turns without completing",
      fetchSyncResult: async () => {
        fetchSyncResultCalled = true
        return { ok: true as const, textContent: "unexpected" }
      },
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then
    expect(result).toBe("Task aborted: subagent exceeded 5 assistant turns without completing")
    expect(fetchSyncResultCalled).toBe(false)
  })

  test("returns abort poll error when recovery fetch has no result", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")

    let fetchSyncResultCalled = false

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => "MessageAbortedError: aborted by user",
      fetchSyncResult: async () => {
        fetchSyncResultCalled = true
        return { ok: false as const, error: "No assistant response found" }
      },
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then
    expect(result).toBe("MessageAbortedError: aborted by user")
    expect(fetchSyncResultCalled).toBe(true)
    expect(removeTaskCalls.length).toBe(1)
    expect(deleteCalls.length).toBe(1)
  })

  test("#given fallback chain set #when sendSyncPrompt fails #then retries with next model", async () => {
    //#given
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")
    const attemptedModels: Array<{ providerID: string; modelID: string; variant?: string } | undefined> = []

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async (
        _client: unknown,
        input: { categoryModel?: { providerID: string; modelID: string; variant?: string } },
      ) => {
        attemptedModels.push(input.categoryModel)
        return attemptedModels.length === 1 ? "Initial failure" : null
      },
      pollSyncSession: async () => null,
      fetchSyncResult: async () => ({ ok: true as const, textContent: "Result" }),
      getSyncMessageCount: async () => ({ ok: true as const, count: 0 }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    const initialModel = {
      providerID: "anthropic",
      modelID: "claude-opus-4-7",
      variant: "max",
    }
    const fallbackChain = [
      { providers: ["anthropic"], model: "claude-opus-4-7", variant: "max" },
      { providers: ["opencode-go"], model: "kimi-k2.6" },
    ]

    //#when
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      initialModel,
      undefined,
      undefined,
      fallbackChain,
      deps,
    )

    //#then
    expect(result).toContain("Task completed")
    expect(result).toContain("Model: opencode-go/kimi-k2.6")
    expect(attemptedModels).toEqual([
      { providerID: "anthropic", modelID: "claude-opus-4-7", variant: "max" },
      { providerID: "opencode-go", modelID: "kimi-k2.6", variant: undefined },
    ])
  })

  test("#given fallback chain exhausted #when all retries fail #then returns final error", async () => {
    //#given
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")
    const attemptedModels: Array<{ providerID: string; modelID: string; variant?: string } | undefined> = []
    const promptErrors = ["Initial failure", "Second failure", "Final failure"]

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async (
        _client: unknown,
        input: { categoryModel?: { providerID: string; modelID: string; variant?: string } },
      ) => {
        attemptedModels.push(input.categoryModel)
        return promptErrors[attemptedModels.length - 1] ?? "Unexpected extra retry"
      },
      pollSyncSession: async () => null,
      fetchSyncResult: async () => ({ ok: true as const, textContent: "Result" }),
      getSyncMessageCount: async () => ({ ok: true as const, count: 0 }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    const initialModel = {
      providerID: "anthropic",
      modelID: "claude-opus-4-7",
      variant: "max",
    }
    const fallbackChain = [
      { providers: ["anthropic"], model: "claude-opus-4-7", variant: "max" },
      { providers: ["opencode-go"], model: "kimi-k2.6" },
      { providers: ["openai"], model: "gpt-5.4", variant: "medium" },
    ]

    //#when
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      initialModel,
      undefined,
      undefined,
      fallbackChain,
      deps,
    )

    //#then
    expect(result).toBe("Final failure")
    expect(attemptedModels).toEqual([
      { providerID: "anthropic", modelID: "claude-opus-4-7", variant: "max" },
      { providerID: "opencode-go", modelID: "kimi-k2.6", variant: undefined },
      { providerID: "openai", modelID: "gpt-5.4", variant: "medium" },
    ])
  })

  test("#given sync prompt fallback is blocked by the prompt gate #when retrying prompt fallback #then preserves the original prompt error", async () => {
    //#given
    const { retrySyncPromptWithFallbacks } = require("./sync-task-fallback")
    const sendPrompt = mock(async () => "promptAsync skipped by gate: reserved")
    const initialModel = {
      providerID: "anthropic",
      modelID: "claude-opus-4-7",
      variant: "max",
    }

    //#when
    const result = await retrySyncPromptWithFallbacks({
      sessionID: "ses_gate_reserved",
      initialError: "JSON Parse error: Unexpected EOF",
      categoryModel: initialModel,
      fallbackChain: [
        { providers: ["anthropic"], model: "claude-opus-4-7", variant: "max" },
        { providers: ["openai"], model: "gpt-5.4", variant: "medium" },
      ],
      sendPrompt,
    })

    //#then
    expect(result.promptError).toBe("JSON Parse error: Unexpected EOF")
    expect(result.categoryModel).toEqual(initialModel)
    expect(sendPrompt).toHaveBeenCalledTimes(1)
  })

  test("cleans up toast and subagentSessions on successful completion", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => null,
      fetchSyncResult: async () => ({ ok: true as const, textContent: "Result" }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const commit = mock(() => 1)
    const rollback = mock(() => {})
    const release = mock(() => {})

    const mockExecutorCtx = {
      manager: {
        reserveSubagentSpawn: mock(async () => ({
          spawnContext: { rootSessionID: "parent-session", parentDepth: 0, childDepth: 1 },
          descendantCount: 1,
          commit,
          rollback,
          release,
        })),
      },
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when - executeSyncTask completes successfully
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then - should complete and cleanup resources
    expect(result).toContain("Task completed")
    expect(mockExecutorCtx.manager.reserveSubagentSpawn).toHaveBeenCalledWith("parent-session")
    expect(commit).toHaveBeenCalledTimes(1)
    expect(rollback).toHaveBeenCalledTimes(0)
    expect(release).toHaveBeenCalledTimes(1)
    expect(removeTaskCalls.length).toBe(1)
    expect(removeTaskCalls[0]).toBe("sync_ses_test")
    expect(deleteCalls.length).toBe(1)
    expect(deleteCalls[0]).toBe("ses_test_12345678")
  })

  test("retries same sync session on retryable runtime session error using next fallback model", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ignored" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")
    const createdSessions: string[] = []
    const createSessionInputs: Array<{ category?: string }> = []
    const attemptedModels: Array<{ providerID: string; modelID: string; variant?: string } | undefined> = []
    const polledSessions: string[] = []
    let pollCount = 0

    const deps = {
      createSyncSession: async (_client: unknown, input: { category?: string }) => {
        createSessionInputs.push(input)
        const sessionID = createdSessions.length === 0 ? "ses_first" : "ses_second"
        createdSessions.push(sessionID)
        return { ok: true as const, sessionID }
      },
      sendSyncPrompt: async (
        _client: unknown,
        input: { categoryModel?: { providerID: string; modelID: string; variant?: string } },
      ) => {
        attemptedModels.push(input.categoryModel)
        return null
      },
      pollSyncSession: async (_ctx: unknown, _client: unknown, input: { sessionID: string }) => {
        polledSessions.push(input.sessionID)
        pollCount++
        return pollCount === 1 ? "Forbidden: Selected provider is forbidden" : null
      },
      fetchSyncResult: async (_client: unknown, sessionID: string) => ({
        ok: true as const,
        textContent: `Result from ${sessionID}`,
      }),
      getSyncMessageCount: async () => ({ ok: true as const, count: 0 }),
    }

    const metadataCalls: CapturedMetadata[] = []
    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: (input: { title?: string; metadata?: Record<string, unknown> }) => {
        metadataCalls.push(input as CapturedMetadata)
      },
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
      modelFallbackControllerAccessor: {
        setSessionFallbackChain: () => {},
        clearSessionFallbackChain: () => {},
      },
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "quick",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    const initialModel = {
      providerID: "genai-proxy-openai",
      modelID: "gpt-5.6-luna-fast",
      variant: undefined,
    }
    const fallbackChain = [
      { providers: ["genai-proxy-openai"], model: "gpt-5.6-luna-fast" },
      { providers: ["genai-proxy-aws"], model: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
    ]

    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "sisyphus-junior",
      initialModel,
      undefined,
      undefined,
      fallbackChain,
      deps,
    )

    expect(createdSessions).toEqual(["ses_first"])
    expect(createSessionInputs).toHaveLength(1)
    expect(createSessionInputs[0]?.category).toBe("quick")
    expect(polledSessions).toEqual(["ses_first", "ses_first"])
    expect(attemptedModels).toEqual([
      { providerID: "genai-proxy-openai", modelID: "gpt-5.6-luna-fast", variant: undefined },
      { providerID: "genai-proxy-aws", modelID: "us.anthropic.claude-haiku-4-5-20251001-v1:0", variant: undefined },
    ])
    expect(result).toContain("Result from ses_first")
    expect(deleteCalls).toContain("ses_first")
    expect(deleteCalls).not.toContain("ses_second")

    const finalMetadata = metadataCalls[metadataCalls.length - 1]
    expect(finalMetadata.metadata.sessionId).toBe("ses_first")
    expect(finalMetadata.metadata.taskId).toBe("ses_first")
    expect(finalMetadata.metadata.model).toEqual({
      providerID: "genai-proxy-aws",
      modelID: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      variant: undefined,
    })
  })

  test("#given sync poll hits subscription quota exhaustion #when a fallback chain exists #then retries on the next fallback model", async () => {
    //#given
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ignored" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")
    const { shouldRetryError } = require("../../shared/model-error-classifier")
    const createdSessions: string[] = []
    const attemptedModels: Array<{ providerID: string; modelID: string; variant?: string } | undefined> = []
    const polledSessions: string[] = []
    let pollCount = 0

    const pollError = "Subscription quota exceeded. You can continue using free models."
    const deps = {
      createSyncSession: async () => {
        const sessionID = createdSessions.length === 0 ? "ses_quota_primary" : "ses_quota_fallback"
        createdSessions.push(sessionID)
        return { ok: true as const, sessionID }
      },
      sendSyncPrompt: async (
        _client: unknown,
        input: { categoryModel?: { providerID: string; modelID: string; variant?: string } },
      ) => {
        attemptedModels.push(input.categoryModel)
        return null
      },
      pollSyncSession: async (_ctx: unknown, _client: unknown, input: { sessionID: string }) => {
        polledSessions.push(input.sessionID)
        pollCount++
        return pollCount === 1 ? pollError : null
      },
      fetchSyncResult: async (_client: unknown, sessionID: string) => ({
        ok: true as const,
        textContent: `Result from ${sessionID}`,
      }),
      getSyncMessageCount: async () => ({ ok: true as const, count: 0 }),
      isProviderExhaustionFallbackEligible: (error: { message?: string }) => error.message === pollError,
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }
    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
      modelFallbackControllerAccessor: {
        setSessionFallbackChain: () => {},
        clearSessionFallbackChain: () => {},
      },
    }
    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "quick",
      load_skills: [],
      run_in_background: false,
      command: null,
    }
    const initialModel = {
      providerID: "anthropic",
      modelID: "claude-sonnet-4-6",
      variant: undefined,
    }
    const fallbackChain = [
      { providers: ["anthropic"], model: "claude-sonnet-4-6" },
      { providers: ["openai"], model: "gpt-5.4", variant: "medium" },
    ]

    //#when
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "sisyphus-junior",
      initialModel,
      undefined,
      undefined,
      fallbackChain,
      deps,
    )

    //#then
    expect(shouldRetryError({ message: pollError })).toBe(true)
    expect(createdSessions).toEqual(["ses_quota_primary"])
    expect(polledSessions).toEqual(["ses_quota_primary", "ses_quota_primary"])
    expect(attemptedModels).toEqual([
      { providerID: "anthropic", modelID: "claude-sonnet-4-6", variant: undefined },
      { providerID: "openai", modelID: "gpt-5.4", variant: "medium" },
    ])
    expect(result).toContain("Result from ses_quota_primary")
  })

  test("#given no fallback chain #when poll returns retryable runtime error #then returns poll error without creating retry session", async () => {
    //#given
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ignored" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")
    const createdSessions: string[] = []
    const polledSessions: string[] = []

    const deps = {
      createSyncSession: async () => {
        const sessionID = createdSessions.length === 0 ? "ses_first" : "ses_second"
        createdSessions.push(sessionID)
        return { ok: true as const, sessionID }
      },
      sendSyncPrompt: async () => null,
      pollSyncSession: async (_ctx: unknown, _client: unknown, input: { sessionID: string }) => {
        polledSessions.push(input.sessionID)
        return "Forbidden: Selected provider is forbidden"
      },
      fetchSyncResult: async () => ({ ok: true as const, textContent: "unused" }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "quick",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "sisyphus-junior",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then
    expect(result).toBe("Forbidden: Selected provider is forbidden")
    expect(createdSessions).toEqual(["ses_first"])
    expect(polledSessions).toEqual(["ses_first"])
    expect(deleteCalls).toContain("ses_first")
  })

  test("registers child-session bootstrap before sync prompt and clears it after completion", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ignored" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")
    const { getDelegatedChildSessionBootstrap } = require("../../shared/delegated-child-session-bootstrap")
    const observedBootstrapPrompts: string[] = []
    const observedBootstrapSystems: Array<string | undefined> = []
    const observedBootstrapTools: Array<Record<string, boolean> | undefined> = []

    const deps = {
      createSyncSession: async () => ({ ok: true as const, sessionID: "ses_bootstrap_sync" }),
      sendSyncPrompt: async (_client: unknown, input: { sessionID: string }) => {
        const bootstrap = getDelegatedChildSessionBootstrap(input.sessionID)
        observedBootstrapPrompts.push(bootstrap?.retryParts[0]?.text ?? "")
        observedBootstrapSystems.push(bootstrap?.system)
        observedBootstrapTools.push(bootstrap?.tools)
        return null
      },
      pollSyncSession: async () => null,
      fetchSyncResult: async () => ({ ok: true as const, textContent: "sync result" }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
      modelFallbackControllerAccessor: {
        setSessionFallbackChain: () => {},
        clearSessionFallbackChain: () => {},
      },
    }

    const args = {
      prompt: "sync bootstrap prompt",
      description: "sync bootstrap task",
      category: "quick",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "sisyphus-junior",
      undefined,
      "sync delegated skill system",
      undefined,
      undefined,
      deps,
    )

    expect(result).toContain("sync result")
    expect(observedBootstrapPrompts[0]).toContain("sync bootstrap prompt")
    expect(observedBootstrapSystems[0]).toBe("sync delegated skill system")
    expect(observedBootstrapTools[0]?.question).toBe(false)
    expect(observedBootstrapTools[0]?.call_omo_agent).toBe(true)
    expect(getDelegatedChildSessionBootstrap("ses_bootstrap_sync")).toBeUndefined()
  })

  test("reuses sync session side effects when retrying with a fallback model", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ignored" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")
    const createdSessions: string[] = []
    const attemptedModels: Array<{ providerID: string; modelID: string; variant?: string } | undefined> = []
    const polledSessions: string[] = []
    const onSyncSessionCreated = mock(async (_event: unknown) => {})
    let pollCount = 0

    const deps = {
      createSyncSession: async () => {
        const sessionID = createdSessions.length === 0 ? "ses_first" : "ses_second"
        createdSessions.push(sessionID)
        return { ok: true as const, sessionID }
      },
      sendSyncPrompt: async (
        _client: unknown,
        input: { categoryModel?: { providerID: string; modelID: string; variant?: string } },
      ) => {
        attemptedModels.push(input.categoryModel)
        return null
      },
      pollSyncSession: async (_ctx: unknown, _client: unknown, input: { sessionID: string }) => {
        polledSessions.push(input.sessionID)
        pollCount++
        return pollCount === 1 ? "Forbidden: Selected provider is forbidden" : null
      },
      fetchSyncResult: async (_client: unknown, sessionID: string) => ({
        ok: true as const,
        textContent: `Result from ${sessionID}`,
      }),
      getSyncMessageCount: async () => ({ ok: true as const, count: 0 }),
    }

    const metadataCalls: CapturedMetadata[] = []
    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: (input: { title?: string; metadata?: Record<string, unknown> }) => {
        metadataCalls.push(input as CapturedMetadata)
      },
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated,
      modelFallbackControllerAccessor: {
        setSessionFallbackChain: () => {},
        clearSessionFallbackChain: () => {},
      },
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "quick",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    const initialModel = {
      providerID: "genai-proxy-openai",
      modelID: "gpt-5.6-luna-fast",
      variant: undefined,
    }
    const fallbackChain = [
      { providers: ["genai-proxy-openai"], model: "gpt-5.6-luna-fast" },
      { providers: ["genai-proxy-aws"], model: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
    ]

    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "sisyphus-junior",
      initialModel,
      undefined,
      undefined,
      fallbackChain,
      deps,
    )

    expect(createdSessions).toEqual(["ses_first"])
    expect(polledSessions).toEqual(["ses_first", "ses_first"])
    expect(attemptedModels).toMatchObject([
      { providerID: "genai-proxy-openai", modelID: "gpt-5.6-luna-fast", variant: undefined },
      { providerID: "genai-proxy-aws", modelID: "us.anthropic.claude-haiku-4-5-20251001-v1:0", variant: undefined },
    ])
    expect(result).toContain("Result from ses_first")
    expect(onSyncSessionCreated.mock.calls.map((call: unknown[]) => call[0])).toEqual([
      { sessionID: "ses_first", parentID: "parent-session", title: "test task" },
    ])
    expect(addTaskCalls.map((task) => task.sessionID)).toEqual(["ses_first"])
    expect(addTaskCalls.map((task) => task.id)).toEqual(["sync_ses_firs"])
  })

  test("publishes latest retry session metadata when final retry still fails", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ignored" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")
    const createdSessions: string[] = []
    const polledSessions: string[] = []
    let pollCount = 0

    const deps = {
      createSyncSession: async () => {
        const sessionID = createdSessions.length === 0 ? "ses_first" : "ses_second"
        createdSessions.push(sessionID)
        return { ok: true as const, sessionID }
      },
      sendSyncPrompt: async () => null,
      pollSyncSession: async (_ctx: unknown, _client: unknown, input: { sessionID: string }) => {
        polledSessions.push(input.sessionID)
        pollCount++
        return pollCount === 1 ? "Forbidden: Selected provider is forbidden" : "Final retry failed"
      },
      fetchSyncResult: async () => ({ ok: true as const, textContent: "unused" }),
      getSyncMessageCount: async () => ({ ok: true as const, count: 0 }),
    }

    const metadataCalls: CapturedMetadata[] = []
    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: (input: { title?: string; metadata?: Record<string, unknown> }) => {
        metadataCalls.push(input as CapturedMetadata)
      },
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
      modelFallbackControllerAccessor: {
        setSessionFallbackChain: () => {},
        clearSessionFallbackChain: () => {},
      },
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "quick",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    const initialModel = {
      providerID: "genai-proxy-openai",
      modelID: "gpt-5.6-luna-fast",
      variant: undefined,
    }
    const fallbackChain = [
      { providers: ["genai-proxy-openai"], model: "gpt-5.6-luna-fast" },
      { providers: ["genai-proxy-aws"], model: "us.anthropic.claude-haiku-4-5-20251001-v1:0" },
    ]

    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "sisyphus-junior",
      initialModel,
      undefined,
      undefined,
      fallbackChain,
      deps,
    )

    expect(result).toBe("Final retry failed")
    expect(createdSessions).toEqual(["ses_first"])
    expect(polledSessions).toEqual(["ses_first", "ses_first"])
    const finalMetadata = metadataCalls[metadataCalls.length - 1]
    expect(finalMetadata.metadata.sessionId).toBe("ses_first")
    expect(finalMetadata.metadata.taskId).toBe("ses_first")
    expect(finalMetadata.metadata.model).toEqual({
      providerID: "genai-proxy-aws",
      modelID: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      variant: undefined,
    })
  })

  test("depth regression: blocks spawn when reserveSubagentSpawn throws depth limit error", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")

    const reserveSubagentSpawn = mock(async () => {
      throw new Error(
        "Subagent spawn blocked: child depth 4 exceeds background_task.maxDepth=3. Parent session: parent. Root session: root. Continue in an existing subagent session instead of spawning another.",
      )
    })

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => null,
      fetchSyncResult: async () => ({ ok: true as const, textContent: "Result" }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      manager: { reserveSubagentSpawn },
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when - executeSyncTask is called from a session at max depth
    const result = await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then - should propagate the depth limit error and NOT create the session
    expect(result).toContain("Subagent spawn blocked")
    expect(result).toContain("child depth 4")
    expect(result).toContain("maxDepth=3")
    expect(reserveSubagentSpawn).toHaveBeenCalledWith("parent-session")
    expect(addCalls.length).toBe(0)
  })

  test("depth regression: does not silently fall back to childDepth: 1 when manager methods are present", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")

    let reservedDepth: number | undefined
    const commit = mock(() => 1)
    const rollback = mock(() => {})
    const reserveSubagentSpawn = mock(async () => {
      // Return a depth that proves the real manager was consulted
      reservedDepth = 3
      return {
        spawnContext: { rootSessionID: "root", parentDepth: 2, childDepth: 3 },
        descendantCount: 5,
        commit,
        rollback,
        release: mock(() => {}),
      }
    })

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => null,
      fetchSyncResult: async () => ({ ok: true as const, textContent: "Result" }),
    }

    const metadataCalls: CapturedMetadata[] = []
    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: (input: { title?: string; metadata?: Record<string, unknown> }) => {
        metadataCalls.push(input as CapturedMetadata)
      },
    }

    const mockExecutorCtx = {
      manager: { reserveSubagentSpawn },
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: null,
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    //#when
    await executeSyncTask(
      args,
      mockCtx,
      mockExecutorCtx,
      {
        sessionID: "parent-session",
      },
      "test-agent",
      undefined,
      undefined,
      undefined,
      undefined,
      deps,
    )

    //#then - the spawnDepth recorded in metadata MUST match what reserveSubagentSpawn returned
    expect(reservedDepth).toBe(3)
    const taskMeta = metadataCalls.find((c) => c.metadata?.spawnDepth !== undefined)
    expect(taskMeta).toBeDefined()
    if (!taskMeta) {
      throw new Error("Expected metadata call with spawnDepth")
    }
    expect(taskMeta.metadata.spawnDepth).toBe(3) // NOT 1 (the fallback value)
  })

  test("does not block when onSyncSessionCreated never resolves", async () => {
    const mockClient = {
      session: {
        create: async () => ({ data: { id: "ses_test_12345678" } }),
      },
    }

    const { executeSyncTask } = require("./sync-task")

    const deps = {
      createSyncSession: async () => ({ ok: true, sessionID: "ses_test_12345678" }),
      sendSyncPrompt: async () => null,
      pollSyncSession: async () => null,
      fetchSyncResult: async () => ({ ok: true as const, textContent: "Result" }),
    }

    const mockCtx = {
      sessionID: "parent-session",
      callID: "call-123",
      metadata: () => {},
    }

    const mockExecutorCtx = {
      client: mockClient,
      directory: "/tmp",
      onSyncSessionCreated: async () => new Promise(() => {}),
    }

    const args = {
      prompt: "test prompt",
      description: "test task",
      category: "test",
      load_skills: [],
      run_in_background: false,
      command: null,
    }

    const result = await Promise.race([
      executeSyncTask(
        args,
        mockCtx,
        mockExecutorCtx,
        {
          sessionID: "parent-session",
        },
        "test-agent",
        undefined,
        undefined,
        undefined,
        undefined,
        deps,
      ),
      new Promise((_, reject) => {
        setTimeout(() => {
          reject(new Error("onSyncSessionCreated was awaited and blocked execution"))
        }, 500)
      }),
    ])

    expect(result).toContain("Task completed")
  })
})

describe("completed sync task background continuation", () => {
  test.each(["none", "prompt", "poll"])(
    "resumes the completed sync session with its final identity after %s fallback",
    async (fallback) => {
      // given: a real sync execution and manager, with only SDK I/O and sync waiting replaced
      const { executeSyncTask } = require("./sync-task")
      const { executeBackgroundContinuation } = require("./background-continuation")
      const { syncTaskDeps } = require("./sync-task-deps")
      const { BackgroundManager } = require("../../features/background-agent/manager")
      const { clearBackgroundTaskRegistryForTesting } = require("../../features/background-agent/task-registry")
      const { releaseAllPromptAsyncReservationsForTesting } = require("../../hooks/shared/prompt-async-gate")
      const { handedBackSyncSessions } = require("../../features/claude-code-session-state")
      const { clearAllDelegatedChildSessionBootstrap } = require("../../shared/delegated-child-session-bootstrap")
      clearBackgroundTaskRegistryForTesting()
      const sessionID = `ses_sync_retention_${fallback}`
      const parentSessionID = "ses_sync_retention_parent"
      const originalModel = { providerID: "openai", modelID: "gpt-6.1-terra", variant: "high", reasoningEffort: "high" }
      const fallbackModel = {
        providerID: "anthropic",
        modelID: "claude-opus-4-8",
        variant: "max",
        reasoningEffort: "medium",
      }
      const expectedModel = fallback === "none" ? originalModel : fallbackModel
      const create = mock(async () => ({ data: { id: sessionID } }))
      const promptAsync = mock(async (_input: { path: { id: string }; body: Record<string, unknown> }) => ({}))
      const client = {
        session: {
          get: async ({ path }: { path: { id: string } }) => ({
            data: { id: path.id, parentID: path.id === sessionID ? parentSessionID : undefined, directory: "/tmp" },
          }),
          create,
          status: async () => ({ data: {} }),
          messages: async () => ({ data: [] }),
          promptAsync,
          abort: async () => ({}),
        },
      }
      const manager = new BackgroundManager({ pluginContext: { client, directory: "/tmp" } })
      const executorCtx = { client, manager, directory: "/tmp" }
      const metadataCalls: CapturedMetadata[] = []
      const ctx = {
        sessionID: parentSessionID,
        callID: `call_retention_${fallback}`,
        abort: new AbortController().signal,
        metadata: (input: CapturedMetadata) => {
          metadataCalls.push(input)
        },
      }
      const parentContext = {
        sessionID: parentSessionID,
        messageID: "msg_parent",
        agent: "sisyphus",
        model: { providerID: "parent", modelID: "must-not-be-used" },
      }
      const args = {
        prompt: "finish the task",
        description: "sync retention",
        category: "deep-low",
        run_in_background: false,
        load_skills: [],
      }
      let prompts = 0
      let polls = 0
      try {
        const completed = await executeSyncTask(
          args,
          ctx,
          executorCtx,
          parentContext,
          "sisyphus-junior",
          originalModel,
          undefined,
          undefined,
          [
            {
              providers: ["openai"],
              model: originalModel.modelID,
              variant: originalModel.variant,
              reasoningEffort: originalModel.reasoningEffort,
            },
            {
              providers: ["anthropic"],
              model: fallbackModel.modelID,
              variant: fallbackModel.variant,
              reasoningEffort: fallbackModel.reasoningEffort,
            },
          ],
          {
            ...syncTaskDeps,
            sendSyncPrompt: async () => (++prompts === 1 && fallback === "prompt" ? "rate limit exceeded" : null),
            pollSyncSession: async () => (++polls === 1 && fallback === "poll" ? "rate limit exceeded" : null),
            fetchSyncResult: async () => ({ ok: true, textContent: "finished" }),
          },
        )
        expect(completed).toContain(`session_id: ${sessionID}`)
        expect(metadataCalls.at(-1)?.metadata.model).toMatchObject({
          providerID: expectedModel.providerID,
          modelID: expectedModel.modelID,
        })
        const returnedSessionID = completed.match(/session_id: (\S+)/)?.[1]

        // when: the parent continues the returned session in the background with a different caller agent hint
        const continued = await executeBackgroundContinuation(
          {
            ...args,
            task_id: returnedSessionID,
            subagent_type: "oracle",
            prompt: "continue the same task",
            run_in_background: true,
          },
          ctx,
          executorCtx,
          parentContext,
        )

        // then: the existing claim/adopt/resume path dispatches once, using the original agent and final model
        expect(continued).toContain("Background task continued.")
        expect(promptAsync).toHaveBeenCalledTimes(1)
        expect(promptAsync.mock.calls[0]?.[0]).toMatchObject({
          path: { id: sessionID },
          body: {
            agent: "sisyphus-junior",
            model: { providerID: expectedModel.providerID, modelID: expectedModel.modelID },
            variant: expectedModel.variant,
          },
        })
        expect(manager.findBySession(sessionID)).toMatchObject({
          sessionId: sessionID,
          parentSessionId: parentSessionID,
          agent: "sisyphus-junior",
          model: expectedModel,
          category: "deep-low",
          status: "running",
        })
        expect(create).toHaveBeenCalledTimes(1)
        expect(metadataCalls.at(-1)?.metadata).toMatchObject({
          run_in_background: true,
          sessionId: sessionID,
          agent: "sisyphus-junior",
        })
      } finally {
        await manager.shutdown()
        releaseAllPromptAsyncReservationsForTesting()
        clearBackgroundTaskRegistryForTesting()
        clearAllDelegatedChildSessionBootstrap()
        handedBackSyncSessions.delete(sessionID)
      }
    },
  )
})

export {}

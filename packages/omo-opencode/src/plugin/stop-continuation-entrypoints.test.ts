import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { OhMyOpenCodeConfigSchema, type OhMyOpenCodeConfig } from "../config"
import { loadBuiltinCommands } from "../features/builtin-commands"
import { addBoulderWork, createBoulderState, readBoulderState, writeBoulderState } from "../features/boulder-state"
import type { PluginContext } from "./types"
import type { Todo } from "../hooks/todo-continuation-enforcer/types"
import { createStopContinuationGuardHook } from "../hooks/stop-continuation-guard"
import { readContinuationMarker, setContinuationMarkerSource } from "../features/run-continuation-state"
import { createFakePluginContext } from "../v2/fake-plugin-context"
import { createCommandExecutor } from "../v2/config-bridge/create-command-executor"
import { installToolHooks } from "../v2/tool-hooks"
import { registerPromptHook } from "../v2/prompt-hook"
import { createChatMessageHandler } from "./chat-message"
import { createCommandExecuteBeforeHandler } from "./command-execute-before"
import { createToolExecuteBeforeHandler } from "./tool-execute-before"

type StopCalls = {
  readonly stoppedSessions: string[]
  readonly cancelledCountdowns: string[]
  readonly clearedGoals: string[]
}

function createStopHooks(directory: string): {
  readonly calls: StopCalls
  readonly hooks: Record<string, unknown>
  readonly guard: ReturnType<typeof createStopContinuationGuardHook>
} {
  const calls: StopCalls = {
    stoppedSessions: [],
    cancelledCountdowns: [],
    clearedGoals: [],
  }

  const guard = createStopContinuationGuardHook(unsafeTestValue({ directory }))
  return {
    calls,
    guard,
    hooks: {
      stopContinuationGuard: {
        ...guard,
        stop: (sessionID: string) => {
          guard.stop(sessionID)
          calls.stoppedSessions.push(sessionID)
        },
      },
      todoContinuationEnforcer: {
        cancelCountdown: (sessionID: string) => calls.cancelledCountdowns.push(sessionID),
        resumeInterrupted: () => false,
      },
      goal: {
        setGoal: () => ({ id: "goal-id", status: "active", objective: "" }),
        getGoal: () => null,
        pauseGoal: () => null,
        resumeGoal: () => null,
        clearGoal: (sessionID: string) => {
          calls.clearedGoals.push(sessionID)
          return true
        },
        markComplete: () => null,
        event: async () => {},
      },
    },
  }
}

describe("stop continuation entrypoints", () => {
  let testDirectory = ""

  beforeEach(() => {
    testDirectory = join(tmpdir(), `stop-continuation-entrypoints-${randomUUID()}`)
    mkdirSync(testDirectory, { recursive: true })
  })

  afterEach(() => {
    rmSync(testDirectory, { recursive: true, force: true })
  })

  function seedBoulderState(): void {
    writeBoulderState(testDirectory, createBoulderState(join(testDirectory, "plan.md"), "ses-stop", "atlas"))
  }

  test("#given active continuations #when native /stop-continuation executes #then every mechanism stops", async () => {
    // given
    const { calls, hooks } = createStopHooks(testDirectory)
    seedBoulderState()
    const handler = createCommandExecuteBeforeHandler(
      unsafeTestValue({
        hooks,
        directory: testDirectory,
      }),
    )

    // when
    await handler({ command: "stop-continuation", sessionID: "ses-stop", arguments: "" }, { parts: [] })

    // then
    expect(calls.stoppedSessions).toEqual(["ses-stop"])
    expect(calls.cancelledCountdowns).toEqual(["ses-stop"])
    expect(calls.clearedGoals).toEqual(["ses-stop"])
    expect(readBoulderState(testDirectory)).toBeNull()
  })

  test("#given native expansion is unavailable #when raw /stop-continuation reaches chat.message #then every mechanism stops", async () => {
    // given
    const { calls, hooks } = createStopHooks(testDirectory)
    seedBoulderState()
    const handler = createChatMessageHandler({
      ctx: unsafeTestValue<PluginContext>({
        directory: testDirectory,
        client: { tui: { showToast: async () => {} } },
      }),
      pluginConfig: unsafeTestValue<OhMyOpenCodeConfig>({}),
      firstMessageVariantGate: {
        shouldOverride: () => false,
        markApplied: () => {},
      },
      hooks: unsafeTestValue(hooks),
    })

    // when
    await handler(
      { sessionID: "ses-stop", agent: "atlas" },
      {
        message: {},
        parts: [
          { type: "text", text: "internal context", synthetic: true },
          { type: "text", text: "/stop-continuation" },
        ],
      },
    )

    // then
    expect(calls.stoppedSessions).toEqual(["ses-stop"])
    expect(calls.cancelledCountdowns).toEqual(["ses-stop"])
    expect(calls.clearedGoals).toEqual(["ses-stop"])
    expect(readBoulderState(testDirectory)).toBeNull()
  })

  test("#given ordinary text #when it mentions /stop-continuation inside a code block #then continuations stay active", async () => {
    // given
    const { calls, hooks } = createStopHooks(testDirectory)
    seedBoulderState()
    const handler = createChatMessageHandler({
      ctx: unsafeTestValue<PluginContext>({
        directory: testDirectory,
        client: { tui: { showToast: async () => {} } },
      }),
      pluginConfig: unsafeTestValue<OhMyOpenCodeConfig>({}),
      firstMessageVariantGate: {
        shouldOverride: () => false,
        markApplied: () => {},
      },
      hooks: unsafeTestValue(hooks),
    })

    // when
    await handler(
      { sessionID: "ses-stop", agent: "atlas" },
      {
        message: {},
        parts: [{ type: "text", text: "Explain ```/stop-continuation``` without running it." }],
      },
    )

    // then
    expect(calls.stoppedSessions).toHaveLength(0)
    expect(calls.cancelledCountdowns).toHaveLength(0)
    expect(calls.clearedGoals).toHaveLength(0)
    expect(readBoulderState(testDirectory)).not.toBeNull()
  })

  test("#given the legacy skill tool entrypoint #when stop-continuation runs #then it preserves state", async () => {
    // given
    const { calls, hooks } = createStopHooks(testDirectory)
    seedBoulderState()
    const handler = createToolExecuteBeforeHandler({
      ctx: unsafeTestValue<PluginContext>({ directory: testDirectory, client: {} }),
      hooks: unsafeTestValue(hooks),
    })

    // when
    await handler(
      { tool: "skill", sessionID: "ses-stop", callID: "call-stop" },
      { args: { name: "stop-continuation" } },
    )

    // then
    expect(readContinuationMarker(testDirectory, "ses-stop")?.sources.stop?.state).toBe("paused")
    expect(calls.cancelledCountdowns).toEqual(["ses-stop"])
    expect(calls.stoppedSessions).toEqual([])
    expect(calls.clearedGoals).toEqual([])
    expect(readBoulderState(testDirectory)?.plan_name).toBe("plan")
  })

  test("only explicit user controls release the corresponding stop", async () => {
    const { guard, hooks } = createStopHooks(testDirectory)
    const handler = createChatMessageHandler({
      ctx: unsafeTestValue({ directory: testDirectory, client: { tui: { showToast: async () => {} } } }),
      pluginConfig: OhMyOpenCodeConfigSchema.parse({}),
      firstMessageVariantGate: { shouldOverride: () => false, markApplied: () => {} },
      hooks: unsafeTestValue(hooks),
    })
    const sessionID = "ses-stop"
    const send = (text: string, synthetic = false) => handler(
      { sessionID }, { message: { role: "user" }, parts: [{ type: "text", text, synthetic }] },
    )
    await send("Продолжай?")
    await send("Correction: change the target.")
    expect(guard.isStopped(sessionID)).toBe(false)

    await send("погоди")
    await send("продолжай", true)
    await send("Продолжай?")
    await send("Correction: change the target.")
    expect(guard.isStopped(sessionID)).toBe(true)
    await send("продолжай")
    expect(guard.isStopped(sessionID)).toBe(false)

    setContinuationMarkerSource(testDirectory, sessionID, "stop", "stopped", "legacy stop")
    setContinuationMarkerSource(testDirectory, sessionID, "todo", "active")
    await send("продолжай")
    await send("/resume-continuation", true)
    expect(guard.isStopped(sessionID)).toBe(true)
    await send("/resume-continuation")
    expect(guard.isStopped(sessionID)).toBe(false)
    expect(readContinuationMarker(testDirectory, sessionID)?.sources.todo?.state).toBe("active")
  })

  test("V2 stop stays silent and resume delivers exactly one normal user command", async () => {
    const fake = createFakePluginContext()
    const { guard, hooks } = createStopHooks(testDirectory)
    const sessionID = "ses-stop"
    const client = unsafeTestValue<PluginContext["client"]>({
      session: {
        todo: async () => ({ data: [{ content: "Finish the checks", status: "pending", priority: "high" }] }),
        messages: async () => ({ data: [] }),
      },
    })
    const beforeCommand = createCommandExecuteBeforeHandler({
      directory: testDirectory, client, hooks: unsafeTestValue(hooks),
    })
    const commands = loadBuiltinCommands()
    const invoke = (name: string, template = commands[name]?.template, argument = "") => {
      if (typeof template !== "string") throw new Error(`Missing built-in command: ${name}`)
      return createCommandExecutor({
        name, spec: { template }, session: fake.context.session, agents: fake.context.agent, beforeHook: beforeCommand,
      })({ invocationID: "command_1", agent: "atlas", sessionID, prompt: { text: argument }, delivery: "queue" })
    }
    const chat = createChatMessageHandler({
      ctx: unsafeTestValue({ directory: testDirectory, client: { tui: { showToast: async () => {} } } }),
      pluginConfig: OhMyOpenCodeConfigSchema.parse({}),
      firstMessageVariantGate: { shouldOverride: () => false, markApplied: () => {} },
      hooks: unsafeTestValue(hooks),
    })
    const cleanupPrompt = await registerPromptHook(fake.context, { "chat.message": chat }, () => {})
    const cleanupTools = await installToolHooks(fake.context, {
      "tool.execute.before": createToolExecuteBeforeHandler({
        ctx: unsafeTestValue({ directory: testDirectory, client: {} }), hooks: unsafeTestValue(hooks),
      }),
    })
    const useSkill = (id: string) => fake.triggerToolBefore({
      tool: "skill", agent: "atlas", messageID: "msg_tool", id: "call_skill", input: { id }, sessionID,
    })
    try {
      guard.stop("ses-other")
      await useSkill("stop-continuation")
      expect(readContinuationMarker(testDirectory, sessionID)?.sources.stop?.state).toBe("paused")
      seedBoulderState()
      addBoulderWork(testDirectory, { planPath: join(testDirectory, "other.md"), sessionId: "ses-other" })
      const sharedPlan = readBoulderState(testDirectory)
      await invoke("stop-continuation", undefined, "now")
      expect(readBoulderState(testDirectory)).toEqual(sharedPlan)
      await useSkill("stop-continuation")
      await useSkill("ulw-execute")
      expect(readContinuationMarker(testDirectory, sessionID)?.sources.stop?.state).toBe("stopped")
      expect(fake.sessionCalls.filter((call) => call.kind === "prompt")).toHaveLength(0)

      await invoke("custom", "/resume-continuation")
      const prompt = fake.sessionCalls.find((call) => call.kind === "prompt")
      if (prompt?.kind !== "prompt") throw new Error("Expected the custom command to submit its template")
      await fake.triggerPrompt({ sessionID, messageID: "msg_1", prompt: { text: prompt.input.text }, metadata: { ...prompt.input.metadata } })
      expect(guard.isStopped(sessionID)).toBe(true)

      await invoke("resume-continuation", undefined, "now")
      expect(guard.isStopped(sessionID)).toBe(false)
      expect(guard.isStopped("ses-other")).toBe(true)
      await invoke("resume-continuation")
      const resumed = fake.sessionCalls.filter((call) => call.kind === "prompt").slice(1)
      expect(resumed).toHaveLength(1)
      expect(resumed[0]).toMatchObject({ kind: "prompt", input: { sessionID, delivery: "queue" } })
    } finally {
      await cleanupTools()
      await cleanupPrompt.dispose()
    }
  })

  test.each(["waiting todo", "pending question"] as const)(
    "native resume releases the marker without prompting for a %s",
    async (blocker) => {
      const fake = createFakePluginContext()
      const { guard, hooks } = createStopHooks(testDirectory)
      const sessionID = "ses-waiting"
      const todo: Todo = {
        content: "Finish the checks", status: "pending", priority: "high",
        ...(blocker === "waiting todo" ? { metadata: { waiting_on: "user" } } : {}),
      }
      const client = unsafeTestValue<PluginContext["client"]>({
        session: {
          todo: async () => ({ data: [todo] }),
          messages: async () => ({ data: blocker === "pending question" ? [{
            info: { role: "assistant" },
            parts: [{ type: "tool", tool: "question", state: { status: "running" } }],
          }] : [] }),
        },
      })
      const resume = createCommandExecutor({
        name: "resume-continuation", spec: { template: "Continue the approved work" },
        session: fake.context.session, agents: fake.context.agent,
        beforeHook: createCommandExecuteBeforeHandler({ directory: testDirectory, client, hooks: unsafeTestValue(hooks) }),
      })
      guard.stop(sessionID)
      await resume({ invocationID: "command_1", sessionID, agent: "atlas", prompt: { text: "" }, delivery: "queue" })
      expect(guard.isStopped(sessionID)).toBe(false)
      expect(fake.sessionCalls).toEqual([])
    },
  )

  test.each(["child", "task metadata"] as const)("delegated prompt controls cannot change a stop via %s", async (origin) => {
    const { guard, hooks } = createStopHooks(testDirectory)
    const fake = createFakePluginContext(origin === "child" ? { sessionInfo: { parentID: "ses-parent" } } : {})
    const sessionID = "ses-stop"
    const chat = createChatMessageHandler({
      ctx: unsafeTestValue({ directory: testDirectory, client: { tui: { showToast: async () => {} } } }),
      pluginConfig: OhMyOpenCodeConfigSchema.parse({}),
      firstMessageVariantGate: { shouldOverride: () => false, markApplied: () => {} },
      hooks: unsafeTestValue(hooks),
    })
    const cleanup = await registerPromptHook(fake.context, { "chat.message": chat }, () => {})
    const submit = (text: string) => fake.triggerPrompt({
      sessionID, messageID: `msg_${randomUUID()}`, prompt: { text },
      ...(origin === "task metadata" ? { metadata: { omoTaskID: "bg-start-or-steer" } } : {}),
    })
    try {
      await submit("/stop-continuation")
      expect(guard.isStopped(sessionID)).toBe(false)
      guard.pause(sessionID)
      await submit("continue")
      expect(readContinuationMarker(testDirectory, sessionID)?.sources.stop?.state).toBe("paused")
      guard.stop(sessionID)
      await submit("/resume-continuation")
      expect(readContinuationMarker(testDirectory, sessionID)?.sources.stop?.state).toBe("stopped")
    } finally {
      await cleanup.dispose()
    }
  })

  test.each(["погоди", "/stop-continuation"])("%s runs the first-message and user hooks without creating a goal", async (text) => {
    const { hooks } = createStopHooks(testDirectory)
    const sessionID = "ses-stop"
    const firstMessages: string[] = []
    const goals: string[] = []
    const handler = createChatMessageHandler({
      ctx: unsafeTestValue({ directory: testDirectory, client: { tui: { showToast: async () => {} } } }),
      pluginConfig: OhMyOpenCodeConfigSchema.parse({ default_mode: { goal: true } }),
      firstMessageVariantGate: { shouldOverride: () => true, markApplied: (id) => firstMessages.push(id) },
      hooks: {
        ...unsafeTestValue<Parameters<typeof createChatMessageHandler>[0]["hooks"]>(hooks),
        goal: unsafeTestValue({ setGoal: (_session: string, objective: string) => goals.push(objective), clearGoal: () => true }),
        claudeCodeHooks: { "chat.message": async (_input, output) => { output.message["userHookRan"] = true } },
      },
    })
    const output = { message: { role: "user" }, parts: [{ type: "text", text }] }
    await handler({ sessionID }, output)
    expect(firstMessages).toEqual([sessionID])
    expect(output.message).toMatchObject({ userHookRan: true })
    expect(goals).toEqual([])
  })
})

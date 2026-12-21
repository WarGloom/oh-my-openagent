/// <reference types="bun-types" />

// allow: SIZE_OK - team runtime creation tests share filesystem and tmux mock state; this release adds small lock/spawn coverage and future edits should split by runtime phase.

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

import type { PluginInput } from "@opencode-ai/plugin"

import { TeamModeConfigSchema } from "../../../config/schema/team-mode"
import type { ExecutorContext } from "../../../tools/delegate-task/executor-types"
import type { BackgroundTask, LaunchInput } from "../../background-agent/types"
import { BackgroundManager } from "../../background-agent/manager"
import { loadRuntimeState, transitionRuntimeState } from "../team-state-store/store"
import { clearTeamSessionRegistry, lookupTeamSession } from "../team-session-registry"
import { AGENT_ELIGIBILITY_REGISTRY, RuntimeStateSchema, type TeamSpec } from "../types"
import { createTeamCreateTool } from "../tools/lifecycle-create-tool"
import { createToolContext } from "../tools/lifecycle-test-fixture"
import { clearSessionTeamRunCleanupRegistry, getSessionCreatedTeamRunIds } from "./session-cleanup"
import { createLaunchConcurrencyProbe } from "../test-support/async-test-helpers"
import { preserveModuleMocksForTestFile } from "../../../testing/module-mock-lifecycle"
import { bindNativeTeamWorktrees, getNativeTeamWorktrees } from "../../../v2/native-team-worktrees"
import { deleteTeam } from "./delete-team"
import { createPluginInput } from "../../../v2/create-plugin-input"
import { createFakePluginContext } from "../../../v2/fake-plugin-context"
import { createSessionTracker } from "../../../v2/session-tracker"

const resolveMemberMock = mock(async (member: TeamSpec["members"][number]) => ({
  agentToUse: `${member.name}-agent`,
  model: { providerID: "openai", modelID: "gpt-5.6-luna-fast" },
  fallbackChain: undefined,
  systemContent: `system:${member.name}`,
}))

mock.module("./resolve-member", () => ({ resolveMember: resolveMemberMock }))
preserveModuleMocksForTestFile(import.meta.url)

const { createTeamRun, TeamRunCreateError } = await import("./create")

function createConfig(baseDir: string, maxParallelMembers = 4) {
  return TeamModeConfigSchema.parse({
    base_dir: baseDir,
    max_parallel_members: maxParallelMembers,
    max_wall_clock_minutes: 1,
  })
}

function createSpec(memberCount: number, withWorktrees = false): TeamSpec {
  return {
    version: 1,
    name: "alpha-team",
    createdAt: Date.now(),
    leadAgentId: "member-1",
    members: Array.from({ length: memberCount }, (_, index) => ({
      kind: "category",
      name: `member-${index + 1}`,
      category: ["quick", "deep", "artistry"][index] ?? "deep",
      prompt: `prompt-${index + 1}`,
      backendType: "in-process",
      isActive: true,
      color: `color-${index + 1}`,
      ...(withWorktrees ? { worktreePath: `./worktrees/member-${index + 1}` } : {}),
    })),
  }
}

function createContext(
  baseDir: string,
  manager: BackgroundManager,
): ExecutorContext & { client: { session: { create: ReturnType<typeof mock> } } } {
  return {
    client: { session: { create: mock(async () => ({ data: { id: "forbidden" } })) } } as ExecutorContext["client"] & {
      session: { create: ReturnType<typeof mock> }
    },
    manager,
    directory: baseDir,
  }
}

function createManager(
  baseDir: string,
  launchImpl: (input: LaunchInput) => Promise<BackgroundTask>,
  getTaskImpl: (taskId: string) => BackgroundTask | undefined = () => undefined,
): { manager: BackgroundManager; launchMock: ReturnType<typeof mock>; cancelTaskMock: ReturnType<typeof mock> } {
  const manager = new BackgroundManager({
    pluginContext: { client: {} as ExecutorContext["client"], directory: baseDir } as PluginInput,
  })
  const launchMock = mock((input: LaunchInput) => launchImpl(input))
  const getTaskMock = mock((taskId: string) => getTaskImpl(taskId))
  const cancelTaskMock = mock(async () => true)
  manager.launch = launchMock
  manager.getTask = getTaskMock
  manager.cancelTask = cancelTaskMock
  return { manager, launchMock, cancelTaskMock }
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function loadSingleRuntimeState(baseDir: string) {
  const [teamRunId] = await readdir(path.join(baseDir, "runtime"))
  return await loadRuntimeState(teamRunId ?? "", createConfig(baseDir))
}

describe("createTeamRun", () => {
  const temporaryDirectories: string[] = []

  beforeEach(() => {
    resolveMemberMock.mockClear()
    clearTeamSessionRegistry()
    clearSessionTeamRunCleanupRegistry()
  })

  afterEach(() => {
    clearSessionTeamRunCleanupRegistry()
  })

  afterAll(async () => {
    mock.restore()
    clearSessionTeamRunCleanupRegistry()
    await Promise.all(
      temporaryDirectories.splice(0).map(async (directoryPath) => rm(directoryPath, { recursive: true, force: true })),
    )
  })

  test.each(["daybreak", "mythos", "sisyphus", "atlas", "sisyphus-junior", "hephaestus"])(
    "team_create reuses caller %s as lead without an explicit lead",
    async (agent) => {
      // given
      const baseDir = await mkdtemp(path.join(tmpdir(), "team-current-primary-"))
      temporaryDirectories.push(baseDir)
      const { manager, launchMock } = createManager(baseDir, async () => ({
        id: "worker-task",
        sessionId: "worker-session",
        status: "running",
        parentSessionId: "caller-session",
        parentMessageId: "create",
        description: "worker",
        prompt: "work",
        agent: "sisyphus-junior",
      }))
      const tool = createTeamCreateTool(createConfig(baseDir), createContext(baseDir, manager).client, manager)

      // when
      const result = await tool.execute(
        {
          inline_spec: {
            name: "caller-team",
            members: [{ name: "worker", category: "quick", prompt: "Inspect task" }],
          },
        },
        { ...createToolContext("caller-session"), agent, directory: baseDir, worktree: baseDir },
      )

      // then
      const state = RuntimeStateSchema.parse(
        JSON.parse(typeof result === "string" ? result : result.output).runtimeState,
      )
      expect(state.status).toBe("active")
      expect(
        state.members.map((member) => ({
          name: member.name,
          sessionId: member.sessionId,
          agentType: member.agentType,
        })),
      ).toEqual([
        { name: "lead", sessionId: "caller-session", agentType: "leader" },
        { name: "worker", sessionId: "worker-session", agentType: "general-purpose" },
      ])
      expect(state.members[0]?.subagent_type).toBe(agent)
      expect(lookupTeamSession("caller-session")).toEqual({
        teamRunId: state.teamRunId,
        memberName: "lead",
        role: "lead",
      })
      expect(launchMock).toHaveBeenCalledTimes(1)
      expect(resolveMemberMock.mock.calls.map(([member]) => member.name)).toEqual(["worker"])
    },
  )

  test.each(
    Object.entries(AGENT_ELIGIBILITY_REGISTRY)
      .filter(([, eligibility]) => eligibility.verdict === "hard-reject")
      .map(([agent]) => agent),
  )("team_create rejects hard-reject caller %s before provisioning", async (agent) => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-hard-reject-caller-"))
    temporaryDirectories.push(baseDir)
    const { manager, launchMock } = createManager(baseDir, async () => {
      throw new Error("unexpected member launch")
    })
    const tool = createTeamCreateTool(createConfig(baseDir), createContext(baseDir, manager).client, manager)

    // when
    const result = tool.execute(
      {
        inline_spec: {
          name: "rejected-caller-team",
          members: [{ name: "worker", category: "quick", prompt: "Inspect task" }],
        },
      },
      { ...createToolContext("caller-session"), agent, directory: baseDir, worktree: baseDir },
    )

    // then
    await expect(result).rejects.toThrow("hard-reject")
    expect(launchMock).not.toHaveBeenCalled()
    expect(lookupTeamSession("caller-session")).toBeUndefined()
  })

  test("spawns 3 members through BackgroundManager.launch without direct session creation", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-create-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager, launchMock } = createManager(
      baseDir,
      async () =>
        ({ id: `task-${++launchCount}`, sessionId: `session-${launchCount}`, status: "running" }) as BackgroundTask,
    )
    const context = createContext(baseDir, manager)

    // when
    const runtimeState = await createTeamRun(createSpec(3), "lead-session", context, createConfig(baseDir), manager)

    // then
    expect(launchMock).toHaveBeenCalledTimes(3)
    expect(context.client.session.create).toHaveBeenCalledTimes(0)
    expect(runtimeState.status).toBe("active")
    expect(runtimeState.members.map((member) => member.sessionId)).toEqual(["session-1", "session-2", "session-3"])
    expect((launchMock.mock.calls as Array<[LaunchInput]>).every(([input]) => input.suppressTmuxSpawn === true)).toBe(
      true,
    )
    const launchedPrompts = (launchMock.mock.calls as Array<[LaunchInput]>).map(([input]) => input.prompt)
    expect(
      launchedPrompts.some(
        (prompt) => prompt.includes("# Team Roster") && prompt.includes("member-2") && prompt.includes("member-3"),
      ),
    ).toBe(true)
  })

  test("#given a new team runtime #when createTeamRun succeeds #then it registers the run for session cleanup", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-session-cleanup-"))
    temporaryDirectories.push(baseDir)
    const { manager } = createManager(
      baseDir,
      async () => ({ id: "task-1", sessionId: "session-1", status: "running" }) as BackgroundTask,
    )

    // when
    const runtimeState = await createTeamRun(
      createSpec(1),
      "lead-session",
      createContext(baseDir, manager),
      createConfig(baseDir),
      manager,
    )

    // then
    expect(getSessionCreatedTeamRunIds()).toEqual([runtimeState.teamRunId])
  })

  test("registers a member session as soon as launch reports the real sessionId", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-session-lineage-"))
    temporaryDirectories.push(baseDir)
    const tasks = new Map<string, BackgroundTask>()
    const { manager } = createManager(
      baseDir,
      async (input) => {
        const task = {
          id: "task-lineage",
          status: "pending",
          parentSessionId: input.parentSessionId,
          parentMessageId: input.parentMessageId,
          description: input.description,
          prompt: input.prompt,
          agent: input.agent,
        } satisfies BackgroundTask
        tasks.set(task.id, task)
        input.onSessionCreated?.("session-lineage")
        tasks.set(task.id, { ...task, sessionId: "session-lineage", status: "running" })
        expect(lookupTeamSession("session-lineage")).toEqual({
          teamRunId: expect.any(String),
          memberName: "member-1",
          role: "lead",
        })
        return task
      },
      (taskId) => tasks.get(taskId),
    )

    // when
    const runtimeState = await createTeamRun(
      createSpec(1),
      "lead-session",
      createContext(baseDir, manager),
      createConfig(baseDir),
      manager,
    )

    // then
    expect(runtimeState.members[0]?.sessionId).toBe("session-lineage")
    expect(lookupTeamSession("session-lineage")).toEqual({
      teamRunId: runtimeState.teamRunId,
      memberName: "member-1",
      role: "lead",
    })
  })

  test("persists the resolved subagent_type and model on each spawned runtime member", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-subagent-type-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager } = createManager(
      baseDir,
      async () =>
        ({ id: `task-${++launchCount}`, sessionId: `session-${launchCount}`, status: "running" }) as BackgroundTask,
    )

    // when
    const runtimeState = await createTeamRun(
      createSpec(3),
      "lead-session",
      createContext(baseDir, manager),
      createConfig(baseDir),
      manager,
    )

    // then
    expect(
      runtimeState.members.map((member) => ({
        name: member.name,
        subagent_type: member.subagent_type,
        model: member.model,
      })),
    ).toEqual([
      {
        name: "member-1",
        subagent_type: "member-1-agent",
        model: { providerID: "openai", modelID: "gpt-5.6-luna-fast" },
      },
      {
        name: "member-2",
        subagent_type: "member-2-agent",
        model: { providerID: "openai", modelID: "gpt-5.6-luna-fast" },
      },
      {
        name: "member-3",
        subagent_type: "member-3-agent",
        model: { providerID: "openai", modelID: "gpt-5.6-luna-fast" },
      },
    ])
  })

  test("updates member session and model when background fallback creates a retry session", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-fallback-session-"))
    temporaryDirectories.push(baseDir)
    const task = { id: "task-1", status: "pending" } as BackgroundTask
    let resolveSessionAvailable = () => {}
    const sessionAvailable = new Promise<void>((resolve) => {
      resolveSessionAvailable = resolve
    })
    const { manager } = createManager(
      baseDir,
      async (input) => {
        task.parentSessionId = input.parentSessionId
        task.parentMessageId = input.parentMessageId
        task.description = input.description
        task.prompt = input.prompt
        task.agent = input.agent
        task.status = "pending"
        queueMicrotask(async () => {
          await input.onSessionCreated?.("session-fallback", {
            providerID: "anthropic",
            modelID: "claude-opus-4-8",
            variant: "max",
          })
          task.sessionId = "session-fallback"
          task.status = "running"
          resolveSessionAvailable()
        })
        return task
      },
      () => task,
    )
    const config = createConfig(baseDir)

    // when
    const runtimeState = await createTeamRun(
      createSpec(1),
      "lead-session",
      createContext(baseDir, manager),
      config,
      manager,
    )
    await sessionAvailable
    const updatedRuntimeState = await loadRuntimeState(runtimeState.teamRunId, config)

    // then
    expect(updatedRuntimeState.members[0]?.sessionId).toBe("session-fallback")
    expect(updatedRuntimeState.members[0]?.model).toEqual({
      providerID: "anthropic",
      modelID: "claude-opus-4-8",
      variant: "max",
    })
    expect(lookupTeamSession("session-fallback")).toEqual({
      teamRunId: runtimeState.teamRunId,
      memberName: "member-1",
      role: "lead",
    })
  })

  test("member prompt only documents member-safe communication tools", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-member-prompt-"))
    temporaryDirectories.push(baseDir)
    const { manager, launchMock } = createManager(
      baseDir,
      async () =>
        ({
          id: "task-1",
          sessionId: "session-1",
          status: "running",
        }) as BackgroundTask,
    )

    // when
    await createTeamRun(createSpec(1), "lead-session", createContext(baseDir, manager), createConfig(baseDir), manager)
    const firstPrompt = (launchMock.mock.calls as Array<[LaunchInput]>)[0]?.[0].prompt ?? ""

    // then
    const forbiddenSection = firstPrompt.slice(firstPrompt.indexOf("## Lead-only tools"))
    for (const leadOnlyTool of [
      "team_shutdown_request",
      "team_delete",
      "team_approve_shutdown",
      "team_reject_shutdown",
    ]) {
      expect(forbiddenSection).toContain(`\`${leadOnlyTool}\``)
    }
    expect(firstPrompt.slice(0, firstPrompt.indexOf("## Lead-only tools"))).not.toContain("team_delete")
  })

  test("rolls back launched members in reverse order when a later spawn fails", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-rollback-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager, cancelTaskMock } = createManager(baseDir, async () => {
      launchCount += 1
      if (launchCount === 4) throw new Error("launch-4 failed")
      return { id: `task-${launchCount}`, sessionId: `session-${launchCount}`, status: "running" } as BackgroundTask
    })

    // when
    const result = createTeamRun(
      createSpec(4),
      "lead-session",
      createContext(baseDir, manager),
      createConfig(baseDir),
      manager,
    )

    // then
    try {
      await result
      throw new Error("expected createTeamRun to reject")
    } catch (error) {
      if (!(error instanceof TeamRunCreateError)) throw error
      expect(error).toBeInstanceOf(TeamRunCreateError)
    }
    expect((cancelTaskMock.mock.calls as Array<[string]>).map(([taskId]) => taskId)).toEqual([
      "task-3",
      "task-2",
      "task-1",
    ])
    expect((await loadSingleRuntimeState(baseDir)).status).toBe("failed")
    expect(getSessionCreatedTeamRunIds()).toEqual([])
  })

  test("#given member launch throws a non-Error value #when createTeamRun rolls back #then it preserves the fallback error message", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-non-error-"))
    temporaryDirectories.push(baseDir)
    const { manager } = createManager(baseDir, async () => Promise.reject("launch failed as string"))

    // when
    const result = createTeamRun(
      createSpec(1),
      "lead-session",
      createContext(baseDir, manager),
      createConfig(baseDir),
      manager,
    )

    // then
    try {
      await result
      throw new Error("expected createTeamRun to reject")
    } catch (error) {
      if (!(error instanceof TeamRunCreateError)) throw error
      expect(error).toBeInstanceOf(TeamRunCreateError)
      expect(error).toHaveProperty("message", "Failed to create team run 'alpha-team': launch failed as string")
    }
  })

  test("removes clean native worktrees when spawn fails after worktree creation", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-worktree-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager } = createManager(baseDir, async () => {
      launchCount += 1
      if (launchCount === 2) throw new Error("launch-2 failed")
      return { id: `task-${launchCount}`, sessionId: `session-${launchCount}`, status: "running" } as BackgroundTask
    })
    const spec = createSpec(2, true)
    const nativeRemovals: string[] = []
    bindNativeTeamWorktrees(manager, {
      create: async (directory) => ({ projectID: "native-project", directory }),
      inspect: async (identity) => ({ directory: identity.directory, exists: true }),
      remove: async (identity) => {
        nativeRemovals.push(identity.directory)
      },
    })

    // when
    try {
      await createTeamRun(spec, "lead-session", createContext(baseDir, manager), createConfig(baseDir), manager)
      throw new Error("expected createTeamRun to reject")
    } catch (error) {
      if (!(error instanceof TeamRunCreateError)) throw error
      expect(error).toBeInstanceOf(TeamRunCreateError)
    }

    // then
    expect(await pathExists(path.resolve(baseDir, "./worktrees/member-1"))).toBe(false)
    expect(await pathExists(path.resolve(baseDir, "./worktrees/member-2"))).toBe(false)
    expect(nativeRemovals.sort()).toEqual([1, 2].map((index) => path.join(baseDir, `worktrees/member-${index}`)))
  })

  test("keeps an existing directory when the native worktree host refuses it (#11072)", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-existing-worktree-"))
    temporaryDirectories.push(baseDir)
    const created = path.join(baseDir, "worktrees/member-1")
    const existing = path.join(baseDir, "worktrees/member-2")
    await mkdir(existing, { recursive: true })
    await writeFile(path.join(existing, "work.txt"), "unpushed work")
    const { manager } = createManager(baseDir, async () => ({
      id: "task-1",
      sessionId: "session-1",
      status: "running",
    }) as BackgroundTask)
    bindNativeTeamWorktrees(manager, {
      create: async (directory) => {
        await mkdir(directory)
        return { projectID: "native-project", directory }
      },
      inspect: async (identity) => ({ directory: identity.directory, exists: true }),
      remove: async (identity) => rm(identity.directory, { recursive: true }),
    })

    // when
    const result = createTeamRun(
      createSpec(2, true),
      "lead-session",
      createContext(baseDir, manager),
      createConfig(baseDir, 1),
      manager,
    )

    // then
    await expect(result).rejects.toMatchObject({ cleanupReport: { removedWorktrees: [created] } })
    expect(await readFile(path.join(existing, "work.txt"), "utf8")).toBe("unpushed work")
    expect(await pathExists(created)).toBe(false)
  })

  test("passes the resolved worktree path as cwd to launch", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-worktree-cwd-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager, launchMock } = createManager(
      baseDir,
      async () =>
        ({ id: `task-${++launchCount}`, sessionId: `session-${launchCount}`, status: "running" }) as BackgroundTask,
    )
    const spec = createSpec(2, true)
    bindNativeTeamWorktrees(manager, {
      create: async (directory) => ({ projectID: "native-project", directory }),
      inspect: async (identity) => ({ directory: identity.directory, exists: true }),
      remove: async () => undefined,
    })

    // when
    await createTeamRun(spec, "lead-session", createContext(baseDir, manager), createConfig(baseDir), manager)

    // then
    expect(launchMock).toHaveBeenCalledTimes(2)
    const launchInputs = launchMock.mock.calls.map((call) => call[0] as LaunchInput)
    for (const member of spec.members) {
      const expectedWorktree = path.resolve(baseDir, member.worktreePath!)
      const launchInput = launchInputs.find((input) => input.description === member.name)
      expect(launchInput?.cwd).toBe(expectedWorktree)
      expect(launchInput?.prompt).toContain(`Worktree: ${expectedWorktree}`)
    }
  })

  for (const callerLead of [false, true])
    test(`persists native worktree identity before member launch and uses it after reload for deletion (${callerLead ? "caller lead" : "spawned lead"})`, async () => {
      // given
      const baseDir = await mkdtemp(path.join(tmpdir(), "team-native-worktree-"))
      temporaryDirectories.push(baseDir)
      const config = createConfig(baseDir)
      const spec = createSpec(1, true)
      if (callerLead)
        spec.members[0] = {
          name: "member-1",
          kind: "subagent_type",
          subagent_type: "sisyphus",
          worktreePath: "./worktrees/member-1",
          backendType: "in-process",
          isActive: true,
        }
      const identity = { projectID: "native-project", directory: path.join(baseDir, "host-returned-2") }
      let stateAtLaunch: unknown
      let cwdAtLaunch: string | undefined
      const { manager } = createManager(baseDir, async (input) => {
        stateAtLaunch = (await loadSingleRuntimeState(baseDir)).members[0]
        cwdAtLaunch = input.cwd
        return {
          id: "task-native",
          sessionId: "session-native",
          status: "running",
          parentSessionId: "lead-session",
          description: "member",
          prompt: "work",
          agent: "sisyphus",
        }
      })
      const removed: (typeof identity)[] = []
      bindNativeTeamWorktrees(manager, {
        create: async () => identity,
        inspect: async (identity) => ({ directory: identity.directory, exists: true }),
        remove: async (value) => {
          removed.push(value)
        },
      })

      // when
      const state = await createTeamRun(
        spec,
        "lead-session",
        createContext(baseDir, manager),
        config,
        manager,
        undefined,
        callerLead ? { callerAgentTypeId: "sisyphus" } : undefined,
      )
      const reloaded = await loadRuntimeState(state.teamRunId, config)
      await deleteTeam(reloaded.teamRunId, config, undefined, manager, { force: true })

      // then
      expect(stateAtLaunch).toMatchObject({ nativeWorktree: identity, worktreePath: identity.directory })
      expect(cwdAtLaunch).toBe(identity.directory)
      expect(reloaded.members[0]).toMatchObject({ nativeWorktree: identity })
      expect(removed).toEqual([identity])
    })

  for (const withWorktree of [true, false])
    test(`native-only creation without a host domain (${withWorktree ? "worktree refuses before writes or launch" : "no worktree still works"})`, async () => {
      // given
      const baseDir = await mkdtemp(path.join(tmpdir(), "team-without-native-worktree-"))
      temporaryDirectories.push(baseDir)
      const { manager, launchMock } = createManager(baseDir, async () => ({
        id: "worker-task",
        sessionId: "worker-session",
        status: "running",
        parentSessionId: "lead-session",
        parentMessageId: "create",
        description: "worker",
        prompt: "work",
        agent: "sisyphus",
      }))
      const fake = createFakePluginContext({ directory: baseDir })
      const input = createPluginInput(fake.context, { tracker: createSessionTracker(), warn: () => {} })
      const nativeWorktrees = getNativeTeamWorktrees(input.client)
      if (nativeWorktrees) bindNativeTeamWorktrees(manager, nativeWorktrees)
      const spec = createSpec(2)
      spec.members[0] = {
        name: "member-1",
        kind: "subagent_type",
        subagent_type: "sisyphus",
        backendType: "in-process",
        isActive: true,
      }
      const worker = spec.members[1]
      if (!worker) throw new Error("missing worker fixture")
      if (withWorktree) spec.members[1] = { ...worker, worktreePath: "./worktrees/member-2" }
      const before = await readdir(baseDir)

      // when
      const creation = createTeamRun(
        spec,
        "lead-session",
        createContext(baseDir, manager),
        createConfig(baseDir),
        manager,
        undefined,
        { callerAgentTypeId: "sisyphus" },
      )

      // then
      if (withWorktree) {
        await expect(creation).rejects.toThrow("native V2 host worktree domain")
        expect(launchMock).not.toHaveBeenCalled()
        expect(await readdir(baseDir)).toEqual(before)
        expect(lookupTeamSession("lead-session")).toBeUndefined()
      } else {
        const state = await creation
        expect(state.members.map((member) => member.sessionId)).toEqual(["lead-session", "worker-session"])
        expect(launchMock.mock.calls.map(([launch]) => launch.cwd)).toEqual([undefined])
        expect(state.members.map((member) => member.nativeWorktree)).toEqual([undefined, undefined])
        expect(state.members.map((member) => member.worktreePath)).toEqual([undefined, undefined])
      }
    })

  test("omits cwd when the member has no worktree", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-no-worktree-cwd-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager, launchMock } = createManager(
      baseDir,
      async () =>
        ({ id: `task-${++launchCount}`, sessionId: `session-${launchCount}`, status: "running" }) as BackgroundTask,
    )
    const spec = createSpec(2, false)

    // when
    await createTeamRun(spec, "lead-session", createContext(baseDir, manager), createConfig(baseDir), manager)

    // then
    expect(launchMock).toHaveBeenCalledTimes(2)
    for (const call of launchMock.mock.calls) {
      const launchInput = call[0] as LaunchInput
      expect("cwd" in launchInput).toBe(false)
    }
  })

  test("returns the existing runtime on repeated calls with the same spec and lead session", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-idempotent-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager, launchMock } = createManager(
      baseDir,
      async () =>
        ({ id: `task-${++launchCount}`, sessionId: `session-${launchCount}`, status: "running" }) as BackgroundTask,
    )
    const spec = createSpec(2)
    const context = createContext(baseDir, manager)

    // when
    const firstRuntime = await createTeamRun(spec, "lead-session", context, createConfig(baseDir), manager)
    const secondRuntime = await createTeamRun(spec, "lead-session", context, createConfig(baseDir), manager)

    // then
    expect(firstRuntime.teamRunId).toBe(secondRuntime.teamRunId)
    expect(launchMock).toHaveBeenCalledTimes(2)
  })

  test("#given an existing active runtime with unresolved members #when createTeamRun runs again #then it creates a fresh runtime", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-unresolved-existing-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager, launchMock } = createManager(
      baseDir,
      async () =>
        ({ id: `task-${++launchCount}`, sessionId: `session-${launchCount}`, status: "running" }) as BackgroundTask,
    )
    const spec = createSpec(1)
    const context = createContext(baseDir, manager)
    const config = createConfig(baseDir)
    const firstRuntime = await createTeamRun(spec, "lead-session", context, config, manager)
    await transitionRuntimeState(
      firstRuntime.teamRunId,
      (currentState) => ({
        ...currentState,
        members: currentState.members.map((member) => ({ ...member, sessionId: undefined, status: "pending" })),
      }),
      config,
    )

    // when
    const secondRuntime = await createTeamRun(spec, "lead-session", context, config, manager)

    // then
    expect(secondRuntime.teamRunId).not.toBe(firstRuntime.teamRunId)
    expect(secondRuntime.members[0]?.sessionId).toBe("session-2")
    expect(launchMock).toHaveBeenCalledTimes(2)
  })

  test("never exceeds max_parallel_members while spawning", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-parallel-"))
    temporaryDirectories.push(baseDir)
    const launchLimit = 4
    const launchProbe = createLaunchConcurrencyProbe({
      launchLimit,
      sessionIdPrefix: "session",
      taskIdPrefix: "task",
    })
    const { manager } = createManager(baseDir, async (input) => launchProbe.launch(input))

    // when
    const run = createTeamRun(
      createSpec(8),
      "lead-session",
      createContext(baseDir, manager),
      createConfig(baseDir, launchLimit),
      manager,
    )
    try {
      const firstBatch = await launchProbe.waitForFirstBatch()
      await launchProbe.releaseAndWaitForCompletion(run)
      const completed = launchProbe.snapshot()

      // then
      expect(firstBatch.launchCount).toBe(launchLimit)
      expect(firstBatch.inFlight).toBe(launchLimit)
      expect(firstBatch.maxInFlight).toBe(launchLimit)
      expect(completed.launchCount).toBe(8)
      expect(completed.maxInFlight).toBeLessThanOrEqual(launchLimit)
    } finally {
      launchProbe.release()
      run.catch(() => undefined)
    }
  }, 30000)

  test("reuses the caller session for the lead when the lead matches the caller agent", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-caller-lead-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager, launchMock } = createManager(
      baseDir,
      async (input) =>
        ({
          id: `task-${++launchCount}`,
          sessionId: `${input.agent}-session-${launchCount}`,
          status: "running",
        }) as BackgroundTask,
    )
    const assignment = "First assignment\nwith preserved whitespace\t".repeat(500)
    const spec: TeamSpec = {
      version: 1,
      name: "alpha-team",
      createdAt: Date.now(),
      leadAgentId: "lead",
      members: [
        { kind: "subagent_type", name: "lead", subagent_type: "sisyphus", backendType: "in-process", isActive: true },
        {
          kind: "category",
          name: "member-1",
          category: "quick",
          prompt: assignment,
          backendType: "in-process",
          isActive: true,
        },
      ],
    }

    // when
    const runtimeState = await createTeamRun(
      spec,
      "lead-session",
      createContext(baseDir, manager),
      createConfig(baseDir),
      manager,
      undefined,
      { callerAgentTypeId: "sisyphus" },
    )

    // then
    expect(launchMock).toHaveBeenCalledTimes(1)
    expect(launchMock.mock.calls[0]?.[0].description).toBe("member-1")
    expect(launchMock.mock.calls[0]?.[0].prompt).toContain(assignment)
    expect(resolveMemberMock).toHaveBeenCalledTimes(1)
    expect(resolveMemberMock.mock.calls[0]?.[0]).toMatchObject({ name: "member-1" })
    expect(runtimeState.members.map((member) => ({ name: member.name, sessionId: member.sessionId }))).toEqual([
      { name: "lead", sessionId: "lead-session" },
      { name: "member-1", sessionId: "member-1-agent-session-1" },
    ])
  })

  test("persists the reused caller lead's subagent_type so live deliveries can pin it", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-caller-lead-pin-"))
    temporaryDirectories.push(baseDir)
    const { manager } = createManager(
      baseDir,
      async (input) =>
        ({
          id: `task-${input.agent}`,
          sessionId: `${input.agent}-session`,
          status: "running",
        }) as BackgroundTask,
    )
    const spec: TeamSpec = {
      version: 1,
      name: "alpha-team",
      createdAt: Date.now(),
      leadAgentId: "lead",
      members: [
        { kind: "subagent_type", name: "lead", subagent_type: "sisyphus", backendType: "in-process", isActive: true },
        {
          kind: "category",
          name: "worker",
          category: "quick",
          prompt: "work hard",
          backendType: "in-process",
          isActive: true,
        },
      ],
    }

    // when
    const runtimeState = await createTeamRun(
      spec,
      "ses_caller_sisyphus",
      createContext(baseDir, manager),
      createConfig(baseDir),
      manager,
      undefined,
      { callerAgentTypeId: "sisyphus" },
    )

    // then
    const leadMember = runtimeState.members.find((member) => member.name === "lead")
    expect(leadMember?.sessionId).toBe("ses_caller_sisyphus")
    expect(leadMember?.subagent_type).toBe("sisyphus")
    expect(leadMember?.model).toBeUndefined()
  })

  test("reuses the caller session for the lead even when the lead subagent_type differs", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-explicit-lead-"))
    temporaryDirectories.push(baseDir)
    let launchCount = 0
    const { manager, launchMock } = createManager(
      baseDir,
      async (input) =>
        ({
          id: `task-${++launchCount}`,
          sessionId: `${input.agent}-session-${launchCount}`,
          status: "running",
        }) as BackgroundTask,
    )
    const spec: TeamSpec = {
      version: 1,
      name: "alpha-team",
      createdAt: Date.now(),
      leadAgentId: "captain",
      members: [
        { kind: "subagent_type", name: "captain", subagent_type: "atlas", backendType: "in-process", isActive: true },
        {
          kind: "subagent_type",
          name: "member-1",
          subagent_type: "sisyphus",
          backendType: "in-process",
          isActive: true,
        },
      ],
    }

    // when
    const runtimeState = await createTeamRun(
      spec,
      "lead-session",
      createContext(baseDir, manager),
      createConfig(baseDir),
      manager,
      undefined,
      { callerAgentTypeId: "sisyphus" },
    )

    // then
    expect(launchMock).toHaveBeenCalledTimes(1)
    expect(launchMock.mock.calls.map(([input]) => input.description)).toEqual(["member-1"])
    expect(runtimeState.members.map((member) => ({ name: member.name, sessionId: member.sessionId }))).toEqual([
      { name: "captain", sessionId: "lead-session" },
      { name: "member-1", sessionId: "member-1-agent-session-1" },
    ])
  })

  test("#given max_members lower than the roster #when createTeamRun runs #then it rejects at admission without provisioning", async () => {
    // given
    const baseDir = await mkdtemp(path.join(tmpdir(), "team-runtime-cap-"))
    temporaryDirectories.push(baseDir)
    const { manager, launchMock } = createManager(
      baseDir,
      async () => ({ id: "task-1", sessionId: "session-1", status: "running" }) as BackgroundTask,
    )
    const cappedConfig = TeamModeConfigSchema.parse({ base_dir: baseDir, max_members: 2, max_wall_clock_minutes: 1 })

    // when / then
    await expect(
      createTeamRun(createSpec(3), "lead-session", createContext(baseDir, manager), cappedConfig, manager),
    ).rejects.toThrow(/max_members cap is 2/)
    expect(launchMock).toHaveBeenCalledTimes(0)
    expect(await readdir(path.join(baseDir, "runtime")).catch(() => [])).toEqual([])
  })
})

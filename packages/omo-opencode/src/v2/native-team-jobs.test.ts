import { expect, spyOn, test } from "bun:test"
import { mock } from "node:test"
import { BackgroundManager } from "../features/background-agent/manager"
import type { BackgroundTask } from "../features/background-agent/types"
import { V2BackgroundLifecycle } from "./background-lifecycle"
import type { V2AgentInfo, V2SyntheticInput } from "./context-types"
import { createFakePluginContext } from "./fake-plugin-context"
import { cleanupNativeFixtures, fixture } from "./native-subagent-jobs-test-fixture"
import { bindNativeTeamJobs, admitNativeTeamMessage, unbindNativeTeamJobs } from "./native-team-jobs"
import { deliverNativeTeamMailbox, observeNativeTeamMailboxOwnership, stopNativeTeamMailbox } from "./native-team-mailbox"
import type { NativeSubagentTarget } from "./native-subagent-types"
import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"

test("a lead FYI stays pending until a message requires lead action", async () => {
  const fake = createFakePluginContext()
  const calls: V2SyntheticInput[] = []
  const context = {
    ...fake.context,
    session: { ...fake.context.session, synthetic: async (input: V2SyntheticInput) => { calls.push(input) } },
  }
  const target = { teamRunId: "team", memberName: "lead" }
  const first = { sessionID: "lead-session", id: "fyi", text: "checks in progress", resume: false }
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    await admitNativeTeamMessage(context, first, target)
    mock.timers.tick(600_001)
    expect(calls.map(({ id, resume }) => [id, resume])).toEqual([["fyi", false]])
    await admitNativeTeamMessage(context, { sessionID: first.sessionID, id: "action", text: "assign a reviewer" }, target)
    expect(calls.map(({ id, resume, metadata }) => [id, resume, metadata?.notificationOnly])).toEqual([
      ["fyi", false, true],
      ["action", true, undefined],
    ])
  } finally {
    mock.timers.reset()
  }
})

test.each([
  [false, false],
  [true, false],
  [true, true],
] as const)("a native mailbox terminal admission preserves owner fencing and valid retries=%s (archived=%s)", async (ownerReleased, archived) => {
  const fake = createFakePluginContext({ sessionAgent: "lead-agent" })
  const baseGet = fake.context.session.get
  const admissions: string[] = []
  let canResume = true
  let started = false
  const context = {
    ...fake.context,
    session: {
      ...fake.context.session,
      get: async (input: { readonly sessionID: string }) => ({
        ...(await baseGet(input)),
        ...(input.sessionID === "child" ? { parentID: "parent" } : {}),
      }),
    },
    experimental: {
      ...fake.context.experimental,
      subagent: {
        ...fake.context.experimental.subagent,
        get: async (input: NativeSubagentTarget) => {
          if (!("admissionID" in input)) return undefined
          admissions.push(input.admissionID)
          if (input.admissionID.endsWith(":retry:1") && !started) return undefined
          canResume = ownerReleased
          return {
            admissionID: input.admissionID,
            parentSessionID: "parent",
            childSessionID: "child",
            status: started ? "running" as const : "error" as const,
          }
        },
      },
    },
  }
  const task = unsafeTestValue<BackgroundTask>({
    id: "task",
    sessionId: "child",
    teamRunId: "team",
    nativeProvisioningAdmissionID: "provisioning",
    status: archived ? "completed" : "running",
  })
  let tracked = archived ? undefined : task
  const manager = unsafeTestValue<BackgroundManager>({
    nativeJobs: {},
    findBySession: () => tracked,
    adoptRetainedTask: (restored: BackgroundTask) => { tracked = restored },
    canResumeNativeTeamMailbox: () => canResume,
    tryResumeNativeTeamMailbox: async (input: { readonly nativeInvocation?: { readonly invocationID?: string } }) => {
      if (!ownerReleased) throw new Error("ownership conflict must stop before resume")
      expect(input.nativeInvocation?.invocationID).toBe("mail:retry:1")
      started = true
      return true
    },
  })
  bindNativeTeamJobs(context, manager, async () => task)

  await expect(
    admitNativeTeamMessage(context, { sessionID: "child", id: "mail", text: "stored" }, { teamRunId: "team", memberName: "member" }),
  ).resolves.toBe(ownerReleased ? undefined : false)
  expect(tracked).toBe(task)
  unbindNativeTeamJobs(context)
  expect(admissions).toEqual(
    ownerReleased ? ["omo:task:mail", "omo:task:mail:retry:1", "omo:task:mail:retry:1"] : ["omo:task:mail"],
  )
})

test("an unread member prompt waits for the foreign host owner and for native start acceptance", async () => {
  // given
  const f = await fixture({ requireSystem: false })
  const notices: V2SyntheticInput[] = []
  const get = f.context.session.get
  const context = {
    ...f.context,
    session: {
      ...f.context.session,
      get: async (input: Parameters<typeof get>[0]) => ({
        ...(await get(input)),
        ...(input.sessionID === "parent" ? {} : { parentID: "parent" }),
      }),
      synthetic: async (notice: V2SyntheticInput) => { notices.push(notice) },
    },
    experimental: {
      ...f.context.experimental,
      subagent: { ...f.domain, acceptSkills: f.context.experimental.subagent.acceptSkills },
    },
  }
  if (!context.storage) throw new Error("missing fixture storage")
  const manager = new BackgroundManager({
    pluginContext: f.input,
    config: { defaultConcurrency: 1 },
    nativeJobs: f.createJobs(),
    nativeLifecycle: new V2BackgroundLifecycle(context, context.storage),
    preserveSessionsOnShutdown: true,
  })
  const team = { teamRunID: "mailbox-race", member: "worker" }
  const signal = new AbortController().signal
  const promptID = "msg_ownership_race"
  const rejected: string[] = []
  const accepted: string[] = []
  const allowStart = Promise.withResolvers<void>()
  const acknowledged = Promise.withResolvers<void>()
  let consumptionCalls = 0
  mock.timers.enable({ apis: ["setTimeout"] })
  try {
    await manager.restoreNativeJobs()
    bindNativeTeamJobs(context, manager)
    const provisioned = f.nextStart()
    const task = await manager.launch({
      ...f.launch("provision"), teamRunId: team.teamRunID, nativeCompletion: "none",
      nativeInvocation: { kind: "tool", agent: "parent-agent", messageID: "setup", toolCallID: "provision", team },
    })
    await provisioned
    if (!task.sessionId || !task.nativeProvisioningAdmissionID) throw new Error("member was not provisioned")
    const sessionID = task.sessionId
    f.finish(task.nativeProvisioningAdmissionID)
    await manager.waitForNativeTask(task.id, signal)
    const start = f.domain.start
    const firstRejection = Promise.withResolvers<void>()
    const nextStart = Promise.withResolvers<void>()
    let ownerReleased = false
    spyOn(f.domain, "start").mockImplementation(async (input, options) => {
      if (input.promptID !== promptID) return start(input, options)
      if (!ownerReleased) {
        rejected.push(input.admissionID)
        firstRejection.resolve()
        throw Object.assign(new Error(), {
          _tag: "SubagentAdmission.Conflict",
          admissionID: input.admissionID,
          reason: "Active generation owner or completion differs",
        })
      }
      nextStart.resolve()
      await allowStart.promise
      return start(input, options)
    })
    const deliver = () => deliverNativeTeamMailbox(context, {
      sessionID,
      source: "live",
      identity: { teamRunId: team.teamRunID, memberName: team.member },
      consume: async (admit) => {
        consumptionCalls += 1
        if (accepted.length) return { admitted: [], deferred: false }
        const outcome = await admit({ sessionID, id: promptID, text: "one queued message" })
        if (outcome === false) return { admitted: [], deferred: true }
        accepted.push(promptID)
        acknowledged.resolve()
        return { admitted: [promptID], deferred: false }
      },
    }, 60_000)

    // when
    await deliver()
    await firstRejection.promise
    await manager.waitForNativeTask(task.id, signal)
    observeNativeTeamMailboxOwnership(context, { type: "session.execution.succeeded", data: { sessionID } })
    observeNativeTeamMailboxOwnership(context, {
      type: "experimental.job.updated",
      data: { info: { kind: "subagent", childSessionID: "other-child", status: "completed" } },
    })
    for (let index = 0; index < 3; index += 1) {
      await deliver()
      await manager.waitForNativeTask(task.id, signal)
    }

    // then
    expect(rejected).toEqual([`omo:${task.id}:${promptID}`])
    expect(notices).toEqual([])
    expect(accepted).toEqual([])
    const attemptsBeforeTimer = consumptionCalls
    mock.timers.tick(60_000)
    expect(consumptionCalls).toBe(attemptsBeforeTimer)

    ownerReleased = true
    observeNativeTeamMailboxOwnership(context, {
      type: "experimental.job.updated",
      data: { info: { kind: "subagent", childSessionID: sessionID, status: "completed" } },
    })
    await nextStart.promise
    expect(accepted).toEqual([])
    const started = f.nextStart()
    allowStart.resolve()
    await started
    mock.timers.tick(250)
    await acknowledged.promise
    expect(accepted).toEqual([promptID])
    expect(await deliver()).toEqual([])
    expect(f.prompts.filter((prompt) => prompt.text.includes("one queued message"))).toHaveLength(1)
    expect(notices).toEqual([])
    const admitted = manager.getTask(task.id)?.nativeAdmissionID
    if (!admitted) throw new Error("mailbox admission missing")
    f.finish(admitted)
    await manager.waitForNativeTask(task.id, signal)
  } finally {
    allowStart.resolve()
    stopNativeTeamMailbox(context)
    unbindNativeTeamJobs(context)
    await manager.shutdown()
    await cleanupNativeFixtures()
    mock.timers.reset()
  }
}, 5_000)

test.each([undefined, "parent-agent"])("team messages arrive once when the lead's recorded agent is %s", async (recordedAgent) => {
  // given
  const f = await fixture({ requireSystem: false })
  const lead: { recorded: string | undefined; default: string } = { recorded: recordedAgent, default: "parent-agent" }
  const toLead: V2SyntheticInput[] = []
  const get = f.context.session.get
  const context = {
    ...f.context,
    agent: {
      ...f.context.agent,
      // The host lists the default agent first.
      list: async () => ({ data: [lead.default, "worker"].map((id) => unsafeTestValue<V2AgentInfo>({ id })) }),
    },
    session: {
      ...f.context.session,
      get: async (input: Parameters<typeof get>[0]) => ({
        ...(await get(input)),
        ...(input.sessionID === "parent" ? { agent: lead.recorded } : { parentID: "parent", agent: "worker" }),
      }),
      synthetic: async (input: V2SyntheticInput) => { toLead.push(input) },
    },
    experimental: {
      ...f.context.experimental,
      subagent: { ...f.domain, acceptSkills: f.context.experimental.subagent.acceptSkills },
    },
  }
  const storage = context.storage
  if (!storage) throw new Error("missing fixture storage")
  // The host binds an admission to its invocation and requires the lead's effective agent.
  const bindings = new Map<string, string>()
  const prepare = f.domain.prepare
  spyOn(f.domain, "prepare").mockImplementation(async (input, options) => {
    const conflict = (reason: string) =>
      Object.assign(new Error(reason), { _tag: "SubagentAdmission.Conflict", admissionID: input.admissionID, reason })
    const bound = bindings.get(input.admissionID)
    if (bound !== undefined && bound !== input.invocation.agent) throw conflict("Admission binding changed")
    if (bound === undefined && input.invocation.agent !== (lead.recorded ?? lead.default))
      throw conflict("Invocation agent does not own parent")
    bindings.set(input.admissionID, input.invocation.agent)
    return prepare(input, options)
  })
  const boot = async () => {
    const lifecycle = new V2BackgroundLifecycle(context, storage)
    await lifecycle.load()
    const manager = new BackgroundManager({
      pluginContext: f.input,
      config: { defaultConcurrency: 1 },
      nativeJobs: f.createJobs(),
      nativeLifecycle: lifecycle,
      preserveSessionsOnShutdown: true,
    })
    lifecycle.connect(manager)
    await manager.restoreNativeJobs()
    return manager
  }
  const team = { teamRunID: "agentless-lead", member: "worker" }
  const identity = { teamRunId: team.teamRunID, memberName: team.member }
  const received = (text: string) => f.prompts.filter((prompt) => prompt.text.includes(text)).length
  let manager = await boot()
  try {
    const provisioned = f.nextStart()
    const task = await manager.launch({
      ...f.launch("provision"), teamRunId: team.teamRunID, nativeCompletion: "none",
      nativeInvocation: { kind: "tool", agent: "parent-agent", messageID: "setup", toolCallID: "provision", team },
    })
    await provisioned
    const sessionID = task.sessionId
    if (!sessionID) throw new Error("member was not provisioned")
    const first = { sessionID, id: "msg_first", text: "first lead message" }
    const second = { sessionID, id: "msg_second", text: "second lead message" }

    // when
    expect(await admitNativeTeamMessage(context, first, identity)).toBeUndefined()
    await admitNativeTeamMessage(context, { sessionID: "parent", id: "msg_reply", text: "reply" }, { ...identity, memberName: "lead" })

    // then
    expect(received(first.text)).toBe(1)
    expect(bindings.get(`omo:${task.id}:${first.id}`)).toBe("parent-agent")
    expect(toLead.map((message) => message.id)).toEqual(["msg_reply"])

    // when the lead's agent changes between the preparation and the start of a message
    spyOn(f.domain, "start").mockRejectedValueOnce(new Error("host start failed"))
    await expect(admitNativeTeamMessage(context, second, identity)).rejects.toThrow("host start failed")
    lead.recorded = "other-agent"
    expect(await admitNativeTeamMessage(context, second, identity)).toBe(false)
    expect(await admitNativeTeamMessage(context, second, identity)).toBeUndefined()

    // then
    expect(received(second.text)).toBe(1)

    // when the server restarts and replays both messages
    unbindNativeTeamJobs(context)
    await manager.shutdown()
    manager = await boot()
    lead.recorded = recordedAgent
    lead.default = "new-default"
    for (const message of [first, second]) expect(await admitNativeTeamMessage(context, message, identity)).toBeUndefined()

    // then
    expect([received(first.text), received(second.text)]).toEqual([1, 1])
  } finally {
    unbindNativeTeamJobs(context)
    await manager.shutdown()
    await cleanupNativeFixtures()
  }
})

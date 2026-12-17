import { expect, test } from "bun:test"
import { createFakePluginContext } from "./fake-plugin-context"
import { createDashboardCodeModeActivity } from "./dashboard-codemode-activity"
import { registerNativeDashboard } from "./native-dashboard"
import { startEventBridge } from "./event-bridge"
import { createSessionTracker } from "./session-tracker"

test("observed Code Mode siblings remain distinct in parent activity and disappear on idle", async () => {
  const fake = createFakePluginContext()
  const context = {
    ...fake.context,
    session: {
      ...fake.context.session,
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = await fake.context.session.get({ sessionID })
        if (!sessionID.startsWith("child-")) return info
        return {
          ...info,
          parentID: "lead",
          agent: "Explore",
          metadata: { codemodeAgent: { childID: sessionID, structured: false } },
          title: "private prompt",
        }
      },
    },
  }
  const activity = createDashboardCodeModeActivity(context)
  const bridge = startEventBridge(context, {
    tracker: createSessionTracker(),
    warn: () => {},
    observeActivity: activity.observe,
  })
  const waitForChange = () => {
    const result = Promise.withResolvers<string>()
    const off = activity.onChange((id) => {
      off()
      result.resolve(id)
    })
    return result.promise
  }
  const started = (id: string) => fake.emit({ type: "session.execution.started", data: { sessionID: id } })
  const ended = (id: string) => fake.emit({ type: "session.execution.succeeded", data: { sessionID: id } })
  let dashboard: Awaited<ReturnType<typeof registerNativeDashboard>> | undefined
  try {
    const first = waitForChange()
    started("child-one")
    expect(await first).toBe("lead")
    const second = waitForChange()
    started("child-two")
    expect(await second).toBe("lead")
    dashboard = await registerNativeDashboard(context, undefined, activity)
    const snapshot = await dashboard.get({ sessionID: "lead" })
    expect(snapshot?.activity.agents).toEqual([
      { name: "explore / worker 1", status: "busy", sessionId: "child-one" },
      { name: "explore / worker 2", status: "busy", sessionId: "child-two" },
    ])
    expect(JSON.stringify(snapshot)).not.toContain("private prompt")
    expect((await dashboard.get({ sessionID: "other" }))?.activity.agents).toEqual([])
    const controller = new AbortController()
    const stream = fake.context.event
      .subscribe({ signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]) })
      [Symbol.asyncIterator]()
    const rawEnd = stream.next()
    const changed = waitForChange()
    ended("child-one")
    expect(await changed).toBe("lead")
    await rawEnd
    expect(await stream.next()).toMatchObject({ value: { data: { sessionIDs: ["lead"] } } })
    expect((await dashboard.get({ sessionID: "lead" }))?.activity.agents.map((row) => row.sessionId)).toEqual([
      "child-two",
    ])
    expect((await dashboard.get({ sessionID: "lead" }))?.activity.agents[0]?.name).toBe("explore / worker 2")
    const rawStart = stream.next()
    const restarted = waitForChange()
    started("child-one")
    expect(await restarted).toBe("lead")
    await rawStart
    expect(await stream.next()).toMatchObject({ value: { data: { sessionIDs: ["lead"] } } })
    expect((await dashboard.get({ sessionID: "lead" }))?.activity.agents.map((row) => row.sessionId)).toEqual([
      "child-two",
      "child-one",
    ])
    expect((await dashboard.get({ sessionID: "lead" }))?.activity.agents.map((row) => row.name)).toEqual([
      "explore / worker 2",
      "explore / worker 1",
    ])
    controller.abort()
  } finally {
    bridge.stop()
    activity.dispose()
    await dashboard?.dispose()
  }
})

test("a late session lookup cannot resurrect a finished or disposed child", async () => {
  const fake = createFakePluginContext()
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof fake.context.session.get>>>()
  const entered = Promise.withResolvers<void>()
  const info = await fake.context.session.get({ sessionID: "child" })
  const context = {
    ...fake.context,
    session: {
      ...fake.context.session,
      get: async () => {
        entered.resolve()
        return pending.promise
      },
    },
  }
  const activity = createDashboardCodeModeActivity(context)
  activity.observe({ type: "session.execution.started", data: { sessionID: "child" } })
  await entered.promise
  activity.observe({ type: "session.execution.succeeded", data: { sessionID: "child" } })
  pending.resolve({ ...info, parentID: "lead", metadata: { codemodeAgent: { childID: "child", structured: false } } })
  await pending.promise
  await Promise.resolve()
  expect(activity.rows("lead")).toEqual([])
  activity.dispose()
  activity.observe({ type: "session.execution.started", data: { sessionID: "child" } })
  expect(activity.rows("lead")).toEqual([])
})

test("a child already represented by a background task appears only once in activity", async () => {
  const fake = createFakePluginContext()
  const context = {
    ...fake.context,
    session: {
      ...fake.context.session,
      get: async ({ sessionID }: { sessionID: string }) => {
        const info = await fake.context.session.get({ sessionID })
        if (sessionID !== "child") return info
        return {
          ...info,
          parentID: "lead",
          agent: "explore",
          time: { ...info.time, busy: 2, idle: 1 },
          metadata: { codemodeAgent: { childID: "child", structured: false } },
        }
      },
    },
  }
  const activity = createDashboardCodeModeActivity(context)
  const ready = Promise.withResolvers<void>()
  const off = activity.onChange(() => ready.resolve())
  activity.observe({ type: "session.execution.started", data: { sessionID: "child" } })
  await ready.promise
  const dashboard = await registerNativeDashboard(
    context,
    {
      backgroundManager: {
        getTasksByParentSession: (id) =>
          id === "lead"
            ? [
                {
                  id: "task",
                  parentSessionId: "lead",
                  parentMessageId: "message",
                  sessionId: "child",
                  agent: "explore",
                  description: "work",
                  prompt: "private",
                  status: "running",
                },
              ]
            : [],
        onVisibleChange: () => () => {},
      },
    },
    activity,
  )
  try {
    const result = await dashboard.get({ sessionID: "lead" })
    expect(result?.tasks.rows.map((row) => row.id)).toEqual(["task"])
    expect(result?.activity.agents.map((row) => row.sessionId)).toEqual(["child"])
    expect(JSON.stringify(result)).not.toContain("private")
  } finally {
    off()
    activity.dispose()
    await dashboard.dispose()
  }
})

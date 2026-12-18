import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import { JevRoutingConfigSchema } from "../../config/schema/jev-routing"
import { unsafeTestValue } from "../../../../../test-support/unsafe-test-value"
import { createDelegateTask } from "./tools"
import type { DelegateTaskToolOptions } from "./types"

const active = JevRoutingConfigSchema.parse({ mode: "active", timeout_ms: 100 })
const skills = ["alpha", "blocked", "beta"].map((name) => ({
  name,
  description: `Guidance for ${name}`,
  location: `skill://${name}/SKILL.md`,
  content: "PRIVATE SKILL BODY",
}))

type SkillActor = { readonly sessionID?: string; readonly agent?: string }
type NativeSkillRow = { readonly id?: string; name: string; description: string; location: string; content: string }

function fixture(
  mode: "active" | "observe" | "off" = "active",
  overrides: {
    readonly allSkills?: NativeSkillRow[]
    readonly availableFor?: ((actor: SkillActor) => Promise<NativeSkillRow[] | undefined>) | null
  } = {},
) {
  const launches: string[][] = []
  const manager = {
    nativeJobs: {},
    async launch(input: { skills: string[] }) {
      launches.push(input.skills)
      return { id: "bg_test", sessionId: "ses_child", status: "pending", description: "Test task", agent: "explore" }
    },
  }
  const client = {
    app: { agents: async () => ({ data: [{ name: "explore", mode: "subagent" }] }) },
    config: { get: async () => ({ data: { model: "openai/test" } }) },
    session: { messages: async () => ({ data: [] }) },
  }
  const task = createDelegateTask(
    unsafeTestValue<DelegateTaskToolOptions>({
      manager,
      client,
      directory: "/project",
      jevRouting: { ...active, mode },
      nativeSkills: {
        all: async () => overrides.allSkills ?? skills,
        ...(overrides.availableFor === null
          ? {}
          : { availableFor: overrides.availableFor ?? (async () => overrides.allSkills ?? skills) }),
      },
      disabledSkills: new Set(["blocked"]),
      connectedProvidersOverride: ["openai"],
      availableModelsOverride: new Set(["openai/test"]),
      userCategories: { quick: { model: "openai/test" } },
      agentOverrides: { explore: { model: "openai/test" } },
    }),
  )
  const execute = (selection: Record<string, unknown> = {}) =>
    task.execute(
      unsafeTestValue({
        description: "Review the task",
        prompt: "Review TypeScript changes; do not install dependencies.",
        subagent_type: "explore",
        run_in_background: true,
        ...selection,
      }),
      unsafeTestValue({
        sessionID: "ses_parent",
        messageID: "msg_parent",
        callID: "call_test",
        agent: "sisyphus",
        abort: new AbortController().signal,
      }),
    )
  return { execute, launches }
}

function reply(scores: number[]) {
  return Response.json({
    model: "jev-test",
    answers: Object.fromEntries(scores.map((score, index) => [`tier_${index}`, { type: "noul", noul: score }])),
  })
}

function replyPickAll(init?: RequestInit) {
  const body = JSON.parse(String(init?.body ?? "{}")) as { questions?: Record<string, unknown> }
  const keys = Object.keys(body.questions ?? {})
  return Response.json({
    model: "jev-test",
    answers: Object.fromEntries(keys.map((key) => [key, { type: "noul", noul: 0.95 }])),
  })
}

describe("delegate skill suggestions", () => {
  afterEach(() => {
    mock.restore()
  })

  test.each([
    { scores: [0.9, 0.8], expected: ["alpha", "beta"] },
    { scores: [0.1, 0.2], expected: [] },
  ])("selects only fitting enabled skills", async ({ scores, expected }) => {
    let request = ""
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      request = String(init?.body)
      return reply(scores)
    })
    const { execute, launches } = fixture()
    await execute()
    expect(launches).toEqual([expected])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(request).not.toContain("blocked")
    expect(request).not.toContain("PRIVATE SKILL BODY")
    const state = JSON.parse(request).state
    expect(state).toContain("Review the task")
    expect(state).toContain("TypeScript")
    expect(state).toContain("do not install dependencies")
    fetchMock.mockRestore()
  })

  test.each([{ load_skills: [] }, { load_skills: ["beta"] }])("preserves explicit selections", async (selection) => {
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected request")
    })
    const { execute, launches } = fixture()
    await execute(selection)
    expect(launches).toEqual([selection.load_skills])
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockRestore()
  })

  test("bounds and sanitizes supplied task context before selection", async () => {
    let request = ""
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      request = String(init?.body)
      return reply([0.9, 0.1])
    })
    const { execute, launches } = fixture()
    await execute({ prompt: `TypeScript api_key=synthetic-secret ${"\u{1F9EA} ".repeat(4000)}` })
    const state = JSON.parse(request).state
    expect(Buffer.byteLength(state)).toBeLessThanOrEqual(8192)
    expect(state).toContain("TypeScript")
    expect(state).not.toContain("synthetic-secret")
    expect(launches).toEqual([["alpha"]])
    fetchMock.mockRestore()
  })

  test.each(["off", "observe"] as const)("does not infer skills in %s mode", async (mode) => {
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected request")
    })
    const { execute, launches } = fixture(mode)
    await execute()
    expect(launches).toEqual([[]])
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockRestore()
  })

  test("does not infer skills when model routing is disabled", async () => {
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected request")
    })
    const { execute, launches } = fixture()
    await execute({ model_routing: false })
    expect(launches).toEqual([[]])
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockRestore()
  })

  test.each([
    ["http", () => new Response(null, { status: 503 })],
    ["invalid", () => Response.json({ model: "jev-test", answers: {} })],
    [
      "unknown ID",
      () =>
        Response.json({
          model: "jev-test",
          answers: { tier_0: { type: "noul", noul: 0.9 }, tier_99: { type: "noul", noul: 0.9 } },
        }),
    ],
  ])("continues delegation without skills after %s", async (_name, response) => {
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async () => response())
    const { execute, launches } = fixture()
    await execute()
    expect(launches).toEqual([[]])
    fetchMock.mockRestore()
  })

  test("continues delegation after a service timeout", async () => {
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "TimeoutError")), {
            once: true,
          })
        }),
    )
    const { execute, launches } = fixture()
    await execute()
    expect(launches).toEqual([[]])
    fetchMock.mockRestore()
  })

  test("continues delegation when the service is unavailable", async () => {
    const fetchMock = spyOn(globalThis, "fetch").mockRejectedValue(new Error("unavailable"))
    const { execute, launches } = fixture()
    await execute()
    expect(launches).toEqual([[]])
    fetchMock.mockRestore()
  })

  test("omits skills denied for the parent actor even when Jev selects every candidate", async () => {
    // given a host whose filtered list omits browser for the parent session and agent
    const catalog = [
      { id: "alpha", name: "alpha", description: "Guidance for alpha", location: "skill://alpha/SKILL.md", content: "A" },
      { id: "browser", name: "Browser", description: "In-app browser", location: "skill://browser/SKILL.md", content: "B" },
    ]
    const seenActors: SkillActor[] = []
    let request = ""
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      request = String(init?.body)
      return replyPickAll(init)
    })
    const { execute, launches } = fixture("active", {
      allSkills: catalog,
      availableFor: async (actor) => {
        seenActors.push(actor)
        return actor.sessionID === "ses_parent" ? [catalog[0]] : catalog
      },
    })

    // when task runs with load_skills omitted
    await execute()

    // then browser is excluded from suggested skills and both actors were queried
    expect(launches).toEqual([["alpha"]])
    expect(seenActors).toEqual([
      { sessionID: "ses_parent", agent: "sisyphus" },
      { agent: "explore" },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(request).not.toContain("Browser")
    fetchMock.mockRestore()
  })

  test("omits skills denied for the target child agent even when allowed for the parent session", async () => {
    // given an attached parent session that allows browser while the unborn child agent denies it
    const catalog = [
      { id: "alpha", name: "alpha", description: "Guidance for alpha", location: "skill://alpha/SKILL.md", content: "A" },
      { id: "browser", name: "Browser", description: "In-app browser", location: "skill://browser/SKILL.md", content: "B" },
    ]
    const seenActors: SkillActor[] = []
    let request = ""
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      request = String(init?.body)
      return replyPickAll(init)
    })
    const { execute, launches } = fixture("active", {
      allSkills: catalog,
      availableFor: async (actor) => {
        seenActors.push(actor)
        return actor.sessionID === "ses_parent" ? catalog : [catalog[0]]
      },
    })

    // when task runs with load_skills omitted
    await execute()

    // then the intersection omits browser and queries the child agent without sessionID
    expect(launches).toEqual([["alpha"]])
    expect(seenActors).toEqual([
      { sessionID: "ses_parent", agent: "sisyphus" },
      { agent: "explore" },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(request).not.toContain("Browser")
    fetchMock.mockRestore()
  })

  test("checks Sisyphus-Junior as the target actor for category delegation", async () => {
    // given category delegation where Sisyphus-Junior denies browser
    const catalog = [
      { id: "alpha", name: "alpha", description: "Guidance for alpha", location: "skill://alpha/SKILL.md", content: "A" },
      { id: "browser", name: "Browser", description: "In-app browser", location: "skill://browser/SKILL.md", content: "B" },
    ]
    const seenActors: SkillActor[] = []
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => replyPickAll(init))
    const { execute, launches } = fixture("active", {
      allSkills: catalog,
      availableFor: async (actor) => {
        seenActors.push(actor)
        return actor.agent === "Sisyphus-Junior" ? [catalog[0]] : catalog
      },
    })

    // when task delegates by category with load_skills omitted
    await execute({ subagent_type: undefined, category: "quick" })

    // then target actor is Sisyphus-Junior without sessionID and browser is omitted
    expect(launches).toEqual([["alpha"]])
    expect(seenActors).toEqual([
      { sessionID: "ses_parent", agent: "sisyphus" },
      { agent: "Sisyphus-Junior" },
    ])
    fetchMock.mockRestore()
  })

  test("degrades to no auto-suggested skills when the host lacks the filtered list", async () => {
    // given an older host without availableFor
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected Jev request on unfiltered fallback")
    })
    const { execute, launches } = fixture("active", { availableFor: null })

    // when task runs with load_skills omitted
    await execute()

    // then delegation succeeds with no auto-suggested skills and never calls Jev
    expect(launches).toEqual([[]])
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockRestore()
  })

  test("degrades to no auto-suggested skills when the filtered list fails", async () => {
    // given a host whose filtered list rejects
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected Jev request after filter failure")
    })
    const { execute, launches } = fixture("active", {
      availableFor: async () => {
        throw new Error("host filter unavailable")
      },
    })

    // when task runs with load_skills omitted
    await execute()

    // then delegation succeeds with no auto-suggested skills and never falls back to unfiltered candidates
    expect(launches).toEqual([[]])
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockRestore()
  })

  test("keeps explicit denied load_skills untouched even when host lacks the filtered list", async () => {
    // given an older host without availableFor and an explicit load_skills request
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("Unexpected Jev request")
    })
    const { execute, launches } = fixture("active", { availableFor: null })

    // when caller explicitly passes load_skills
    await execute({ load_skills: ["Browser"] })

    // then the explicit selection reaches host admission unchanged
    expect(launches).toEqual([["Browser"]])
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockRestore()
  })
})

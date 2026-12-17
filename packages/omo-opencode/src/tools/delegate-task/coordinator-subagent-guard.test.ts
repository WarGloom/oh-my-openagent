/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"

/**
 * Regression test for issue #4027: coordinator agents must not be selectable as
 * subagent targets via task(). Symmetric guard to PR #4065 (team_create caller
 * eligibility) — this covers the TARGET side of delegation.
 */
import { resolveSubagentExecution } from "./subagent-resolver"
import { COORDINATOR_AGENT_NAMES } from "./constants"
import type { ExecutorContext } from "./executor-types"

function makeCtx(input: { agents?: unknown[]; agentOverrides?: ExecutorContext["agentOverrides"] } = {}): ExecutorContext {
  return {
    client: {
      app: { agents: async () => ({ data: input.agents ?? [] }) },
      config: { get: async () => ({ data: {} }) },
    } as unknown as ExecutorContext["client"],
    manager: {} as unknown as ExecutorContext["manager"],
    directory: "/tmp/test",
    ...(input.agentOverrides ? { agentOverrides: input.agentOverrides } : {}),
  }
}

describe("coordinator subagent guard (#4027)", () => {
  for (const coordinatorName of COORDINATOR_AGENT_NAMES) {
    test(`#given subagent_type="${coordinatorName}" #when resolveSubagentExecution is called #then it is rejected before spawning`, async () => {
      //#given
      const ctx = makeCtx()
      const args = {
        subagent_type: coordinatorName,
        prompt: "do something",
        load_skills: [],
        run_in_background: false,
        description: "test delegation",
      }

      //#when
      const result = await resolveSubagentExecution(args, ctx, "sisyphus", "")

      //#then
      expect(result.error).toBeDefined()
      expect(result.agentToUse).toBe("")
      expect(result.error).toContain(coordinatorName)
      expect(result.error).toContain("coordinator agent")
    })
  }

  test("#given subagent_type=prometheus #when resolveSubagentExecution is called #then error names the agent and explains the conflict", async () => {
    //#given
    const ctx = makeCtx()
    const args = {
      subagent_type: "prometheus",
      prompt: "plan something",
      load_skills: [],
      run_in_background: false,
      description: "test delegation",
    }

    //#when
    const result = await resolveSubagentExecution(args, ctx, "sisyphus", "")

    //#then
    expect(result.error).toContain("prometheus")
    expect(result.error).toContain("coordinator")
    expect(result.error).toContain('category="deep-low"')
    expect(result.error).toContain('subagent_type="oracle"')
    expect(result.error).not.toContain("hephaestus")
    expect(result.agentToUse).toBe("")
    expect(result.categoryModel).toBeUndefined()
  })

  test("#given subagent_type=hephaestus #when resolveSubagentExecution is called #then it is rejected with category guidance", async () => {
    //#given
    const ctx = makeCtx()
    const args = {
      subagent_type: "hephaestus",
      prompt: "write some code",
      load_skills: [],
      run_in_background: false,
      description: "test delegation",
    }

    //#when
    const result = await resolveSubagentExecution(args, ctx, "sisyphus", "")

    //#then
    expect(result.agentToUse).toBe("")
    expect(result.categoryModel).toBeUndefined()
    expect(result.error).toContain('Cannot use subagent_type="hephaestus" directly')
    expect(result.error).toContain('Use category="deep"')
  })

  test("#given subagent_type=sisyphus #when resolveSubagentExecution is called #then sisyphus is NOT blocked by coordinator guard (registry: eligible)", async () => {
    //#given — sisyphus is verdict:'eligible' in AGENT_ELIGIBILITY_REGISTRY; it must not be rejected by the coordinator guard
    const ctx = makeCtx()
    const args = {
      subagent_type: "sisyphus",
      prompt: "do team-mode work",
      load_skills: [],
      run_in_background: false,
      description: "test delegation",
    }

    //#when
    const result = await resolveSubagentExecution(args, ctx, "sisyphus", "")

    //#then — sisyphus may fail for primary-agent reasons (separate guard), but NOT the coordinator guard
    expect(result.error).not.toContain("coordinator agent")
  })

  test("#given subagent_type=atlas #when resolveSubagentExecution is called #then atlas is NOT blocked by coordinator guard (registry: eligible)", async () => {
    //#given — atlas is verdict:'eligible' in AGENT_ELIGIBILITY_REGISTRY; it must not be rejected by the coordinator guard
    const ctx = makeCtx()
    const args = {
      subagent_type: "atlas",
      prompt: "do team-mode work",
      load_skills: [],
      run_in_background: false,
      description: "test delegation",
    }

    //#when
    const result = await resolveSubagentExecution(args, ctx, "sisyphus", "")

    //#then — atlas may fail for primary-agent reasons (separate guard), but NOT the coordinator guard
    expect(result.error).not.toContain("coordinator agent")
  })

  test("#given subagent_type=prometheus AND allowPrimaryAgentDelegation=true #when resolveSubagentExecution is called #then prometheus is STILL rejected (registry hard-reject is authoritative)", async () => {
    //#given — prometheus is verdict:'hard-reject' in AGENT_ELIGIBILITY_REGISTRY; the coordinator guard must fire even when the team-mode resolver opts into primary-agent delegation
    const ctx = makeCtx()
    const args = {
      subagent_type: "prometheus",
      prompt: "plan something",
      load_skills: [],
      run_in_background: false,
      description: "test delegation",
    }

    //#when
    const result = await resolveSubagentExecution(args, ctx, "sisyphus", "", { allowPrimaryAgentDelegation: true })

    //#then
    expect(result.error).toContain("prometheus")
    expect(result.error).toContain("coordinator agent")
    expect(result.agentToUse).toBe("")
  })
})

describe("explicit Prometheus delegation opt-in (agents.prometheus.mode = all)", () => {
  const optIn = { prometheus: { mode: "all" as const } }
  const callableRegistry = [
    { name: "Prometheus - Plan Builder", mode: "all" },
    { name: "prometheus", mode: "all", hidden: true },
  ]
  const primaryRegistry = [
    { name: "Prometheus - Plan Builder", mode: "primary" },
    { name: "prometheus", mode: "primary", hidden: true },
  ]
  const args = {
    subagent_type: "prometheus",
    prompt: "plan something",
    load_skills: [],
    run_in_background: false,
    description: "test delegation",
  }

  test("#given the override and a mode-all registry entry #when a worker parent delegates #then the existing planner is selected by its registered name", async () => {
    const result = await resolveSubagentExecution(
      args,
      makeCtx({ agents: callableRegistry, agentOverrides: optIn }),
      "sisyphus",
      "",
    )

    expect(result.error).toBeUndefined()
    expect(result.agentToUse).toBe("Prometheus - Plan Builder")
  })

  test("#given a mode-all registry entry without the override #when delegating #then the coordinator guard still rejects", async () => {
    const result = await resolveSubagentExecution(args, makeCtx({ agents: callableRegistry }), "sisyphus", "")

    expect(result.agentToUse).toBe("")
    expect(result.error).toContain("coordinator agent")
  })

  test("#given the override but a primary-only registry entry #when delegating #then it is rejected as not callable", async () => {
    for (const allowPrimaryAgentDelegation of [false, true]) {
      const result = await resolveSubagentExecution(
        args,
        makeCtx({ agents: primaryRegistry, agentOverrides: optIn }),
        "sisyphus",
        "",
        { allowPrimaryAgentDelegation },
      )

      expect(result.agentToUse).toBe("")
      expect(result.error).toBeDefined()
    }
  })

  test("#given the override #when a plan-family parent targets any plan-family name #then recursion is rejected", async () => {
    for (const parent of ["prometheus", "Prometheus - Plan Builder", "plan"]) {
      for (const target of ["prometheus", "Prometheus - Plan Builder", "plan"]) {
        const result = await resolveSubagentExecution(
          { ...args, subagent_type: target },
          makeCtx({ agents: callableRegistry, agentOverrides: optIn }),
          parent,
          "",
        )

        expect(result.agentToUse).toBe("")
        expect(result.error).toContain("plan-family")
      }
    }
  })

  test("#given the override on another coordinator-shaped name #when delegating to prometheus without its own override #then the guard is keyed on prometheus only", async () => {
    const result = await resolveSubagentExecution(
      args,
      makeCtx({ agents: callableRegistry, agentOverrides: { atlas: { mode: "all" } } }),
      "sisyphus",
      "",
    )

    expect(result.error).toContain("coordinator agent")
  })

  test("#given the override #when the team resolver asks (allowPrimaryAgentDelegation) #then the coordinator guard still rejects", async () => {
    const result = await resolveSubagentExecution(
      args,
      makeCtx({ agents: callableRegistry, agentOverrides: optIn }),
      "sisyphus",
      "",
      { allowPrimaryAgentDelegation: true },
    )

    expect(result.agentToUse).toBe("")
    expect(result.error).toContain("coordinator agent")
  })

  test("#given the canonical display name set explicitly #when delegating #then the opt-in still applies", async () => {
    const result = await resolveSubagentExecution(
      args,
      makeCtx({
        agents: callableRegistry,
        agentOverrides: { prometheus: { mode: "all", displayName: "Prometheus - Plan Builder" } },
      }),
      "sisyphus",
      "",
    )

    expect(result.agentToUse).toBe("Prometheus - Plan Builder")
  })

  test("#given a renamed planner or another agent claiming a planner name #when delegating #then the guard stays closed", async () => {
    const overridesList = [
      { prometheus: { mode: "all" as const, displayName: "Planner" } },
      { prometheus: { mode: "all" as const }, oracle: { displayName: "Prometheus - Plan Builder" } },
      { prometheus: { mode: "all" as const }, explore: { displayName: "PROMETHEUS" } },
    ]
    for (const agentOverrides of overridesList) {
      for (const subagent_type of ["prometheus", "Prometheus - Plan Builder"]) {
        const result = await resolveSubagentExecution(
          { ...args, subagent_type },
          makeCtx({ agents: callableRegistry, agentOverrides }),
          "sisyphus",
          "",
        )

        expect(result.agentToUse).toBe("")
        expect(result.error).toContain("coordinator agent")
      }
    }
  })
})

export {}

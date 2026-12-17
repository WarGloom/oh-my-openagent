import { describe, expect, it, mock } from "bun:test"
import type { V2AgentInfo, V2ModelInfo } from "../context-types"
import { createFakePluginContext } from "../fake-plugin-context"
import { installConfigBridge } from "./install-config-bridge"
import { migratePermissionConfig } from "./migrate-agent"
import { bindModelConfigReload } from "../model-config-reload"

type ConfigHook = Parameters<typeof installConfigBridge>[1]

const build: V2AgentInfo = {
  id: "build",
  name: "build",
  mode: "primary",
  hidden: false,
  permissions: [{ action: "*", resource: "*", effect: "allow" }],
}

const opus: V2ModelInfo = {
  id: "claude-opus",
  modelID: "claude-opus",
  providerID: "anthropic",
  name: "Claude Opus",
  status: "active",
  enabled: true,
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  limit: { context: 200_000, output: 8_000 },
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 15))

const sisyphusConfig = {
  agent: {
    Sisyphus: {
      prompt: "You orchestrate.",
      description: "Main",
      mode: "primary",
      color: "#112233",
      model: "anthropic/claude-opus",
    },
  },
  default_agent: "Sisyphus",
}

function hookReturning(config: Record<string, unknown>): ConfigHook {
  return async (target) => {
    Object.assign(target, config)
  }
}

describe("installConfigBridge", () => {
  it("gate repair: coalesces model notifications and drains an in-flight refresh before disposing transforms", async () => {
    // given
    const fake = createFakePluginContext({ agents: [build] })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let notify: (() => void) | undefined
    let stopped = false
    let runs = 0
    let concurrent = 0
    let maximum = 0
    const hook: ConfigHook = async (config) => {
      runs += 1
      concurrent += 1
      maximum = Math.max(maximum, concurrent)
      if (runs === 2) {
        entered.resolve()
        await release.promise
      }
      config.agent = { reloaded: { mode: "subagent", model: `test/round-${runs}` } }
      concurrent -= 1
    }
    bindModelConfigReload(hook, {
      reload: () => {},
      watch: (listener) => {
        notify = listener
        return () => {
          stopped = true
        }
      },
    })
    const dispose = await installConfigBridge(fake.context, hook, { warn: () => {} })
    let drain: Promise<void> | undefined
    try {
      if (!notify) throw new Error("Model watcher was not subscribed")
      // when
      notify()
      notify()
      notify()
      await entered.promise
      notify()
      notify()
      notify()
      drain = dispose()
      // then
      expect(stopped).toBe(true)
      expect(fake.builtAgents().has("reloaded")).toBe(true)
      release.resolve()
      await drain
      expect(runs).toBe(3)
      expect(maximum).toBe(1)
      expect([...fake.builtAgents().keys()]).toEqual(["build"])
      expect(fake.activeSubscribers()).toBe(0)
    } finally {
      release.resolve()
      await (drain ?? dispose())
    }
  })

  describe("#given a config hook that defines agents", () => {
    it("#when installed #then the agents exist on the host with their mapped fields and the default agent is set", async () => {
      // given
      const fake = createFakePluginContext({ agents: [build] })

      // when
      await installConfigBridge(fake.context, hookReturning(sisyphusConfig), { warn: () => {}, debounceMs: 0 })

      // then
      const sisyphus = fake.builtAgents().get("Sisyphus")
      expect(sisyphus).toMatchObject({
        system: "You orchestrate.",
        description: "Main",
        mode: "primary",
        color: "#112233",
        model: { providerID: "anthropic", id: "claude-opus" },
      })
      expect(fake.defaultAgent()).toBe("Sisyphus")
      expect(fake.builtAgents().has("build")).toBe(true)
    })

    it("#when the config disables an agent #then that agent is removed from the host", async () => {
      // given
      const fake = createFakePluginContext({ agents: [build] })
      const hook = hookReturning({ agent: { build: { disable: true } } })

      // when
      await installConfigBridge(fake.context, hook, { warn: () => {}, debounceMs: 0 })

      // then
      expect(fake.builtAgents().has("build")).toBe(false)
    })
  })

  describe("#given a config hook that defines MCP servers", () => {
    const mcpConfig = {
      mcp: {
        context7: { type: "remote", url: "https://mcp.context7.com/mcp", enabled: true },
        lsp: { type: "local", command: ["node", "lsp.mjs"], enabled: false },
        broken: { type: "ftp" },
      },
    }

    it("#when installed #then valid servers exist on the host in 2.x form and the invalid one is skipped with a warning", async () => {
      // given
      const fake = createFakePluginContext()
      const warn = mock((_message: string) => {})

      // when
      await installConfigBridge(fake.context, hookReturning(mcpConfig), { warn, debounceMs: 0 })

      // then
      expect(fake.builtMcp().get("context7")).toEqual({
        type: "remote",
        url: "https://mcp.context7.com/mcp",
        disabled: false,
      })
      expect(fake.builtMcp().get("lsp")).toMatchObject({ type: "local", command: ["node", "lsp.mjs"], disabled: true })
      expect(fake.builtMcp().has("broken")).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('"broken"')
    })

    it("#when the hook output changes on a later run #then the MCP registry is reloaded as well", async () => {
      // given
      const fake = createFakePluginContext()
      let round = 0
      const hook: ConfigHook = async (config) => {
        round += 1
        Object.assign(config, { mcp: { stub: { type: "remote", url: `https://example.test/${round}` } } })
      }
      await installConfigBridge(fake.context, hook, { warn: () => {}, debounceMs: 0 })
      const before = fake.mcpReloadCount()

      // when
      fake.emit({ type: "provider.updated" })
      await settle()

      // then
      expect(fake.builtMcp().get("stub")).toMatchObject({ url: "https://example.test/2" })
      expect(fake.mcpReloadCount()).toBe(before + 1)
    })
  })

  describe("#given a config hook that defines commands", () => {
    const commandConfig = {
      command: {
        triage: { template: "Triage: $ARGUMENTS", description: "Triage an issue", agent: "Sisyphus" },
        broken: { description: "no template" },
      },
    }

    it("#when installed #then valid commands exist on the host and the invalid one is skipped with a warning", async () => {
      // given
      const fake = createFakePluginContext()
      const warn = mock((_message: string) => {})

      // when
      await installConfigBridge(fake.context, hookReturning(commandConfig), { warn, debounceMs: 0 })

      // then
      expect([...fake.builtCommands().keys()]).toEqual(["triage"])
      expect(fake.builtCommands().get("triage")?.description).toBe("Triage an issue")
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain('"broken"')
    })

    it("#when the command runs #then the plugin's before-hook sees it and the session gets the rewritten prompt", async () => {
      // given
      const fake = createFakePluginContext()
      const beforeCommand = mock(async (_input: unknown, output: { parts: Array<{ type: string; text?: string }> }) => {
        output.parts[0] = { type: "text", text: `${output.parts[0]?.text} [hooked]` }
      })

      // when
      await installConfigBridge(fake.context, hookReturning(commandConfig), {
        warn: () => {},
        debounceMs: 0,
        beforeCommand,
      })
      await fake
        .builtCommands()
        .get("triage")
        ?.execute({
          invocationID: "command_1",
          agent: "Sisyphus",
          sessionID: "ses_1",
          prompt: { text: "login bug" },
          delivery: "steer",
        })

      // then
      expect(beforeCommand).toHaveBeenCalledTimes(1)
      expect(fake.sessionCalls.map((call) => call.kind)).toEqual(["switchAgent", "prompt"])
      expect(fake.sessionCalls[1]).toEqual({
        kind: "prompt",
        input: { sessionID: "ses_1", text: "Triage: login bug [hooked]", delivery: "steer" },
      })
    })

    it("#when the hook output changes on a later run #then the command registry is reloaded too", async () => {
      // given
      const fake = createFakePluginContext()
      let round = 0
      const hook: ConfigHook = async (config) => {
        round += 1
        Object.assign(config, { command: { triage: { template: `round ${round}` } } })
      }
      await installConfigBridge(fake.context, hook, { warn: () => {}, debounceMs: 0 })
      const before = fake.commandReloadCount()

      // when
      fake.emit({ type: "provider.updated" })
      await settle()

      // then
      expect(fake.commandReloadCount()).toBe(before + 1)
    })
  })

  describe("#given native OpenGateway registration", () => {
    it.each([false, true])(
      "#when connected=%s #then the host connection gates catalog availability",
      async (connected) => {
        // given
        const fake = createFakePluginContext({ connectedIntegrations: connected ? ["opengateway"] : [] })
        // when
        const dispose = await installConfigBridge(fake.context, async () => {}, { warn: () => {} })
        try {
          // then
          expect(fake.builtIntegrations().get("opengateway")?.methods).toEqual([
            { type: "key", label: "Manually enter API Key" },
            { type: "env", names: ["OPENGATEWAY_API_KEY"] },
          ])
          expect(fake.builtProviders().get("opengateway")?.provider).toMatchObject({
            activation: "auto",
            settings: { baseURL: "https://apis.opengateway.ai/v1" },
          })
          expect((await fake.context.provider.list()).data.some((provider) => provider.id === "opengateway")).toBe(
            connected,
          )
          const model = fake.builtProviders().get("opengateway")?.models.get("anthropic/claude-fable-5")
          expect(model).toMatchObject({
            limit: { context: 1_000_000, output: 128_000 },
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
            cost: [{ input: 10, output: 50, cache: { read: 1, write: 12.5 } }],
          })
        } finally {
          await dispose()
        }
      },
    )

    it("#when the host owns provider settings and a model #then catalog defaults preserve them", async () => {
      // given
      const custom = {
        ...opus,
        id: "anthropic/claude-fable-5",
        providerID: "opengateway",
        limit: { context: 123_456, output: 789 },
      }
      const fake = createFakePluginContext({
        providers: [
          {
            id: "opengateway",
            name: "User gateway",
            activation: "enabled",
            package: "user-package",
            settings: { baseURL: "https://user.invalid" },
          },
        ],
        models: [custom],
      })
      // when
      const dispose = await installConfigBridge(fake.context, async () => {}, { warn: () => {} })
      try {
        // then
        expect(fake.builtProviders().get("opengateway")?.provider).toMatchObject({
          name: "User gateway",
          package: "user-package",
          settings: { baseURL: "https://user.invalid" },
        })
        expect(fake.builtProviders().get("opengateway")?.models.get(custom.id)).toEqual(custom)
      } finally {
        await dispose()
      }
    })

    it("#when the hook reads native provider facts #then headers and effective limits arrive without catalog vision routing", async () => {
      // given
      const fake = createFakePluginContext({
        providers: [
          { id: "anthropic", name: "Anthropic", activation: "enabled", headers: { "anthropic-beta": "context-1m" } },
        ],
        models: [
          {
            ...opus,
            limit: { context: 765_432, output: 8_000 },
            capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          },
        ],
      })
      let seen: unknown
      // when
      const dispose = await installConfigBridge(
        fake.context,
        async (config) => {
          seen = structuredClone(config.provider)
        },
        { warn: () => {} },
      )
      try {
        // then
        expect(seen).toEqual({
          anthropic: {
            options: { headers: { "anthropic-beta": "context-1m" } },
            models: { "claude-opus": { limit: { context: 765_432 } } },
          },
        })
      } finally {
        await dispose()
      }
    })
  })

  describe("#given the snapshot handed to the config hook", () => {
    it("#when invoked #then it carries the host default model and empty agent, command and mcp maps", async () => {
      // given
      const fake = createFakePluginContext({ models: [opus], defaultModel: opus })
      const seen: Record<string, unknown>[] = []

      // when
      await installConfigBridge(
        fake.context,
        async (config) => void seen.push(structuredClone(config as Record<string, unknown>)),
        { warn: () => {}, debounceMs: 0 },
      )

      // then
      expect(seen[0]).toMatchObject({ model: "anthropic/claude-opus", agent: {}, command: {}, mcp: {} })
    })
  })

  describe("#given global permission and tools rules in the config", () => {
    it("#when installed #then every agent, existing or new, receives them before its own rules", async () => {
      // given
      const fake = createFakePluginContext({ agents: [build] })
      const hook = hookReturning({
        permission: { task: "deny" },
        tools: { "grep_app_*": false },
        agent: { Sisyphus: { permission: { question: "allow" } } },
      })

      // when
      await installConfigBridge(fake.context, hook, { warn: () => {}, debounceMs: 0 })

      // then
      const globalRules = [
        { action: "grep_app_*", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
      ]
      expect(fake.builtAgents().get("build")?.permissions.slice(-2)).toEqual(globalRules)
      const sisyphus = fake.builtAgents().get("Sisyphus")?.permissions ?? []
      expect(sisyphus.slice(-3)).toEqual([...globalRules, { action: "question", resource: "*", effect: "allow" }])
    })
  })

  describe("#given Prometheus registered for subagent use", () => {
    const planFamilyDenies = [
      { action: "subagent", resource: "plan", effect: "deny" },
      { action: "subagent", resource: "prometheus", effect: "deny" },
      { action: "subagent", resource: "Prometheus - Plan Builder", effect: "deny" },
    ]
    const permissions = [
      { task: "allow", "*": "deny" },
      { task: "allow", "*": "ask" },
      { task: "ask", subagent: "allow" },
    ]

    it.each(permissions)("#when installed with %o #then its rules keep their order and only the plan-family denies follow", async (permission) => {
      // given both registered Prometheus names and an unrelated mode-all agent with the same rules
      const fake = createFakePluginContext({ agents: [build] })
      const hook = hookReturning({
        agent: {
          "Prometheus - Plan Builder": { mode: "all", permission },
          prometheus: { mode: "all", hidden: true, permission },
          reviewer: { mode: "all", permission },
        },
      })

      // when
      await installConfigBridge(fake.context, hook, { warn: () => {}, debounceMs: 0 })

      // then
      const original = migratePermissionConfig(undefined, permission)
      for (const id of ["Prometheus - Plan Builder", "prometheus"]) {
        const rules = fake.builtAgents().get(id)?.permissions ?? []
        expect(rules.slice(-(original.length + planFamilyDenies.length))).toEqual([...original, ...planFamilyDenies])
      }
      expect(fake.builtAgents().get("reviewer")?.permissions.slice(-original.length)).toEqual(original)
    })

    it("#when Prometheus stays primary #then no denies are added", async () => {
      const fake = createFakePluginContext({ agents: [build] })
      const hook = hookReturning({ agent: { "Prometheus - Plan Builder": { mode: "primary", permission: { task: "allow" } } } })

      await installConfigBridge(fake.context, hook, { warn: () => {}, debounceMs: 0 })

      expect(fake.builtAgents().get("Prometheus - Plan Builder")?.permissions.at(-1)).toEqual({
        action: "subagent",
        resource: "*",
        effect: "allow",
      })
    })
  })

  describe("#given the host changes after setup", () => {
    it("#when a provider update arrives and the hook output changed #then the agents are refreshed once", async () => {
      // given
      const fake = createFakePluginContext({ agents: [build] })
      let round = 0
      const hook: ConfigHook = async (config) => {
        round += 1
        Object.assign(config, { agent: { Sisyphus: { prompt: `round ${round}` } } })
      }
      await installConfigBridge(fake.context, hook, { warn: () => {}, debounceMs: 0 })
      const reloadsAfterInstall = fake.reloadCount()

      // when
      fake.emit({ type: "provider.updated" })
      await settle()

      // then
      expect(fake.builtAgents().get("Sisyphus")?.system).toBe("round 2")
      expect(fake.reloadCount()).toBe(reloadsAfterInstall + 1)
    })

    it("#when the refreshed output is identical #then the host is not reloaded again", async () => {
      // given
      const fake = createFakePluginContext({ agents: [build] })
      await installConfigBridge(fake.context, hookReturning(sisyphusConfig), { warn: () => {}, debounceMs: 0 })
      const reloadsAfterInstall = fake.reloadCount()

      // when
      fake.emit({ type: "model.updated" })
      await settle()

      // then
      expect(fake.reloadCount()).toBe(reloadsAfterInstall)
    })

    it("#when an unrelated event arrives #then the config hook is not run again", async () => {
      // given
      const fake = createFakePluginContext({ agents: [build] })
      const hook = mock(async (_config: unknown) => {})
      await installConfigBridge(fake.context, hook as ConfigHook, { warn: () => {}, debounceMs: 0 })

      // when
      fake.emit({ type: "session.idle" })
      await settle()

      // then
      expect(hook).toHaveBeenCalledTimes(1)
    })
  })

  describe("#given the installed bridge is disposed", () => {
    it("#when disposed #then the event subscription ends and later events change nothing", async () => {
      // given
      const fake = createFakePluginContext({ agents: [build] })
      const hook = mock(async (_config: unknown) => {})
      const dispose = await installConfigBridge(fake.context, hook as ConfigHook, { warn: () => {}, debounceMs: 0 })
      expect(fake.activeSubscribers()).toBe(1)

      // when
      await dispose()
      fake.emit({ type: "provider.updated" })
      await settle()

      // then
      expect(fake.activeSubscribers()).toBe(0)
      expect(hook).toHaveBeenCalledTimes(1)
    })
  })

  describe("#given a config hook that throws", () => {
    it("#when installed #then setup does not fail, a warning is logged, and the host agents are untouched", async () => {
      // given
      const fake = createFakePluginContext({ agents: [build] })
      const warn = mock((_message: string) => {})
      const failing: ConfigHook = async () => {
        throw new Error("config exploded")
      }

      // when
      const install = installConfigBridge(fake.context, failing, { warn, debounceMs: 0 })

      // then
      await expect(install).resolves.toBeFunction()
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]?.[0]).toContain("config exploded")
      expect([...fake.builtAgents().keys()]).toEqual(["build"])
    })
  })

  describe("#given the host Explore agent that denies the skill action by default", () => {
    // Mirrors the host Permission.evaluate: the LAST rule whose action and resource globs match wins.
    const glob = (value: string, pattern: string) => {
      if (pattern === value) return true
      if (!pattern.includes("*")) return false
      const parts = pattern.split("*")
      return value.startsWith(parts[0] ?? "") && value.endsWith(parts[parts.length - 1] ?? "")
    }
    const wins = (
      rules: ReadonlyArray<{ action: string; resource: string; effect: string }>,
      action: string,
      resource: string,
    ) => rules.findLast((rule) => glob(action, rule.action) && glob(resource, rule.resource))?.effect
    // The host Explore defaults (packages/core/src/plugin/agent.ts): a leading deny-all, action allows
    // with no skill allow, and a subagent deny.
    const explore: V2AgentInfo = {
      id: "explore",
      name: "explore",
      mode: "subagent",
      hidden: false,
      permissions: [
        { action: "*", resource: "*", effect: "deny" },
        { action: "shell", resource: "*", effect: "allow" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "subagent", resource: "*", effect: "deny" },
      ],
    }
    const restricted: V2AgentInfo = {
      id: "general",
      name: "general",
      mode: "subagent",
      hidden: false,
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    }

    it("#when installed with no skill rules #then Explore allows the skill action while other restrictions stand", async () => {
      // given
      const fake = createFakePluginContext({ agents: [explore, restricted] })

      // when
      await installConfigBridge(fake.context, hookReturning({}), { warn: () => {}, debounceMs: 0 })

      // then
      const rules = fake.builtAgents().get("explore")?.permissions ?? []
      expect(wins(rules, "skill", "codebase-memory")).toBe("allow")
      expect(wins(rules, "subagent", "*")).toBe("deny")
      expect(wins(rules, "shell", "*")).toBe("allow")
      // scope: a non-preload agent keeps its deny for the skill action.
      expect(wins(fake.builtAgents().get("general")?.permissions ?? [], "skill", "codebase-memory")).toBe("deny")
    })

    it("#when the user denies the skill action globally #then that deny overrides the intended Explore default", async () => {
      // given
      const fake = createFakePluginContext({ agents: [explore] })

      // when
      await installConfigBridge(fake.context, hookReturning({ permission: { skill: "deny" } }), {
        warn: () => {},
        debounceMs: 0,
      })

      // then
      expect(wins(fake.builtAgents().get("explore")?.permissions ?? [], "skill", "codebase-memory")).toBe("deny")
    })

    it("#when the user denies one skill on Explore #then only that skill is blocked and the rest stay allowed", async () => {
      // given
      const fake = createFakePluginContext({ agents: [explore] })
      const hook = hookReturning({ agent: { explore: { permission: { skill: { "codebase-memory": "deny" } } } } })

      // when
      await installConfigBridge(fake.context, hook, { warn: () => {}, debounceMs: 0 })

      // then
      const rules = fake.builtAgents().get("explore")?.permissions ?? []
      expect(wins(rules, "skill", "codebase-memory")).toBe("deny")
      expect(wins(rules, "skill", "other-skill")).toBe("allow")
    })
  })
})

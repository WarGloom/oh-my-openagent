import { expect, spyOn, test } from "bun:test"
import { JevRoutingConfigSchema } from "../config/schema/jev-routing"
import type { OhMyOpenCodeConfig } from "../config"
import { bindCodeModeWorkerRouting, registerCodeModeWorkerRouting } from "./codemode-worker-tool"
import type { V2AgentInfo, V2ModelInfo } from "./context-types"
import { createPluginInput } from "./create-plugin-input"
import { createFakePluginContext } from "./fake-plugin-context"
import { createSessionTracker } from "./session-tracker"

const general: V2AgentInfo = {
  id: "general",
  name: "General",
  mode: "subagent",
  hidden: false,
  permissions: [],
  model: { providerID: "fixture", id: "named", variant: "low" },
}
const junior: V2AgentInfo = {
  id: "sisyphus-junior",
  name: "Sisyphus-Junior",
  mode: "subagent",
  hidden: true,
  permissions: [],
}
const model = (id: string, ...variants: string[]): V2ModelInfo => ({
  id,
  modelID: id,
  providerID: "fixture",
  name: id,
  status: "active",
  enabled: true,
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: variants.map((variant) => ({ id: variant })),
  limit: { context: 8192, output: 2048 },
})
const brief = "Summarize the exported API of the assigned module."
const config: OhMyOpenCodeConfig = {
  jev_routing: JevRoutingConfigSchema.parse({ mode: "active", default: "summary-fixture" }),
  categories: { "summary-fixture": { model: "fixture/category", variant: "medium" } },
}

async function fixture(overrides: OhMyOpenCodeConfig = {}, agents = [general, junior]) {
  const host = createFakePluginContext({
    directory: process.cwd(),
    agents,
    models: [model("category", "medium", "low"), model("named", "low"), model("pinned", "high", "low")],
  })
  const input = createPluginInput(host.context, { tracker: createSessionTracker(), warn: () => {} })
  const hooks = {}
  bindCodeModeWorkerRouting(hooks, { client: input.client, config: { ...config, ...overrides } })
  const registration = await registerCodeModeWorkerRouting(host.context, hooks)
  const tool = (await host.context.tool.list()).find((entry) => entry.name === "resolve_worker")
  if (!registration || !tool) throw new Error("The worker resolver was not registered")
  return {
    host,
    resolve: async (pins: Record<string, unknown>) =>
      (
        await tool.execute(
          { brief, ...pins },
          {
            id: "resolve_fixture",
            sessionID: "ses_fixture",
            agent: "build",
            messageID: "msg_fixture",
            signal: new AbortController().signal,
            progress: async () => {},
          },
        )
      ).output,
  }
}

test("uses the configured default with a visible reason when Jev is unavailable and dispatches nothing", async () => {
  using router = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }))
  const { host, resolve } = await fixture()
  const output = await resolve({})
  expect(output).toEqual({
    status: "resolved",
    category: "summary-fixture",
    reason: expect.stringContaining("http_error"),
    options: { agent: "sisyphus-junior", model: "fixture/category#medium" },
  })
  expect(router).toHaveBeenCalledTimes(1)
  expect(host.sessionCalls).toEqual([])
})

test("opt-out keeps effort-only auto routing separate from an explicit general agent", async () => {
  const { resolve } = await fixture()
  expect(await resolve({ model_routing: false, effort: "low" })).toMatchObject({
    status: "resolved",
    options: { agent: "sisyphus-junior", model: "fixture/category#low" },
  })
  expect(await resolve({ agent: "general", model_routing: false })).toEqual({
    status: "resolved",
    options: { agent: "general", model: "fixture/named#low" },
  })
})

test("returns literal explicit model, agent and effort without consulting the router", async () => {
  using router = spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 503 }))
  const { resolve } = await fixture()
  const pins = { agent: "general", model: "fixture/pinned#high", effort: "high" }
  expect(await resolve(pins)).toEqual({ status: "resolved", options: { agent: "general", model: "fixture/pinned#high" } })
  expect(router).not.toHaveBeenCalled()
})

test("encodes an effort pin in the model option without a separate host effort", async () => {
  const { resolve } = await fixture()
  expect(await resolve({ model: "fixture/pinned", effort: "low" })).toEqual({
    status: "resolved",
    options: { agent: "general", model: "fixture/pinned#low" },
  })
})

test("preserves a model-only pin without inventing a variant", async () => {
  const { resolve } = await fixture()
  expect(await resolve({ model: "fixture/pinned" })).toEqual({
    status: "resolved",
    options: { agent: "general", model: "fixture/pinned" },
  })
})

test.each([
  [{ model: "fixture/pinned#high", effort: "low" }, /conflict/],
  [{ model: "fixture/pinned", effort: "medium" }, /does not support/],
  [{ model: "fixture/missing" }, /not available/],
  [{ agent: "missing", model: "fixture/pinned" }, /not an enabled native/],
])("refuses conflicting or unavailable pins without session writes: %o", async (pins, reason) => {
  const { host, resolve } = await fixture()
  expect(await resolve(pins)).toEqual({ status: "error", reason: expect.stringMatching(reason) })
  expect(host.sessionCalls).toEqual([])
})

test("refuses an unavailable default or worker instead of substituting the parent model or General", async () => {
  const missingModel = await fixture({ categories: { "summary-fixture": { model: "fixture/missing" } } })
  expect(await missingModel.resolve({ model_routing: false })).toMatchObject({
    status: "error",
    reason: expect.stringContaining("No configured worker model"),
  })
  const missingWorker = await fixture({}, [general])
  expect(await missingWorker.resolve({ model_routing: false })).toMatchObject({
    status: "error",
    reason: expect.stringContaining("not an enabled native"),
  })
})

test("refuses to drop task-only tool restrictions or consume round-robin slots", async () => {
  const tools = await fixture({
    categories: { "summary-fixture": { model: "fixture/category", tools: { edit: false } } },
  })
  expect(await tools.resolve({ model_routing: false })).toMatchObject({
    status: "error",
    reason: expect.stringContaining("task-only"),
  })
  const rotation = await fixture({
    categories: {
      "summary-fixture": { models: ["fixture/category", "fixture/named"], models_distribution: "round_robin" },
    },
  })
  expect(await rotation.resolve({ model_routing: false })).toMatchObject({
    status: "error",
    reason: expect.stringContaining("round-robin"),
  })
})

import type { OhMyOpenCodeConfig } from "../config"
import { parseFrontmatter } from "../shared/frontmatter"
import {
  CodeModeWorkerInput,
  CodeModeWorkerOutput,
  resolveCodeModeWorker,
} from "../tools/delegate-task/codemode-worker-resolver"
import type { OpencodeClient } from "../tools/delegate-task/types"
import type { V2PluginContext, V2Registration, V2ToolInfo } from "./context-types"
import { toPlainJsonSchema } from "./tool-bridge"
import { z } from "zod"
import guidance from "../../../../.agents/skills/omo-codemode-worker-routing/SKILL.md" with { type: "text" }

const name = "resolve_worker"
const skillID = "omo-codemode-worker-routing"
const description =
  "Resolve a worker for an OpenCode Code Mode brief with OMO routing. Returns agent() options; does not launch a child. Read the omo-codemode-worker-routing skill for batch and error handling."
type Binding = { readonly config: OhMyOpenCodeConfig; readonly client: OpencodeClient }
const bindings = new WeakMap<object, Binding>()

export function bindCodeModeWorkerRouting(hooks: object, binding: Binding): void {
  bindings.set(hooks, binding)
}

export async function registerCodeModeWorkerRouting(
  context: V2PluginContext,
  hooks: object,
): Promise<V2Registration | undefined> {
  const binding = bindings.get(hooks)
  if (!binding || binding.config.disabled_tools?.some((id) => id === name || id === "omo_resolve_worker")) return
  const { config, client } = binding
  const tool: V2ToolInfo = {
    name,
    options: { namespace: "omo", codemode: true },
    description,
    input: toPlainJsonSchema(z.toJSONSchema(CodeModeWorkerInput)),
    output: toPlainJsonSchema(z.toJSONSchema(CodeModeWorkerOutput)),
    execute: async (raw: unknown, invocation) => {
      const input = CodeModeWorkerInput.parse(raw)
      invocation.signal.throwIfAborted()
      const [agents, models] = await Promise.all([context.agent.list(), context.model.list()])
      invocation.signal.throwIfAborted()
      const output = await resolveCodeModeWorker(
        input,
        {
          client,
          directory: context.location.directory,
          userCategories: config.categories,
          agentOverrides: config.agents,
          disabledAgents: config.disabled_agents,
          sisyphusJuniorModel: config.agents?.["sisyphus-junior"]?.model,
          jevRouting: config.jev_routing,
          abortSignal: invocation.signal,
          jevParentSessionID: invocation.sessionID,
          jevOrchestratorCategory: "omitted",
          jevSurface: "codemode",
          parentAgent: invocation.agent,
        },
        { agents: agents.data, models: models.data },
      )
      invocation.signal.throwIfAborted()
      return { output }
    },
  }
  const registration = await context.tool.transform((editor) => editor.add(tool))
  if (config.disabled_skills?.includes(skillID)) return registration
  try {
    const skill = await context.skill.transform((editor) =>
      editor.add({
        id: skillID,
        name: skillID,
        description: "Use OMO worker routing in Code Mode before agent() calls or a homogeneous batch.",
        path: "skill://omo-codemode-worker-routing/SKILL.md",
        content: parseFrontmatter(guidance).body,
      }),
    )
    return {
      dispose: async () => {
        await skill.dispose()
        await registration.dispose()
      },
    }
  } catch (error) {
    await registration.dispose()
    throw error
  }
}

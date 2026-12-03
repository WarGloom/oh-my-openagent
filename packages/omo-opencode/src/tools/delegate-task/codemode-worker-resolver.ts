import { z } from "zod"
import type { V2AgentInfo, V2ModelInfo } from "../../v2/context-types"
import { getAgentConfigKey } from "../../shared/agent-display-names"
import { lowerReasoningForModel } from "../../shared/agent-variant"
import { transformModelForProvider } from "../../shared/provider-model-id-transform"
import { resolveCategoryExecution } from "./category-resolver"
import type { ModelRoutingContext } from "./executor-types"
import { JevIncompleteInputError } from "./jev-category-routing"
import { JevVisualDomainError } from "./jev-router-artifacts"
import { recordJevRouting } from "./jev-routing-ledger"
import { resolveSubagentModel } from "./subagent-model-resolution"
import { validateSubagentRequest } from "./subagent-request-preflight"
import type { DelegateTaskArgs, DelegatedModelConfig } from "./types"

const Effort = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
const Model = z
  .string()
  .max(256)
  .regex(/^[^\s/#]+\/[^\s#]+(?:#[^\s#]+)?$/)
export const CodeModeWorkerInput = z.strictObject({
  brief: z.string().min(1).max(32_768),
  agent: z.string().min(1).max(256).optional(),
  model: Model.optional(),
  effort: Effort.optional(),
  model_routing: z.boolean().optional(),
})
export const CodeModeWorkerOutput = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("resolved"),
    options: z.strictObject({ agent: z.string(), model: Model, effort: Effort.optional() }),
    category: z.string().optional(),
    prompt_append: z.string().optional(),
    reason: z.string().optional(),
  }),
  z.strictObject({ status: z.literal("error"), reason: z.string() }),
])
type Input = z.infer<typeof CodeModeWorkerInput>
type Output = z.infer<typeof CodeModeWorkerOutput>
type Catalog = { readonly agents: readonly V2AgentInfo[]; readonly models: readonly V2ModelInfo[] }

const refusal = (reason: string): Output => ({ status: "error", reason })

/** Resolve against the same OMO Location as task, without a parent/system model or a dispatch capability. */
export async function resolveCodeModeWorker(
  input: Input,
  context: ModelRoutingContext & { readonly parentAgent: string },
  catalog: Catalog,
): Promise<Output> {
  if (!input.brief.trim()) return refusal("Provide a non-empty worker brief.")
  const [pinnedModel, pinnedVariant] = input.model?.split("#") ?? []
  if (pinnedVariant !== undefined && input.effort !== undefined && pinnedVariant !== input.effort)
    return refusal("The explicit model variant and effort conflict.")

  const available = new Map(
    catalog.models.filter((model) => model.enabled).map((model) => [`${model.providerID}/${model.modelID}`, model]),
  )
  const supports = (model: V2ModelInfo, variant: string) => model.variants.some((item) => item.id === variant)
  if (pinnedModel !== undefined) {
    const model = available.get(pinnedModel)
    if (!model) return refusal(`Model ${pinnedModel} is not available in this Location.`)
    const variant = pinnedVariant ?? input.effort
    if (variant !== undefined && !supports(model, variant))
      return refusal(`Model ${pinnedModel} does not support variant ${variant}.`)
  }
  const routingAvailableModels = new Set(
    [...available].flatMap(([id, model]) => (input.effort === undefined || supports(model, input.effort) ? [id] : [])),
  )
  if (routingAvailableModels.size === 0)
    return refusal(
      input.effort === undefined
        ? "No chat models are available in this Location."
        : "No available chat model satisfies the requested effort.",
    )
  const routing: ModelRoutingContext = { ...context, routingAvailableModels }

  const args: DelegateTaskArgs = {
    prompt: input.brief,
    description: "Resolve Code Mode worker",
    load_skills: [],
    run_in_background: false,
    ...(input.model_routing === false ? { model_routing: false } : {}),
  }
  let requestedAgent = input.agent ?? "general"
  let category: string | undefined
  let promptAppend: string | undefined
  let reason: string | undefined
  let selected: DelegatedModelConfig | undefined
  if (input.agent === undefined && pinnedModel === undefined) {
    if (!routing.jevRouting?.default) return refusal("No default worker category is configured in jev_routing.default.")
    args.category = "auto"
    try {
      const plan = await resolveCategoryExecution(args, routing, undefined, undefined)
      if (plan.error !== undefined) return refusal(plan.error)
      requestedAgent = plan.agentToUse
      category = args.category
      selected = plan.categoryModel
      promptAppend = plan.categoryPromptAppend
      reason =
        plan.routingNotice ??
        (input.model_routing === false
          ? "Routing opted out; used the configured default."
          : routing.jevRouting.mode !== "active"
            ? "Routing is not active; used the configured default."
            : undefined)
    } catch (error) {
      if (error instanceof JevIncompleteInputError || error instanceof JevVisualDomainError)
        return refusal(error.message)
      throw error
    }
  } else {
    args.subagent_type = requestedAgent
    const preflight = validateSubagentRequest(args, context.parentAgent, "", {})
    if (preflight.kind === "invalid") return refusal(preflight.result.error ?? "Invalid worker agent.")
  }

  const agentKey = getAgentConfigKey(requestedAgent)
  const registered =
    catalog.agents.find((agent) => agent.id === requestedAgent) ??
    (category === undefined ? undefined : catalog.agents.find((agent) => getAgentConfigKey(agent.id) === agentKey))
  if (
    !registered ||
    registered.mode === "primary" ||
    routing.disabledAgents?.some((id) => getAgentConfigKey(id) === agentKey)
  )
    return refusal(`Agent ${requestedAgent} is not an enabled native Code Mode worker.`)

  const override = Object.hasOwn(routing.agentOverrides ?? {}, agentKey)
    ? routing.agentOverrides?.[agentKey]
    : undefined
  const agentCategory = override?.category
  const configuredCategory = routing.userCategories?.[category ?? agentCategory ?? ""]
  if (
    configuredCategory?.prompt_append?.trim() ||
    (configuredCategory?.tools && Object.keys(configuredCategory.tools).length)
  )
    return refusal("The configured category needs task-only prompt or tool policy. Use OMO task for this brief.")

  if (pinnedModel === undefined && category === undefined) {
    if (override?.models_distribution === "round_robin" || configuredCategory?.models_distribution === "round_robin")
      return refusal("This agent requires task round-robin dispatch. Use OMO task for this brief.")
    const native = registered.model
    const plan = await resolveSubagentModel(
      registered.id,
      {
        name: registered.id,
        mode: registered.mode,
        ...(native && { model: { providerID: native.providerID, modelID: native.id }, variant: native.variant }),
      },
      routing,
      input.model_routing === false || !Object.hasOwn(routing.jevRouting?.named_agent_tiers ?? {}, agentKey)
        ? undefined
        : {
            brief: input.brief,
            parentSessionID: routing.jevParentSessionID,
            signal: routing.abortSignal,
            surface: "codemode",
          },
    )
    routing.abortSignal?.throwIfAborted()
    if (plan.namedModelDecision) {
      await recordJevRouting(plan.namedModelDecision)
      if (plan.namedModelDecision.named_model?.action === "default")
        reason = `Named model routing used the configured default (${plan.namedModelDecision.named_model.skip_reason ?? "observe"}).`
    }
    selected = plan.categoryModel
  }

  if (selected?.tools && Object.keys(selected.tools).length)
    return refusal("This route needs task-only tool policy. Use OMO task for this brief.")
  const modelID =
    pinnedModel ??
    (selected && `${selected.providerID}/${transformModelForProvider(selected.providerID, selected.modelID)}`)
  const model = modelID === undefined ? undefined : available.get(modelID)
  if (!model || modelID === undefined)
    return refusal("No configured worker model is available for this route. The parent model is not inherited.")
  const lowered = selected?.reasoning === undefined ? undefined : lowerReasoningForModel(selected.reasoning, selected)
  const variant =
    pinnedVariant ??
    input.effort ??
    (lowered ? (lowered.variant ?? lowered.reasoningEffort) : (selected?.variant ?? selected?.reasoningEffort))
  if (variant !== undefined && !supports(model, variant))
    return refusal(`Model ${modelID} does not support variant ${variant}.`)
  return {
    status: "resolved",
    options: {
      agent: registered.id,
      model: input.model ?? (variant === undefined || input.effort !== undefined ? modelID : `${modelID}#${variant}`),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
    },
    ...(category === undefined ? {} : { category }),
    ...(promptAppend ? { prompt_append: promptAppend } : {}),
    ...(reason === undefined ? {} : { reason }),
  }
}

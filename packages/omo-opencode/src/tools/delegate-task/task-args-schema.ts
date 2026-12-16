import { tool } from "@opencode-ai/plugin"
import { BUILTIN_SUBAGENT_TYPES, isDirectSubagentTypeDisabled } from "./builtin-subagent-types"
import { isPlanAgent } from "./constants"

type StringSchema = InstanceType<typeof tool.schema.ZodString>
type OptionalStringSchema = ReturnType<StringSchema["optional"]>
type OptionalBooleanSchema = ReturnType<ReturnType<typeof tool.schema.boolean>["optional"]>
type OptionalStringArraySchema = ReturnType<ReturnType<typeof tool.schema.array<StringSchema>>["optional"]>
type EnumSchema = typeof tool.schema.enum extends { (values: string[]): infer T; (entries: never): unknown } ? T : never
type OptionalEnumSchema = EnumSchema extends { optional(): infer T } ? T : never

function buildSubagentTypeSchema(availableSubagentNames?: readonly string[], aliases: readonly string[] = []) {
  const describe =
    "Optional direct agent selection instead of a category. Omit both to use category auto when Jev routing is enabled. Do NOT provide both category and subagent_type."
  if (!availableSubagentNames?.length) return tool.schema.string().optional().describe(describe)
  const subagentNames = [...new Set([...availableSubagentNames, ...aliases])].filter(
    (name) => !isPlanAgent(name) && !isDirectSubagentTypeDisabled(name),
  )
  const schemaSubagentNames =
    subagentNames.length > 0
      ? subagentNames
      : BUILTIN_SUBAGENT_TYPES.map((subagent) => subagent.name).filter(
          (name) => !isPlanAgent(name) && !isDirectSubagentTypeDisabled(name),
        )
  return tool.schema.enum(schemaSubagentNames).optional().describe(describe)
}

export function buildDelegateTaskArgsSchema(
  availableSubagentNames?: readonly string[],
  aliases: readonly string[] = [],
): {
  load_skills: OptionalStringArraySchema
  description: OptionalStringSchema
  prompt: StringSchema
  run_in_background: OptionalBooleanSchema
  completion_group: OptionalStringSchema
  replaces_session_id: OptionalStringSchema
  category: OptionalStringSchema
  model_routing: OptionalBooleanSchema
  subagent_type: OptionalStringSchema | OptionalEnumSchema
  required_model: OptionalStringSchema
  reasoning: OptionalStringSchema
  task_id: OptionalStringSchema
  command: OptionalStringSchema
} {
  return {
    load_skills: tool.schema
      .array(tool.schema.string())
      .optional()
      .describe(
        "Optional skill names. Omit for best-effort suggestions when Jev routing is active. Pass [] for none, or explicit names (for example, [\"git\"]) to use those names unchanged. Mandatory skill workflows still apply.",
      ),
    description: tool.schema
      .string()
      .optional()
      .describe("Short task description (3-5 words). Auto-generated from prompt if omitted."),
    prompt: tool.schema
      .string()
      .describe(
        "Concrete goal, acceptance criteria, allowed scope, sourced hard limits, and relevant context labeled verified, assumed, or unknown. Capable workers own the method; add steps only when required by the contract or a mechanical/limited-worker assignment. Use normal prose and spaces; preserve exact identifiers.",
      ),
    run_in_background: tool.schema
      .boolean()
      .optional()
      .describe(
        "true is the standard spawn: returns a background task ID `bg_...` at once; inspect the result/error delivered in the native completion notification. background_output is optional for missing/truncated output or transcript/diagnostic detail. false blocks this response until the child finishes; use it only for a short child whose result gates your very next call. Omitted counts as false.",
      ),
    replaces_session_id: tool.schema
      .string()
      .regex(/^ses_[a-zA-Z0-9_-]+$/)
      .optional()
      .describe("Use for a new V2 child that replaces an earlier child of this session. This is not a continuation and does not stop the earlier child."),
    completion_group: tool.schema
      .string()
      .min(1)
      .max(128)
      .regex(/^[\p{L}\p{N}_.:-]+$/u)
      .optional()
      .describe(
        "Requires OpenCode V2 and run_in_background=true. Use the same name for results judged together. Ready reports arrive in dispatch order within one delivery; a failure wakes the parent immediately.",
      ),
    category: tool.schema
      .string()
      .optional()
      .describe(
        "Default: auto when Jev routing is enabled; omission selects auto unless subagent_type or task_id is supplied. Explicit categories dispatch without category classification. With routing off, a new task requires category or subagent_type. A continuation needs task_id and prompt, not a new selector.",
      ),
    model_routing: tool.schema
      .boolean()
      .optional()
      .describe(
        "Set false to bypass optional selection for auto or an agent ladder, optional model selection for an eligible named agent, and automatic skill suggestions. Omit to use configured routing. Naming an agent selects the role, not an exact model. This flag does not change explicit category selection or team member routing.",
      ),
    subagent_type: buildSubagentTypeSchema(availableSubagentNames, aliases),
    required_model: tool.schema
      .string()
      .optional()
      .describe(
        "Exact provider/model requirement for V2 native delegation, without a variant. Setting it disables fallback to other models. Set it only when the user names an exact model. Category auto considers only matching configured executors. No match rejects before launch. Existing task metadata constrains bypass, observation, fallback and retained continuation; a mismatch or unavailable trusted records refuse continuation. Do not infer requirements from prompt prose.",
      ),
    reasoning: tool.schema
      .string()
      .optional()
      .describe(
        "Optional reasoning override only with subagent_type (including a Jev alias). Canonical levels: off, auto, minimal, low, medium, high, xhigh, max. Unknown names pass through as provider variants, matching permissive agent config. Overrides agent configuration; category delegation ignores this argument.",
      ),
    task_id: tool.schema
      .string()
      .optional()
      .describe("Continuation session id (`ses_...`) from task metadata; not a background task id (`bg_...`)."),
    command: tool.schema.string().optional().describe("The command that triggered this task"),
  }
}

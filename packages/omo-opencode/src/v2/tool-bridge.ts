import { tool, type ToolContext, type ToolDefinition, type ToolResult } from "@opencode-ai/plugin/tool"
import type { V2PermissionDomain, V2ToolContent, V2ToolExecuteContext, V2ToolInfo, V2ToolResult } from "./context-types"
import { normalizeAction } from "./config-bridge/migrate-agent"
import { isHostDeclinedError, StepEndingPermissionError } from "../shared/step-ending-permission-error"
import { toJsonRecord } from "./json-record"
import { originalToolArgSchema } from "../plugin/normalize-tool-arg-schemas"

export type ToolBridgeDeps = {
  readonly directory: string
  readonly worktree: string
  readonly warn: (message: string) => void
  readonly permission?: V2PermissionDomain
}

function toV2Result(result: ToolResult, warn: (message: string) => void): V2ToolResult {
  if (typeof result === "string") return { content: result }
  const merged =
    result.title === undefined && result.metadata === undefined
      ? undefined
      : { ...(result.title === undefined ? {} : { title: result.title }), ...result.metadata }
  const metadata = merged === undefined ? undefined : toJsonRecord(merged)
  if (merged !== undefined && metadata === undefined)
    warn("a tool returned result metadata that cannot be serialised; it was dropped")
  const files: V2ToolContent[] = (result.attachments ?? []).map((attachment) => ({
    type: "file",
    uri: attachment.url,
    mime: attachment.mime,
    ...(attachment.filename === undefined ? {} : { name: attachment.filename }),
  }))
  const content = files.length === 0 ? result.output : [{ type: "text" as const, text: result.output }, ...files]
  return { content, ...(metadata === undefined ? {} : { metadata }) }
}

const v2ToolExecuteContexts = new WeakMap<object, V2ToolExecuteContext>()

export function getV2ToolExecuteContext(toolContext: unknown): V2ToolExecuteContext | undefined {
  return typeof toolContext === "object" && toolContext !== null ? v2ToolExecuteContexts.get(toolContext) : undefined
}

function toV1Context(
  name: string,
  context: V2ToolExecuteContext,
  deps: ToolBridgeDeps,
): ToolContext & { readonly callID: string } {
  const v1Context: ToolContext & { readonly callID: string } = {
    sessionID: context.sessionID,
    messageID: context.messageID,
    callID: context.id,
    agent: context.agent,
    directory: deps.directory,
    worktree: deps.worktree,
    abort: context.signal,
    metadata: (input) => {
      const update = toJsonRecord({ ...(input.title === undefined ? {} : { title: input.title }), ...input.metadata })
      if (update === undefined) {
        deps.warn(`tool "${name}" reported metadata that cannot be serialised; the progress update was skipped`)
        return
      }
      void (async () => context.progress(update))().catch((error: unknown) => {
        deps.warn(
          `tool "${name}" progress update was rejected: ${error instanceof Error ? error.message : String(error)}`,
        )
      })
    },
    ask: async (input) => {
      if (deps.permission === undefined) {
        // The 2.x host always provides a permission domain; a missing one must fail closed, not pass.
        throw new Error(`tool "${name}": ToolContext.ask has no host permission domain; refusing to proceed`)
      }
      // Host `assert` prompts and rejects on denial. A plain reject (Permission.DeclinedError) ends the
      // step, so rewrap it and let callers that turn denials into output rethrow it; a reject with
      // feedback (Permission.CorrectedError) stays an ordinary rejection.
      try {
        await deps.permission.assert({
          sessionID: context.sessionID,
          agent: context.agent,
          action: normalizeAction(input.permission),
          resources: input.patterns,
          save: input.always,
          metadata: input.metadata,
        })
      } catch (error) {
        if (isHostDeclinedError(error)) throw new StepEndingPermissionError(error)
        throw error
      }
    },
  }
  v2ToolExecuteContexts.set(v1Context, context)
  return v1Context
}

type FieldSchema = ToolDefinition["args"][string]

/**
 * Lift any remaining custom field overrides during whole-object conversion. Per-field conversion
 * can re-enter `toJSONSchema` and break reference resolution ("seen.ref").
 */
function withoutFieldOverrides<T>(fields: ReadonlyArray<FieldSchema>, run: () => T): T {
  const lifted: Array<readonly [FieldSchema, () => unknown]> = []
  for (const field of fields) {
    const override = (field._zod as { toJSONSchema?: () => unknown }).toJSONSchema
    if (override === undefined) continue
    lifted.push([field, override])
    delete (field._zod as { toJSONSchema?: () => unknown }).toJSONSchema
  }
  try {
    return run()
  } finally {
    for (const [field, override] of lifted) (field._zod as { toJSONSchema?: () => unknown }).toJSONSchema = override
  }
}

/**
 * zod 4.2 and later return generated JSON Schema with a hidden, non-enumerable `~standard` member.
 * OpenCode 2.x tests `"~standard" in input`, takes the object for a Standard Schema and converts it
 * again with its own bundled zod, which throws. A JSON round trip leaves plain data only.
 */
export function toPlainJsonSchema(schema: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(schema)) as Record<string, unknown>
}

function describeIssues(error: {
  readonly issues: ReadonlyArray<{ readonly path: ReadonlyArray<PropertyKey>; readonly message: string }>
}): string {
  return error.issues.map((issue) => `${issue.path.map(String).join(".") || "root"}: ${issue.message}`).join("; ")
}

// Only OMO's `task` tool takes the host `subagent` permission action, so an agent rule migrated from
// `task` to `subagent` governs OMO `task` and the host subagent tool alike (the host matches
// `tool.options.permission ?? name`, core/tool.ts:257). `call_omo_agent` keeps its own action name:
// OMO's per-prompt deny map `{ task: false, call_omo_agent: true }` becomes separate session rules,
// and merging both onto `subagent` would collapse that recursion-protection split (and V1 never let
// an agent `task: deny` block call_omo_agent).
const SUBAGENT_PERMISSION_TOOL = "task"

/**
 * Converts one V1 tool into a 2.x tool.
 *
 * The input is plain JSON Schema generated here, not the zod object itself. OpenCode 2.0.28 converts
 * a zod input with its own bundled zod 4.1.8, and that conversion throws on schemas built by this
 * package's newer zod ("undefined is not an object (evaluating 'seen.ref')"), which makes the host
 * drop the tool. The original zod schema still parses the arguments before `execute`, so defaults
 * and transforms behave as they did on 1.x.
 *
 * `codemode: false` keeps the tool directly callable by name, as on 1.x, instead of folding it
 * behind 2.x's CodeMode `execute` tool.
 */
export function toV2Tool(name: string, definition: ToolDefinition, deps: ToolBridgeDeps): V2ToolInfo {
  const schema = tool.schema.object(definition.args)
  // The V1 wrappers detach from their parents. Use the originals to serialize registry metadata.
  const inputFields = Object.fromEntries(
    Object.entries(definition.args).map(([name, field]) => [name, originalToolArgSchema(field)]),
  )
  return {
    name,
    description: definition.description,
    input: toPlainJsonSchema(
      withoutFieldOverrides(Object.values(inputFields), () =>
        tool.schema.toJSONSchema(tool.schema.object(inputFields), { io: "input", unrepresentable: "any" }),
      ),
    ),
    options: { codemode: false, ...(name === SUBAGENT_PERMISSION_TOOL ? { permission: "subagent" } : {}) },
    execute: async (rawInput, context) => {
      const parsed = schema.safeParse(rawInput)
      if (!parsed.success) throw new Error(`Invalid arguments for tool "${name}": ${describeIssues(parsed.error)}`)
      try {
        return toV2Result(await definition.execute(parsed.data, toV1Context(name, context, deps)), (message) =>
          deps.warn(`tool "${name}": ${message}`),
        )
      } catch (error) {
        // A plain host permission decline must reach the host as its original Permission.DeclinedError:
        // the host recovers it by `instanceof` on the Cause reasons and never reads Error.cause, so the
        // marker that survived a tool catch is unwrapped back to that original error here.
        if (error instanceof StepEndingPermissionError) throw error.cause
        throw error
      }
    },
  }
}

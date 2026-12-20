import type { V2ModelRef, V2PluginContext } from "../context-types"
import { settle } from "./v1-result"
import { setSessionSystem } from "../session-system"
import { normalizeAction } from "../config-bridge"
import {
  hasInternalInitiatorMarker,
  hasInternalNoReplyMarker,
  isSyntheticOrInternalOnlyTextParts,
  isTextPartLike,
  stripInternalInitiatorMarkers,
} from "@oh-my-opencode/utils/internal-initiator-marker"
import { AGENT_RECOVERY_PROMPT } from "../../hooks/compaction-context-injector/constants"

type PromptPart = {
  readonly type: string
  readonly text?: string
  readonly synthetic?: boolean
  readonly [key: string]: unknown
}

export type PromptAsyncArgs = {
  readonly path: { readonly id: string }
  readonly body?: {
    readonly agent?: string
    readonly model?: { readonly providerID: string; readonly modelID: string; readonly variant?: string }
    readonly variant?: string
    readonly noReply?: boolean
    readonly tools?: Readonly<Record<string, boolean>>
    readonly system?: string
    readonly parts?: ReadonlyArray<PromptPart>
  }
  readonly query?: unknown
}

type PromptBody = NonNullable<PromptAsyncArgs["body"]>
export type Report = (key: string, message: string) => void

function sameModel(left: V2ModelRef, right: V2ModelRef | undefined): boolean {
  return (
    right !== undefined &&
    left.providerID === right.providerID &&
    left.id === right.id &&
    (left.variant ?? "default") === (right.variant ?? "default")
  )
}

async function targetModel(
  context: V2PluginContext,
  body: PromptBody,
  current: V2ModelRef | undefined,
  agent: string | undefined,
): Promise<V2ModelRef | undefined> {
  if (body.model !== undefined) {
    let variant = body.variant
    if (variant === undefined && agent !== undefined) {
      const configured = (await context.agent.list()).data.find((entry) => entry.id === agent)?.model
      if (
        configured?.providerID === body.model.providerID &&
        configured.id === body.model.modelID &&
        configured.variant !== undefined
      ) {
        const models = (await context.model.list()).data
        if (
          models.some(
            (model) =>
              model.providerID === configured.providerID &&
              model.modelID === configured.id &&
              model.variants.some((entry) => entry.id === configured.variant),
          )
        )
          variant = configured.variant
      }
    }
    return { providerID: body.model.providerID, id: body.model.modelID, ...(variant === undefined ? {} : { variant }) }
  }
  if (body.variant !== undefined && current !== undefined) return { ...current, variant: body.variant }
  return undefined
}

/** The session's agent and model are switched beforehand when they differ. */
async function switchIfNeeded(
  context: V2PluginContext,
  sessionID: string,
  { body, checkpointRecovery }: { readonly body: PromptBody; readonly checkpointRecovery: boolean },
): Promise<void> {
  if (body.agent === undefined && body.model === undefined && body.variant === undefined) return
  const current = await context.session.get({ sessionID })
  const agent = body.agent ?? current.agent
  const sameModelID =
    body.model &&
    current.model?.providerID === body.model.providerID &&
    current.model.id === body.model.modelID
  const recoveryVariant = checkpointRecovery ? body.model?.variant : undefined
  const keepCurrentModel =
    sameModelID &&
    body.variant === undefined &&
    (recoveryVariant === undefined || (current.model?.variant ?? "default") !== "default")
  if (keepCurrentModel && agent === current.agent) return
  if (agent !== undefined && agent !== current.agent) await context.session.switchAgent({ sessionID, agent })
  // A restored agent's model default must not replace the child's current effort.
  if (checkpointRecovery && keepCurrentModel) return
  const config = recoveryVariant === undefined ? body : { ...body, variant: body.variant ?? recoveryVariant }
  const target = await targetModel(context, config, current.model, agent)
  if (target !== undefined && !sameModel(target, current.model))
    await context.session.switchModel({ sessionID, model: target })
}

/**
 * The 1.x `session.promptAsync`: queues the text on the session and starts a turn unless `noReply`.
 * A prompt whose text parts are all synthetic is sent as a synthetic message so it stays out of the
 * user's turn history, matching how 1.x flagged injected context.
 */
export function createPromptAsync(context: V2PluginContext, report: Report) {
  return (args: PromptAsyncArgs) =>
    settle(async () => {
      const sessionID = args.path.id
      const body = args.body ?? {}
      const parts = body.parts ?? []
      const files = parts.flatMap((part) => {
        if (part.type !== "file") return []
        if (typeof part.url !== "string") throw new Error("A file prompt part needs a URL")
        return [{ uri: part.url, ...(typeof part.filename === "string" ? { name: part.filename } : {}) }]
      })
      for (const part of parts)
        if (part.type !== "text" && part.type !== "file") {
          report(
            `prompt.part.${part.type}`,
            `promptAsync: "${part.type}" parts are not supported on OpenCode 2.x and were dropped`,
          )
        }
      const textParts = parts.filter((part) => part.type === "text" && typeof part.text === "string")
      if (textParts.length === 0 && files.length === 0)
        throw new Error("promptAsync needs at least one text or file part on OpenCode 2.x")

      const [part] = parts
      const checkpointRecovery =
        body.noReply === true &&
        parts.length === 1 &&
        part?.synthetic === true &&
        isTextPartLike(part) &&
        hasInternalInitiatorMarker(part.text) &&
        hasInternalNoReplyMarker(part.text) &&
        stripInternalInitiatorMarkers(part.text) === AGENT_RECOVERY_PROMPT

      await switchIfNeeded(context, sessionID, { body, checkpointRecovery })
      if (body.tools !== undefined) {
        const current = await context.session.get({ sessionID })
        const denied = new Set(
          Object.entries(body.tools)
            .filter(([, enabled]) => !enabled)
            .map(([name]) => normalizeAction(name)),
        )
        if (denied.size > 0) {
          const permissions = current.permissions ?? []
          const additional = Array.from(denied).filter((action) => {
            const last = permissions.findLast((rule) => rule.action === action || /[*?\[]/.test(rule.action))
            return last?.action !== action || last.resource !== "*" || last.effect !== "deny"
          })
          await context.session.update({
            sessionID,
            permissions: [
              ...permissions,
              ...additional.map((action) => ({ action, resource: "*", effect: "deny" as const })),
            ],
          })
        }
      }
      if (body.system !== undefined) await setSessionSystem(context, sessionID, body.system)

      // Checkpoint recovery only restores configuration; a no-reply steer would leave it pending.
      if (checkpointRecovery) return

      // Plugin notices steer: queued rows promote one per turn and park behind user prompts.
      const internal = files.length === 0 && isSyntheticOrInternalOnlyTextParts(textParts)
      const input = {
        sessionID,
        text: textParts.map((part) => part.text).join("\n\n"),
        ...(files.length === 0 ? {} : { files }),
        delivery: internal ? ("steer" as const) : ("queue" as const),
        resume: body.noReply !== true,
      }
      if (files.length === 0 && textParts.every((part) => part.synthetic === true))
        await context.session.synthetic(input)
      else await context.session.prompt(input)
    })
}

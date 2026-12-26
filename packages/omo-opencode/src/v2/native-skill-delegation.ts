import type { PluginInput } from "@opencode-ai/plugin"
import type { V2SessionDomain, V2SessionMessage } from "./context-types"
import { NativeSkillError } from "./native-skill-expansion"
import { getNativeSkillState } from "./native-skill-state"
import { resolveNativeSkill } from "./native-skill-tool"

export type NativeDelegatedSkillSelection = {
  readonly id: string
  readonly arguments?: string
  readonly mention?: { readonly start: number; readonly end: number; readonly text: string }
}

async function retainedPromptSkills(
  session: V2SessionDomain,
  request: { readonly sessionID: string; readonly agent: string; readonly promptID: string },
): Promise<ReadonlyArray<Extract<V2SessionMessage, { type: "skill" }>>> {
  let context: ReadonlyArray<V2SessionMessage>
  try {
    context = await session.context({ sessionID: request.sessionID })
  } catch {
    return []
  }
  const prompts = new Map(context.filter((message) => message.type === "user").map((message) => [message.id, message]))
  return context.filter((message): message is Extract<V2SessionMessage, { type: "skill" }> => {
    if (message.type !== "skill" || message.agent !== request.agent || message.source?.kind !== "prompt") return false
    if (message.source.messageID === request.promptID) return false
    // The host writes activation rows before admitting a prompt. Only its retained text attachment proves delivery.
    const attachment = prompts.get(message.source.messageID)?.skills?.[message.source.selectionIndex]
    return (
      attachment !== undefined &&
      attachment.id === message.definition?.id &&
      attachment.arguments === message.arguments &&
      attachment.text === message.text
    )
  })
}

export async function activateNativeSubagentSkills(
  input: PluginInput,
  request: {
    readonly admissionID: string
    readonly promptID: string
    readonly names: ReadonlyArray<string>
    readonly sessionID: string
    readonly agent: string
    readonly arguments?: string
    readonly commandSkills?: ReadonlyArray<NativeDelegatedSkillSelection>
    readonly continuation?: boolean
  },
) {
  const state = getNativeSkillState(input)
  if (!state) throw new NativeSkillError("", "Native skill state is unavailable")
  const catalog = (await state.context.skill.list()).data
  const requested: NativeDelegatedSkillSelection[] = (request.commandSkills ?? []).map((selection) => {
    if (!catalog.some((skill) => skill.id === selection.id))
      throw new NativeSkillError(selection.id, "Command skill ID was not found")
    return { ...selection }
  })
  for (const name of request.names) {
    const skill = resolveNativeSkill(catalog, name)
    if (requested.some((selection) => selection.id === skill.id && selection.arguments === request.arguments)) continue
    requested.push({ id: skill.id, ...(request.arguments === undefined ? {} : { arguments: request.arguments }) })
  }
  const retained =
    request.continuation && requested.length ? await retainedPromptSkills(state.context.session, request) : []
  const selections =
    retained.length === 0
      ? requested
      : requested.filter((selection) => {
          const skill = catalog.find((entry) => entry.id === selection.id)
          if (!skill?.content) return true
          return !retained.some(
            ({ definition, arguments: previousArguments }) =>
              definition?.id === skill.id &&
              definition.name === skill.name &&
              definition.path === skill.path &&
              definition.content === skill.content &&
              previousArguments === selection.arguments,
          )
        })
  const snapshots = await state.context.experimental.subagent.acceptSkills({
    admissionID: request.admissionID,
    promptID: request.promptID,
    skills: selections.map((selection) => ({
      skill: selection.id,
      ...(selection.arguments === undefined ? {} : { arguments: selection.arguments }),
    })),
  })
  if (snapshots.length !== selections.length)
    throw new NativeSkillError("", "Native skill admission returned an incomplete receipt")
  const resolved = selections.map((selection, index) => {
    const snapshot = snapshots[index]
    if (
      !snapshot ||
      snapshot.skill.id !== selection.id ||
      snapshot.sessionID !== request.sessionID ||
      snapshot.agent !== request.agent ||
      snapshot.arguments !== selection.arguments ||
      snapshot.source.kind !== "prompt" ||
      snapshot.source.messageID !== request.promptID ||
      snapshot.source.selectionIndex !== index
    ) {
      throw new NativeSkillError(
        selection.id,
        "Native skill admission receipt does not match the prepared target and selection",
      )
    }
    return snapshot
  })
  return {
    text: resolved.map((snapshot) => snapshot.content).join("\n\n"),
    activationIDs: resolved.map((snapshot) => snapshot.activationID),
    selections,
    resolved,
  }
}

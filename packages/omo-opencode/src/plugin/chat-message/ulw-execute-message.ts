import type {
  ChatMessageHooks,
  ChatMessageInput,
  ChatMessageHandlerOutput,
  UlwExecuteHookOutput,
} from "./types"

function isUlwExecuteHookOutput(value: unknown): value is UlwExecuteHookOutput {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  const partsValue = record.parts
  if (!Array.isArray(partsValue)) return false
  return partsValue.every((part) => {
    if (typeof part !== "object" || part === null) return false
    const partRecord = part as Record<string, unknown>
    return typeof partRecord.type === "string"
  })
}

export async function runUlwExecuteHookIfApplicable(
  hooks: ChatMessageHooks,
  input: ChatMessageInput,
  output: ChatMessageHandlerOutput,
): Promise<void> {
  if (!hooks.ulwExecute || !isUlwExecuteHookOutput(output)) {
    return
  }

  await hooks.ulwExecute["chat.message"]?.(input, output)
}

import type { CreatedHooks } from "../create-hooks"
import { parseGoalCommand } from "../hooks/goal/command-arguments"
import { canDeliverContinuationResume, stopContinuation } from "./stop-continuation"
import type { PluginContext } from "./types"
import type { SkillMcpManager } from "../features/skill-mcp-manager"

type CommandExecuteBeforeInput = {
  command: string
  sessionID: string
  arguments: string
}

type CommandExecuteBeforeOutput = {
  parts: Array<{ type: string; text?: string; [key: string]: unknown }>
  message?: Record<string, unknown>
}

const NATIVE_GOAL_COMMAND_MARKER = "<omo-native-goal-command>"

export function markNativeGoalCommand(parts: CommandExecuteBeforeOutput["parts"]): void {
  parts.push({
    type: "text",
    text: NATIVE_GOAL_COMMAND_MARKER,
    synthetic: true,
  })
}

export function consumeNativeGoalCommandMarker(parts: CommandExecuteBeforeOutput["parts"]): boolean {
  const markerIndex = parts.findIndex(
    (part) => part.type === "text" && part.text === NATIVE_GOAL_COMMAND_MARKER && part["synthetic"] === true,
  )
  if (markerIndex === -1) {
    return false
  }
  parts.splice(markerIndex, 1)
  return true
}

function hasPartsOutput(value: unknown): value is CommandExecuteBeforeOutput {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  const parts = record["parts"]
  return Array.isArray(parts)
}

export function createCommandExecuteBeforeHandler(args: {
  directory: string
  hooks: CreatedHooks
  client?: PluginContext["client"]
  mcpManager?: SkillMcpManager
  notify?: (message: string) => void
}): (input: CommandExecuteBeforeInput, output: CommandExecuteBeforeOutput) => Promise<void> {
  const { directory, hooks } = args

  return async (input, output): Promise<void> => {
    if (input.command.toLowerCase() === "omo-mcp-env-grant") {
      const [id, ...names] = input.arguments.trim().split(/\s+/)
      if (!id || !args.mcpManager) throw new Error("Usage: /omo-mcp-env-grant <id> [NAME...]")
      const message = await args.mcpManager.grantEnvironment(id, names)
      output.parts.push({ type: "text", text: message, synthetic: true })
      args.notify?.(message)
      return
    }
    const normalizedCommand = input.command.toLowerCase()
    const sessionID = input.sessionID
    if (sessionID) {
      if (normalizedCommand === "stop-continuation") {
        stopContinuation({ directory, hooks, sessionID })
        output.parts.length = 0
        return
      }
      if (normalizedCommand === "resume-continuation") {
        const guard = hooks.stopContinuationGuard
        const wasStopped = guard?.isStopped(sessionID) === true
        if (wasStopped) guard?.clear(sessionID)
        const wasInterrupted = hooks.todoContinuationEnforcer?.resumeInterrupted(sessionID) === true
        const eligible = (wasStopped || wasInterrupted) && args.client && await canDeliverContinuationResume({
          client: args.client,
          directory,
          sessionID,
          hasActiveGoal: hooks.goal?.getGoal(sessionID)?.status === "active",
        })
        if (!eligible || guard?.isStopped(sessionID)) output.parts.length = 0
        return
      }
    }

    await hooks.autoSlashCommand?.["command.execute.before"]?.(input, output)

    if (hooks.goal && sessionID && normalizedCommand === "goal") {
      const parsed = parseGoalCommand(input.arguments)
      switch (parsed.kind) {
        case "setObjective":
          hooks.goal.setGoal(sessionID, parsed.objective)
          break
        case "setStatus":
          if (parsed.status === "paused") {
            hooks.goal.pauseGoal(sessionID)
          } else {
            hooks.goal.resumeGoal(sessionID)
          }
          break
        case "clear":
          hooks.goal.clearGoal(sessionID)
          break
        case "show":
          // No side effect.
          break
        default:
          break
      }
      markNativeGoalCommand(output.parts)
    }

    if (hooks.ulwExecute && normalizedCommand === "ulw-execute" && hasPartsOutput(output)) {
      await hooks.ulwExecute["command.execute.before"]?.(input, output)
      if (hooks.stopContinuationGuard?.isStopped(sessionID)) hooks.stopContinuationGuard.clear(sessionID)
      hooks.todoContinuationEnforcer?.resumeInterrupted(sessionID)
    }
  }
}

import { tool, type ToolDefinition } from "@opencode-ai/plugin/tool"
import type { MonitorManager, MonitorRecord, MonitorStatus } from "../../features/monitor"
import { formatTimeoutTermination, LOST_TERMINATION } from "../../features/monitor/envelope"

interface MonitorListArgs {
  include_exited?: boolean
}

interface MonitorToolContext {
  sessionID: string
}

interface MonitorListContext {
  sessionID: string
}

const hiddenStatuses = new Set<MonitorStatus>(["exited", "stopped", "failed"])

function formatStartedAt(startedAt: Date): string {
  return startedAt.toISOString()
}

function formatMonitor(record: MonitorRecord) {
  return {
    id: record.id,
    label: record.label,
    mode: record.mode,
    startedAt: formatStartedAt(record.startedAt),
    status: record.status,
    ...(record.exitCode !== undefined && { exitCode: record.exitCode }),
    ...(record.signal !== undefined && { signal: record.signal }),
    ...(record.terminationReason === "timeout" &&
      record.maxRuntimeMs !== undefined && {
        terminationReason: record.terminationReason,
        maxRuntimeMs: record.maxRuntimeMs,
        terminationMessage: formatTimeoutTermination(record.maxRuntimeMs),
      }),
    ...(record.terminationReason === "lost" && {
      terminationReason: record.terminationReason,
      terminationMessage: LOST_TERMINATION,
    }),
    counters: {
      matched: record.counters.matchedLines,
      unmatched: record.counters.unmatchedLines,
      droppedMatched: record.counters.droppedMatched,
      droppedUnmatched: record.counters.droppedUnmatched,
      bytesDropped: record.counters.bytesDropped,
      lastSequence: record.counters.lastSequence,
    },
  }
}

export function createMonitorList(manager: MonitorManager, ctx: MonitorListContext): ToolDefinition {
  return tool({
    description: `List monitors owned by the current session and monitors started by the current session's direct child sessions.

Returns id, label, mode, startedAt, status, exitCode and signal when available, timeout reason and limit when applicable, and counters. Raw commands are never included.`,
    args: {
      include_exited: tool.schema
        .boolean()
        .optional()
        .describe("Include exited, stopped, and failed monitors. Defaults to false."),
    },
    execute: async (args: MonitorListArgs, toolContext): Promise<string> => {
      const sessionID = ctx.sessionID || (toolContext as MonitorToolContext).sessionID
      const includeExited = args.include_exited ?? false
      await manager.whenLoaded?.()
      const records = manager.list(sessionID)
      const monitors = records
        .filter((record) => includeExited || !hiddenStatuses.has(record.status))
        .map(formatMonitor)

      return JSON.stringify({ monitors })
    },
  })
}

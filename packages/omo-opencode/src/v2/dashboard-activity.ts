import { readActiveLoop } from "../features/tui-sidebar/loop-reader"
import type { V2PluginContext, V2SessionInfo } from "./context-types"
import type { DashboardSnapshot } from "./dashboard-channel"

export async function projectDashboardActivity(
  context: V2PluginContext,
  session: V2SessionInfo,
  relatedSessionIDs: readonly string[],
): Promise<DashboardSnapshot["activity"]> {
  const ids = new Set(relatedSessionIDs.filter((id) => id !== session.id))
  const related = await Promise.all(
    [...ids].map(async (sessionID) => {
      try {
        return await context.session.get({ sessionID })
      } catch (error) {
        if (!(error instanceof Error)) throw error
        return undefined
      }
    }),
  )
  const sessions = [session, ...related.filter((info): info is V2SessionInfo => info !== undefined)]
  const loop = readActiveLoop(context.location.directory)
  return {
    agents: sessions
      .filter((info) => info.time.busy !== undefined && info.time.busy > (info.time.idle ?? 0))
      .map((info) => ({ name: info.agent?.toLowerCase() ?? info.id, status: "busy", sessionId: info.id })),
    loop: loop.kind === "live" ? { ...loop, activeGoal: null } : null,
  }
}

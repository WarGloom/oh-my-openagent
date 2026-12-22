import type { V2PluginContext } from "../context-types"

/**
 * The agent behind a session's newest work, read from the end of its log instead of the whole conversation.
 * A running tool call belongs to the newest assistant entry, even when the session already switched to another agent.
 * An entry that no assistant answered yet belongs to the session's current agent, when the host recorded one.
 */
export async function readSessionAgent(context: V2PluginContext, sessionID: string): Promise<string | undefined> {
  const { agent } = await context.session.get({ sessionID })
  if (!context.message) return agent
  let page = await context.message.list({ sessionID, order: "desc", limit: 1 })
  while (page.data.length) {
    for (const entry of page.data) {
      if (entry.type === "assistant") return entry.agent
      const unanswered = entry.type === "user" || entry.type === "synthetic" || entry.type === "skill"
      if (unanswered && agent) return agent
    }
    if (!page.cursor.next) break
    page = await context.message.list({ sessionID, limit: 1, cursor: page.cursor.next })
  }
  return agent
}

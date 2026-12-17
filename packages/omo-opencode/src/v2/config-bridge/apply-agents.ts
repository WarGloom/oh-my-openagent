import type { V2AgentEditor, V2PermissionRule } from "../context-types"
import { getAgentDisplayName } from "../../shared/agent-display-names"
import { isCoordinatorAgent, PLAN_FAMILY_NAMES } from "../../tools/delegate-task/constants"
import { intendedSkillPermissions } from "./agent-skill-defaults"
import type { DesiredConfig } from "./desired-config"

/**
 * A coordinator registered for subagent use (OMO keeps Prometheus primary unless the user opted in) is
 * reachable through host routes that skip OMO's plan-family preflight. Its own rules keep their order;
 * these denies come last, so V2's last-match evaluation cannot reopen a plan-family target.
 */
function planFamilyDenies(id: string, mode: string): V2PermissionRule[] {
  if (!isCoordinatorAgent(id) || mode === "primary") return []
  const targets = new Set(PLAN_FAMILY_NAMES.flatMap((name) => [name, getAgentDisplayName(name)]))
  return [...targets].map((resource) => ({ action: "subagent", resource, effect: "deny" }))
}

/**
 * Applies the desired agents inside a 2.x agent transform, in the order the host applies its own
 * config: OMO intentional skill defaults and global rules go onto every agent first, then each
 * agent's own fields and rules, so an explicit user deny (applied last) still wins.
 */
export function applyDesiredAgents(editor: V2AgentEditor, desired: DesiredConfig): void {
  const copyGlobals = () => desired.globalPermissions.map((rule) => ({ ...rule }))
  const copyDefaults = (id: string) => intendedSkillPermissions(id).map((rule) => ({ ...rule }))
  for (const current of editor.list()) {
    editor.update(current.id, (agent) => void agent.permissions.push(...copyDefaults(current.id), ...copyGlobals()))
  }
  for (const [id, patch] of desired.agents) {
    if (patch.remove) {
      editor.remove(id)
      continue
    }
    const exists = editor.get(id) !== undefined
    editor.update(id, (agent) => {
      if (!exists) agent.permissions.push(...copyDefaults(id), ...copyGlobals())
      if (patch.model !== undefined) agent.model = { ...patch.model }
      if (patch.system !== undefined) agent.system = patch.system
      if (patch.description !== undefined) agent.description = patch.description
      if (patch.mode !== undefined) agent.mode = patch.mode
      if (patch.hidden !== undefined) agent.hidden = patch.hidden
      if (patch.color !== undefined) agent.color = patch.color
      if (patch.steps !== undefined) agent.steps = patch.steps
      Object.assign(agent.request.body, patch.requestBody)
      agent.permissions.push(...patch.permissions.map((rule) => ({ ...rule })), ...planFamilyDenies(id, agent.mode))
    })
  }
  if (desired.defaultAgent !== undefined) editor.default(desired.defaultAgent)
}

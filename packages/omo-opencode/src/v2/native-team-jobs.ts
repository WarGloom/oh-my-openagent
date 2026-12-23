import type { V2MailboxAdmission } from "@oh-my-opencode/team-core/team-mailbox/v2-delivery"
import type { BackgroundManager } from "../features/background-agent/manager"
import { isRecord } from "../shared/record-type-guard"
import type { V2PluginContext } from "./context-types"
import { nativeSubagentAdmissionID } from "./native-subagent-jobs"
import type { NativeSubagentReceipt } from "./native-subagent-types"

const managers = new Map<string, { readonly context: V2PluginContext; readonly manager: BackgroundManager }>()

function locationKey(projectID: string, directory: string): string {
  return JSON.stringify([projectID, directory])
}

function mailboxStarted(receipt: NativeSubagentReceipt | undefined): boolean {
  return receipt?.status === "running" || receipt?.status === "completed"
}

function admissionBindingChanged(error: unknown): boolean {
  return isRecord(error) && error._tag === "SubagentAdmission.Conflict" && error.reason === "Admission binding changed"
}

export function bindNativeTeamJobs(context: V2PluginContext, manager: BackgroundManager): void {
  managers.set(locationKey(context.location.project.id, context.location.directory), { context, manager })
}

export function unbindNativeTeamJobs(context: V2PluginContext): void {
  const key = locationKey(context.location.project.id, context.location.directory)
  if (managers.get(key)?.context === context) managers.delete(key)
}

export async function admitNativeTeamMessage(
  context: V2PluginContext,
  message: V2MailboxAdmission,
  identity: { readonly teamRunId: string; readonly memberName: string },
  onOwnershipConflict?: () => void,
): Promise<void | false> {
  const child = await context.session.get({ sessionID: message.sessionID })
  if (!child.parentID) {
    const { sessionID, id, text, resume = true } = message
    await context.session.synthetic({
      sessionID,
      id,
      text,
      delivery: "steer",
      resume,
      ...(resume === false ? { metadata: { notificationOnly: true } } : {}),
    })
    return
  }
  const parent = await context.session.get({ sessionID: child.parentID })
  // Idle and context hooks also run in the child's worktree Location, which does not own this task.
  const owner = managers.get(locationKey(parent.projectID, parent.location.directory))
  const task = owner?.manager.findBySession(message.sessionID)
  if (!owner?.manager.nativeJobs || !task || task.teamRunId !== identity.teamRunId)
    throw new Error("Native team member has no matching task owner")
  if (!task.nativeProvisioningAdmissionID)
    throw new Error("Native team member has no authenticated provisioning admission")
  const readReceipt = (invocationID: string) => owner.context.experimental.subagent.get({
    admissionID: nativeSubagentAdmissionID(task.id, invocationID),
  })
  let invocationID = message.id
  for (let attempt = 1; ; attempt += 1) {
    const receipt = await readReceipt(invocationID)
    if (mailboxStarted(receipt)) return
    if (receipt?.status !== "error" && receipt?.status !== "cancelled") break
    if (!owner.manager.canResumeNativeTeamMailbox(message.sessionID)) return false
    // A terminal failed admission cannot be started again. The prompt ID still deduplicates a replay.
    invocationID = message.id + ":retry:" + attempt
  }
  // The host authorizes a lead without a recorded agent as its default agent, which it lists first.
  const leadAgent = parent.agent ?? (await owner.context.agent.list()).data[0]?.id
  if (!leadAgent) throw new Error("Native team lead has no agent")
  const admitted = await owner.manager.tryResumeNativeTeamMailbox({
    sessionId: message.sessionID,
    parentSessionId: child.parentID,
    parentMessageId: message.id,
    parentAgent: parent.agent,
    prompt: message.text,
    system: task.skillContent,
    nativePromptID: message.id,
    nativeInvocation: {
      kind: "team",
      agent: leadAgent,
      invocationID,
      teamRunID: identity.teamRunId,
      member: identity.memberName,
      provisioningAdmissionID: task.nativeProvisioningAdmissionID,
    },
    nativeCompletion: "none",
    nativeMode: "background",
  }, onOwnershipConflict).catch(async (error: unknown) => {
    if (!admissionBindingChanged(error)) throw error
    const status = (await readReceipt(invocationID))?.status
    if (status !== "authorizing" && status !== "prepared") throw error
    // An earlier attempt bound this admission to other values, such as the lead's previous agent, and never started it.
    // Cancel it, so that the next delivery uses a new admission for the same prompt ID.
    await owner.context.experimental.subagent.cancel({
      admissionID: nativeSubagentAdmissionID(task.id, invocationID),
    })
    return false
  })
  if (!admitted || !mailboxStarted(await readReceipt(invocationID))) return false
}

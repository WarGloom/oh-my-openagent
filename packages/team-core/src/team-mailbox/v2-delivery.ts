import { createHash } from "node:crypto"
import type { TeamModeConfig } from "../config"
import { log } from "../logger"
import { loadRuntimeState } from "../team-state-store/store"
import { ackMessages } from "./ack"
import { withInboxConsumerLease } from "./consumer-lease"
import { listUnreadMessages } from "./inbox"
import { selectMailboxMember, selectUnreadMailboxMessages } from "./eligibility"
import { buildEnvelope } from "./poll"

export type V2MailboxAdmission = {
  readonly sessionID: string
  readonly id: string
  readonly text: string
  readonly resume?: boolean
}

export type V2MailboxDelivery = { readonly admitted: readonly string[]; readonly deferred: boolean }

type DeliveryInput = {
  readonly teamRunId: string
  readonly memberName: string
  readonly sessionID: string
  readonly config: TeamModeConfig
  readonly admit: (input: V2MailboxAdmission) => Promise<void | false>
}

export async function deliverMailboxV2(input: DeliveryInput): Promise<V2MailboxDelivery> {
  return withInboxConsumerLease(
    input.teamRunId,
    input.memberName,
    input.config,
    async () => {
      const admitted: string[] = []
      const loadRecipient = async () => {
        const state = await loadRuntimeState(input.teamRunId, input.config)
        const selection = selectMailboxMember(state, input.memberName, input.sessionID)
        return selection.kind === "matched" ? selection.member : undefined
      }
      let member = await loadRecipient()
      if (!member) return { admitted, deferred: false }
      const messages = selectUnreadMailboxMessages(
        member,
        await listUnreadMessages(input.teamRunId, input.memberName, input.config),
      )
      for (const message of messages) {
        if (member.removal || member.status === "completed" || member.status === "shutdown_approved") break
        const startedAt = Date.now()
        const warning = setTimeout(() => {
          log("[team-mailbox] slow V2 admission", {
            teamRunId: input.teamRunId,
            memberName: input.memberName,
            messageIds: [message.messageId],
            elapsedMs: Date.now() - startedAt,
          })
        }, 5_000)
        try {
          const digest = createHash("sha256")
            .update(JSON.stringify([input.sessionID, message.messageId]))
            .digest("hex")
          const passive = member.agentType === "leader" && message.needsLeadAction === false &&
            (message.kind === "message" || message.kind === "announcement")
          // Admission waits for the host, so only this member's consumer lease may span it, never the team state lock.
          const outcome = await input.admit({
            sessionID: input.sessionID,
            id: `msg_${digest}`,
            text: buildEnvelope(message),
            ...(passive ? { resume: false } : {}),
          })
          if (outcome === false) return { admitted, deferred: true }
          // A session replaced during admission took its prompt with it: the message stays unread for the new session.
          member = await loadRecipient()
          if (!member) break
          // The host owns the durable prompt now. Do not infer delivery from compacted history.
          await ackMessages(input.teamRunId, input.memberName, [message.messageId], input.config)
          admitted.push(message.messageId)
        } finally {
          clearTimeout(warning)
        }
      }
      return { admitted, deferred: false }
    },
    { staleAfterMs: 0 },
  )
}

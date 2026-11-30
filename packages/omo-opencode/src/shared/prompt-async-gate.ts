import { configureSharedSubunitLogger } from "@oh-my-opencode/utils"
import { configureInternalPromptAdmissionGuard } from "@oh-my-opencode/utils/prompt-async-gate"
import { configurePromptDispatchRouteResolver } from "@oh-my-opencode/utils/prompt-async-gate/route-resolver"
import { isTeamSessionDenied } from "../features/team-mode/team-session-registry"

import {
  isPreSendConnectionFailure,
  markLiveRouteUnavailable,
  resolveDispatchClient,
  tryResolveDispatchClientSync,
} from "./live-server-route"
import { log } from "./logger"

configureSharedSubunitLogger(log)
configureInternalPromptAdmissionGuard((sessionID) => !isTeamSessionDenied(sessionID))
configurePromptDispatchRouteResolver({
  tryResolveDispatchClientSync,
  resolveDispatchClient,
  isPreSendConnectionFailure,
  markLiveRouteUnavailable,
})

export * from "@oh-my-opencode/utils/prompt-async-gate"

export type FirstMessageVariantGate = {
  readonly shouldOverride: (sessionID: string) => boolean
  readonly markApplied: (sessionID: string) => void
}

export type ChatMessagePart = {
  readonly type: string
  readonly text?: string
  readonly [key: string]: unknown
}

export type ChatMessageHandlerOutput = {
  readonly message: Record<string, unknown>
  readonly parts: ChatMessagePart[]
}

export type ChatMessageInput = {
  readonly sessionID: string
  readonly continuationControlAllowed?: boolean
  readonly agent?: string
  readonly model?: { readonly providerID: string; readonly modelID: string; readonly variant?: string }
}

export type UlwExecuteHookOutput = {
  readonly parts: Array<{ readonly type: string; readonly text?: string }>
}

export type SessionModelOverride = { readonly providerID: string; readonly modelID: string; readonly variant?: unknown }
export type SessionModelSelection = {
  readonly model: SessionModelOverride
  readonly variant?: string
}

type ChatMessageHook = {
  "chat.message"?: (input: ChatMessageInput, output: ChatMessageHandlerOutput) => Promise<void>
}

type StopContinuationGuard = {
  "chat.message"?: (input: ChatMessageInput) => Promise<void>
  stop?: (sessionID: string) => void
  pause: (sessionID: string) => void
  resumePause: (sessionID: string) => void
  isStopped: (sessionID: string) => boolean
  clear: (sessionID: string) => void
}

type GoalHook = {
  setGoal: (sessionID: string, objective: string) => { readonly objective: string; readonly status: string } | null
  getGoal: (sessionID: string) => { readonly objective: string; readonly status: string } | null
  pauseGoal: (sessionID: string) => { readonly objective: string; readonly status: string } | null
  resumeGoal: (sessionID: string) => { readonly objective: string; readonly status: string } | null
  clearGoal: (sessionID: string) => boolean
  markComplete: (sessionID: string) => { readonly objective: string; readonly status: string } | null
}

type TodoContinuationEnforcerHook = {
  cancelCountdown: (sessionID: string) => void
  resumeInterrupted: (sessionID: string) => boolean
}

export type ChatMessageHooks = {
  modelFallback?: ChatMessageHook | null
  stopContinuationGuard?: StopContinuationGuard | null
  backgroundNotificationHook?: ChatMessageHook | null
  runtimeFallback?: ChatMessageHook | null
  keywordDetector?: (ChatMessageHook & { clearSession?: (sessionID: string) => void }) | null
  thinkMode?: ChatMessageHook | null
  claudeCodeHooks?: ChatMessageHook | null
  autoSlashCommand?: ChatMessageHook | null
  noSisyphusGpt?: ChatMessageHook | null
  noHephaestusNonGpt?: ChatMessageHook | null
  hephaestusAgentsMdInjector?: ChatMessageHook | null
  ulwExecute?: ChatMessageHook | null
  goal?: GoalHook | null
  todoContinuationEnforcer?: TodoContinuationEnforcerHook | null
}

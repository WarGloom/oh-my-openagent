# OpenCode `call_omo_agent`

Use this tool for `explore` lookups. Use `task` for category selection, skill loading or other agents. `agent-resolver.ts` returns the allowlist in `constants.ts`; `tools.ts` normalizes the agent name, checks disabled agents and requires `run_in_background`.

`resolveModelAndFallbackChain` in `tools.ts` checks an agent model override, then its configured category model, then the first default fallback. Configured fallback models take precedence over the default chain. `gateDelegatedRoute` checks the route against allowed providers before either executor runs.

`call_omo_agent` invokes explore for codebase and external research. Unlike `delegate-task`, it has no category system, skill loading or model selection. Both support background and sync execution.

`tools.ts` rejects `session_id` in background mode. `background-executor.ts` resolves parent context using `getMessageDir` from `message-dir.ts`, then calls `BackgroundManager.launch`. It waits up to 30 seconds for a session ID, not for completion. The launch response can report `pending`.

| Aspect | `call_omo_agent` | `delegate-task` (`task`) |
|--------|-----------------|--------------------------|
| Agent selection | explore only | Category or subagent_type |
| Skill loading | None | `load_skills[]` supported |
| Model selection | From agent's fallback chain | From category config |
| Use case | Quick contextual grep | Full delegation with skills |

1. `session-creator.ts` provides `createOrGetSession`: validate an existing `session_id` or create a child. `tools.ts` reserves a spawn only for a new session.
2. `sync-executor.ts` calls `dispatchInternalPrompt` in sync mode. A failure after dispatch can be ambiguous; wait for completion if the prompt might already have been accepted.
3. `completion-poller.ts` implements `waitForCompletion`. It polls every 500 ms. Idle or absent status requires a nonzero message count followed by three unchanged counts. With no activity and no messages, it reports an acceptance failure after 30 seconds. The overall polling limit is 5 minutes.
4. `message-processor.ts` implements `processMessages`. It sorts assistant and tool messages by creation time and uses `consumeNewMessages` to extract only fresh output, including reasoning and tool results. Do not read only the last assistant message.

`ALLOWED_AGENTS` in `constants.ts` accepts only `explore`, case-insensitively.

## EXECUTION MODES

Same two modes as delegate-task, routed by `tools.ts`:

| Mode | File | Description |
|------|------|-------------|
| **Background** | `background-executor.ts` | Async via `BackgroundManager` |
| **Sync** | `sync-executor.ts` | Create session → wait for idle → return result |

## KEY FILES

| File | Purpose |
|------|---------|
| `tools.ts` | `createCallOmoAgent()` factory — validates agent, routes to executor |
| `background-executor.ts` | Launch background work via `BackgroundManager.launch()` |
| `sync-executor.ts` | Synchronous session: create → send prompt → poll → fetch result |
| `session-creator.ts` | Create OpenCode session for sync execution |
| `subagent-session-creator.ts` | Create session with agent-specific config |
| `subagent-session-prompter.ts` | Inject prompt into session |
| `completion-poller.ts` | Poll until session idle |
| `session-completion-poller.ts` | Session-specific completion check |
| `session-message-output-extractor.ts` | Extract last assistant message as result |
| `message-processor.ts` | Process raw message content |
| `message-dir.ts` + `message-storage-directory.ts` | Temp storage for message exchange |
| `types.ts` | `CallOmoAgentArgs`, `AllowedAgentType`, `ToolContextWithMetadata` |

## SESSION CONTINUATION

Pass `session_id` to resume an existing session rather than create a new one — handled in both executors.

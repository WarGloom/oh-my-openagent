export const BACKGROUND_TASK_DESCRIPTION = `Run an agent task in the background. Returns a background task ID (\`bg_...\`) immediately. Inspect the delivered terminal result or error first. Use \`background_output\` only if the result is missing or truncated, or if you need history or diagnostics.

After observing a task's terminal notification, you may retrieve that task's result without waiting for unrelated tasks. Explicit skill/workflow requirements to wait for all responses before collection remain binding. Do not poll active tasks.
Wait for every required result before dependent stages or synthesis. A terminal notification is not proof of success: inspect failures and follow the workflow's failure policy instead of silently dropping required work.

Prompts MUST be in English.`

export const BACKGROUND_OUTPUT_DESCRIPTION = `Read an OMO background task by task_id (bg_...). Inspect the delivered result or error first. After a terminal notification, use block=false for missing or truncated output, history, or diagnostics. Set full_session=true for filtered session messages. Timeout is in milliseconds.

After observing a task's terminal notification, you may retrieve that task's result without waiting for unrelated tasks. Explicit skill/workflow requirements to wait for all responses before collection remain binding. Do not poll active tasks.
Wait for every required result before dependent stages or synthesis. A terminal notification is not proof of success: inspect failures and follow the workflow's failure policy instead of silently dropping required work.`

export const BACKGROUND_CANCEL_DESCRIPTION = `Cancel one pending or running OMO background task by taskId (bg_...). all=true takes precedence over taskId and targets every pending or running descendant of this session. Follow the project's cancellation rules. Finishing a response does not require cancellation.`

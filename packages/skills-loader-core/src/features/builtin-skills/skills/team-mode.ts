import type { BuiltinSkill } from "../types"

export const teamModeSkill: BuiltinSkill = {
  name: "team-mode",
  description:
    "Team orchestration: create and manage parallel agent teams (OFF by default; enable via team_mode.enabled in config). Loading this skill provides usage documentation; the team_* tools are registered globally when team_mode.enabled=true and access-gated by team role.",
  template: `# Team Mode

Team mode gives Claude Code Agent Teams parity. It is off by default. Enable it only when you want parallel multi-agent coordination, where each team member is an opencode child session.

## When to use

- Split a large job across several agents.
- Keep a lead agent focused while member agents work in parallel.
- Use worktree mode for isolated code changes, or tmux visualization when you want live session layout.
- Do NOT use Team Mode for independent or solitary work. Use \`task\`/delegate-task instead. Team Mode is for members whose work genuinely depends on each other and who must coordinate.

## Declare a team

Create a team at \`~/.omo/teams/{name}/config.json\`.

You can also pass the same object directly to \`team_create({ inline_spec: ... })\`.

This TeamSpec uses a lead plus members list. Every canonical member has a \`kind\` discriminator.

Example:

\`\`\`json
{
  "name": "release-squad",
  "lead": {
    "kind": "subagent_type",
    "subagent_type": "sisyphus"
  },
  "members": [
    {
      "kind": "category",
      "category": "quick",
      "prompt": "review small changes and report risks"
    },
    {
      "kind": "subagent_type",
      "subagent_type": "atlas"
    }
  ]
}
\`\`\`

Inline shorthand is accepted for category members. If \`kind\` is omitted, \`category\` implies \`kind: "category"\`. A member with natural planning fields becomes a category worker. If category routing is available, omit its category for auto; otherwise inline members use the first enabled category. Observe mode uses the configured default. An unknown \`kind\` string is used as the category. \`systemPrompt\` is a \`prompt\` alias, and \`loadSkills\` is ignored.

Example:

\`\`\`json
{
  "name": "project-analysis-team",
  "members": [
    {
      "name": "structure-analyst",
      "category": "quick",
      "systemPrompt": "Analyze directory layouts, module boundaries, and architectural organization."
    },
    {
      "name": "quality-analyst",
      "category": "quick",
      "systemPrompt": "Analyze tests, CI/CD, build scripts, conventions, and anti-patterns."
    },
    {
      "name": "Agent 3: Quality/Process Analyst",
      "role": "Quality/Process Analyst",
      "capabilities": ["tests", "builds", "CI/CD"]
    }
  ]
}
\`\`\`

## Member schema

Use \`kind: "category"\` for a category-backed worker and include a \`prompt\`. Omit \`category\` for auto when category routing is available. Select it explicitly for deliberate model diversity or categories outside auto. Category members route through \`sisyphus-junior\`.

Use \`kind: "subagent_type"\` only for eligible agents.

### Eligible subagent types

- \`sisyphus\`
- \`atlas\`
- \`sisyphus-junior\`
- \`hephaestus\`

### Hard rejects

Do not use \`oracle\`, \`prometheus\`, or other non-eligible agents here. For those, use \`delegate-task\` instead.

## Lifecycle

Teams are **ephemeral**. Reuse a suitable idle member first: idle means waiting for input, not stalled or stopped. When replacement is needed, the lead removes one member with \`team_remove_member\`, then adds a fresh name with \`team_add_member\`. Do not delete and recreate the team to replace one member.

One cycle:

1. Lead spawns the team: \`team_create({ teamName })\` for a declared team, or \`team_create({ inline_spec })\` for a one-off. Never call \`team_create\` with empty arguments.
2. Lead assigns work with \`team_send_message\` or \`team_task_create\`. Mid-run, the lead can extend an active team with \`team_add_member({ teamRunId, member })\`; the new member counts against the roster cap while existing members, tasks, and mailboxes stay intact.
3. Members report progress with \`team_send_message\` plus \`team_task_update\`.
4. Lead and members track progress with \`team_task_list\`, \`team_task_get\`, and \`team_status\`.
5. When the **Closure Contract** below holds, the lead runs the **Closure Sequence** in the same turn. Loop to step 1 for the next phase.

### Closure Contract

A team is **closable** when ALL of the following hold, as observed by \`team_task_list({ teamRunId })\` and \`team_status({ teamRunId })\`:

- Every task is in a terminal state (\`completed\` or \`deleted\`), AND every member's results have been received and accepted by the lead. All tasks being terminal is NOT sufficient on its own: a task can be marked terminal before its result actually reaches and is accepted by the lead.
- No shutdown request for an active roster member is awaiting approval. Requests for removed members are history, not active closure waits.
- The user has not asked you to keep the team open for follow-up. When follow-up work IS expected, extend the active run with \`team_add_member\` instead of closing; the run stays open while the user asked to keep it.

Closure is **the lead's responsibility**, not the user's. Do not wait to be told. Check after every \`team_task_update\` that completes or deletes a task. If the contract holds, close in the same turn.

### Closure Sequence

Run in order:

1. For each active member \`M\` returned by \`team_status\`:
   - \`team_shutdown_request({ teamRunId, memberName: M })\`
   - \`team_approve_shutdown({ teamRunId, memberName: M })\`
2. \`team_delete({ teamRunId })\`

If step 2 errors because a member is still active, re-run \`team_status\`. Use \`team_delete({ teamRunId, force: true })\` **only** after confirming the remaining member is not mid-write: for example, after an unrecoverable error path where graceful shutdown is impossible. Do not use \`force: true\` to skip step 1.

## Task ownership

Members claim work with \`team_task_update({ teamRunId, taskId, status: "claimed" })\`. Ownership comes from the calling session. Use only exposed arguments: task update has no \`owner\` field, and task creation creates pending work rather than assigning an owner.

### Remove and replace a member

The lead calls \`team_remove_member({ teamRunId, memberName })\` for one non-lead member of an active run. The runtime fences the old session and verifies stop before it releases work or capacity. Shutdown approval alone is not stop proof and does not free a slot.

Success returns \`{ teamRunId, memberName, removalId, removed: true, requeuedTaskIds }\`. Only the removed member's claimed and in-progress tasks return to pending, without their current owner or claim time. The audit retains prior owner, status, claim time, operation ID, and timestamp. Descriptions, dependencies, metadata, and partial results remain intact; terminal and unrelated tasks do not change.

On partial failure, the fenced member retains its slot and requeued tasks remain held until publication. Record the operation ID, failed stage, and retry status; retry removal for that member only when permitted. An exact retry after success returns the same receipt without duplicating audits or requeueing replacement-owned work.

Inspect \`team_status\`, then add a replacement with a fresh name. Removed names stay reserved for this run; replacement is not automatic. The replacement claims the preserved task through its own session. Messages, delivery records, transcripts, tasks, worktrees, and pane pointers are preserved. Removed sessions cannot resume team mutations; a later separate \`team_delete\` can clean archived resources.

The first removal sets a removal-protocol marker on the lead row. Older strict member schemas reject the run rather than discard its history. Do not manage that run with an older loaded plugin.

## Automatic message delivery

Messages sent via \`team_send_message\` reach the recipient without manual inbox polling. A message to a member wakes it; if it is mid-turn, the message is queued and injected when its turn ends, wrapped in a \`<peer_message ...>\` envelope. A message to the lead must set \`needsLeadAction\`: \`true\` when the lead must act now (name the action), \`false\` for an update that can wait. In OpenCode V2 a \`false\` message is queued for the lead's next turn without waking it. \`storedTo\` reports inbox storage and \`admittedTo\` reports host acceptance; neither is a reply. The UI surfaces a brief notification with the sender's name. When reporting on teammate messages, do NOT quote the original: it has already been rendered.

## Teammate idle state

Teammates go idle after every turn: this is normal and expected. A teammate going idle immediately after sending a message does NOT mean they are done or unavailable. Idle simply means they are waiting for input.

- Idle teammates can still receive messages; sending one wakes them up.
- The system emits idle notifications automatically. The lead does not need to react to every idle event: only when assigning new work or following up.
- Do not treat idle as an error. A teammate that sent a message and went idle has done its job and is awaiting reply.
- Peer DMs include a brief summary in the lead's idle notification, giving the lead visibility into peer collaboration without the full message text.

## Discovering team members

Members and the lead use \`team_status({ teamRunId })\` to see who is active, their session IDs, message backlog, and tmux pane assignments. The team config also lives at \`~/.omo/teams/{name}/config.json\` for declared teams. Always refer to teammates by their NAME (e.g., \`"lead"\`, \`"researcher"\`): never by raw session IDs.

## Task list coordination

Members should:

1. Check \`team_task_list\` periodically, **especially after completing each task**, to find newly unblocked work.
2. Claim unassigned, unblocked tasks via \`team_task_update({ teamRunId, taskId, status: "claimed" })\`. Prefer tasks in ID order (lowest first): earlier tasks usually establish context for later ones.
3. Create new tasks via \`team_task_create\` when they identify additional work.
4. Mark tasks completed via \`team_task_update\` with \`status: "completed"\`, then re-check the task list.
5. If all available tasks are blocked, send a \`team_send_message\` to the lead to either resolve blockers or assign different work.

## Communication rules

- Do NOT send structured JSON status messages like \`{"type":"idle",...}\` or \`{"type":"task_completed",...}\`. Communicate in plain natural language.
- Do NOT use terminal tools (Bash, file readers) to inspect another teammate's session, inbox, or pane: always go through \`team_send_message\` and \`team_status\`.
- Members must NOT call \`delegate-task\`: its budget is zero inside team members. Use \`team_send_message\` to coordinate with peers instead.

## Lead-only tools

- \`team_create\` - create a team from a declaration.
- \`team_add_member\` - add one member to an active run (lead-only); returns once the member's durable row, inbox, and registry entry are ready.
- \`team_remove_member\` - remove one non-lead member after verified stop, requeue unfinished work, and preserve history.
- \`team_delete\` - remove a team.
- \`team_shutdown_request\` - start the shutdown flow.

## Lead or target-member shutdown tools

- \`team_approve_shutdown\` - approve shutdown for the targeted member.
- \`team_reject_shutdown\` - reject shutdown for the targeted member.

## Universal team-run tools

- \`team_send_message\` - send a direct message; broadcast is still lead-only.
- \`team_task_create\` - create a task for a member.
- \`team_task_list\` - list team tasks.
- \`team_task_update\` - update task state.
- \`team_task_get\` - inspect one task.
- \`team_status\` - show live team status.

## Global query tool

- \`team_list\` - list known teams.

## Bounds

- The \`max_members\` roster cap defaults to 8 and is configurable up to 16, including the lead. Finished members hold their slot until removal succeeds; pending or failed removal retains capacity. Raising the cap applies only to new runs.
- Spawn fan-out defaults to 4 (\`max_parallel_members\`, maximum 8); provider and background-task concurrency limits are unchanged.
- Max 32KB per message.
- Max 256KB unread inbox.

## Failure modes

- Broadcast is lead-only.
- No nested teams.
- No peer sync wait; work moves asynchronously.

## Notes

Team mode is a docs-only skill. Use only tools exposed by the loaded process. \`team_remove_member\` requires an integrated removal-capable plugin build and a separately authorized OpenCode restart; instruction updates do not refresh an older running tool registry.
Use \`~/.omo/teams/{name}/config.json\` plus worktree or tmux visibility to understand how the team is laid out.
`,
}

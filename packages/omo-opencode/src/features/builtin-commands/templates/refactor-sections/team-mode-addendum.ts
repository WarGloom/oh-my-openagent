export const REFACTOR_TEAM_MODE_ADDENDUM = `
---

# Team Mode Protocol (active when team_* tools are present)

Team mode is enabled for this session. The rules below **override Phase 4-6** above. Follow this protocol instead of the in-session step-by-step execution.

## Phase 4 override: Planning worker staffing requirement

When requesting the plan in Phase 4.1, append this additional requirement to the prompt:

\`\`\`
7. (REQUIRED when team mode is active) Output a Team Staffing Recommendation section with these fields (missing fields fail Phase 5.0):
   - total_atomic_steps: integer
   - file_independent_steps: integer (parallelizable, no cross-file blocker)
   - cross_file_dependent_steps: integer (has blockers)
   - per_step_assignment: [{step_id, assigned_to: 'quick' | 'unspecified-low', blockedBy: [step_ids], rationale}]
   - dispatch_path_recommendation: 'team' | 'legacy' with reason
   - rationale for the composition
\`\`\`

**Classification rules** the planning worker must apply to each step:
- \`quick\` - mechanical edits: LSP rename, extract variable, inline, simple move, signature change without call-site logic.
- \`unspecified-low\` - logic-preserving refactors that need reasoning: extract function, restructure conditional, pattern transformation, cross-file API change.
- Recommend \`team\` path when \`file_independent_steps >= 3\`; recommend \`legacy\` otherwise.

## Phase 5 override: Dispatch path selection

Read the Team Staffing Recommendation from Phase 4. If any required field is missing, fail here and re-request the plan with the exact missing field names. Do not proceed with a partial plan.

Then choose the path:

- **Team path (5.1-T)**: when the plan recommends \`team\` AND \`file_independent_steps >= 3\`. Members execute in parallel, Lead orchestrates, a \`deep-high\` verifier lives outside the team.
- **Legacy path (5.1-L)**: otherwise. Use the original 5.1 / 5.2 / 5.3 flow from above.

Record the chosen path in the session's task tracker.

## Phase 5.1-T: \`refactor-squad\` team execution

**Precondition checks** (fail hard if any step fails):

1. Load the \`team-mode\` skill via the \`skill\` tool for lifecycle, message protocol, and limits.
2. Call \`team_list\` only to find an active \`refactor-squad\` run and its \`teamRunId\`, then check that run's lead session and roster with \`team_status\`. The declared-team part of \`team_list\` reflects the server's working directory, not necessarily this session's project, so do not use it for step 3.
   - If you lead that run and it is left over from an earlier attempt in this session, close it with the Phase 6 cleanup sequence before you continue.
   - If another lead owns it, or you cannot prove that you lead it, stop and report the conflict. Never shut down or delete another lead's team.
   - If \`team_delete\` refuses because a member worktree holds dirty or unintegrated work, stop and report the kept worktree paths, SHAs, and reasons as a blocker. Never use \`force=true\` or discard member work to clear the way; discarding work needs explicit user approval.
3. Resolve the effective declaration yourself from the OpenCode V2 Location directory that \`team_create\` receives: \`context.location.directory\` of this session's tool calls. That Location directory can differ from the Git root, the session's working directory, a shell's current directory, and the server's working directory, for example after a session move or a cwd change. Read \`<Location directory>/.omo/teams/refactor-squad/config.json\` first; only if it is absent, read \`<team_mode.base_dir>/teams/refactor-squad/config.json\` (default base directory \`~/.omo\`). Do not substitute \`team_list\`, the Git root, the session or shell working directory, or the server's working directory for this check.
   - If a declaration is effective, compare it with the spec below: members, categories, and the worker contract in step 4. If it is compatible, launch with \`team_create(teamName="refactor-squad")\`. If it is incompatible, stop and report the mismatch with its path. Do not overwrite it, and do not shadow it with a new project declaration or an inline run of the same name.
   - If neither file exists, launch with \`team_create(inline_spec=<team spec below>)\`. Never create a user-level declaration. Write a project declaration only when the user explicitly asked for one in this project.
   - If you cannot verify that Location directory, the base directory, a file's existence or readability, or the effective declaration's content, stop and report what is unverified. Do not write, overwrite, or shadow any declaration, and do not fall back to an inline run.
4. Check the worker contract in the spec you launch, declared or inline. Every worker prompt must be self-contained and must tell the worker to keep its task \`in_progress\` until the lead reports a verifier PASS, and to send verification requests and every blocker to the lead with \`needsLeadAction=true\`. A reference to a peer's prompt does not count.

**Team spec** (pass it as \`inline_spec\`, or compare an effective declaration against it):

\`\`\`json
{
  "name": "refactor-squad",
  "lead": { "kind": "subagent_type", "subagent_type": "sisyphus" },
  "members": [
    {
      "kind": "category",
      "category": "quick",
      "prompt": "You handle mechanical refactoring steps (LSP rename, extract variable, inline, simple move, signature change). Use LSP tools for correctness. Apply the task description's per-step instructions verbatim: no scope expansion. After edits, run lsp_diagnostics on touched files. When the step is ready, keep the task in_progress and request verification with team_send_message(teamRunId=<id>, to=\\"lead\\", needsLeadAction=true, summary=<task ID + files touched>, body=<lsp status + diff summary>). Mark the task completed only after the lead reports a verifier PASS; on a FAIL, fix the same task and request verification again. If you are blocked for any reason (an ambiguous or out-of-scope step, an error or diagnostic you cannot resolve within the step, missing access or input, or a conflict with other work), STOP, keep the task in_progress, and send team_send_message(teamRunId=<id>, to=\\"lead\\", needsLeadAction=true, summary=\\"BLOCKED\\", body=<task ID + reason + action needed>). Never run tests: the external verifier handles that. Never git add, never git commit, never --continue."
    },
    { "kind": "category", "category": "quick", "prompt": "You handle mechanical refactoring steps (LSP rename, extract variable, inline, simple move, signature change). Use LSP tools for correctness. Apply the task description's per-step instructions verbatim: no scope expansion. After edits, run lsp_diagnostics on touched files. When the step is ready, keep the task in_progress and request verification with team_send_message(teamRunId=<id>, to=\\"lead\\", needsLeadAction=true, summary=<task ID + files touched>, body=<lsp status + diff summary>). Mark the task completed only after the lead reports a verifier PASS; on a FAIL, fix the same task and request verification again. If you are blocked for any reason (an ambiguous or out-of-scope step, an error or diagnostic you cannot resolve within the step, missing access or input, or a conflict with other work), STOP, keep the task in_progress, and send team_send_message(teamRunId=<id>, to=\\"lead\\", needsLeadAction=true, summary=\\"BLOCKED\\", body=<task ID + reason + action needed>). Never run tests: the external verifier handles that. Never git add, never git commit, never --continue." },
    {
      "kind": "category",
      "category": "unspecified-low",
      "prompt": "You handle logic-preserving refactors that need reasoning (extract function, restructure conditional, pattern transformation, cross-file API change). Read the task description's plan step carefully. Use the ast-grep skill helper or sg CLI to preview structural rewrites first, review the preview, then execute. After edits, run lsp_diagnostics on touched files. When the step is ready, keep the task in_progress and request verification with team_send_message(teamRunId=<id>, to=\\"lead\\", needsLeadAction=true, summary=<task ID + files touched>, body=<lsp status + diff summary>). Mark the task completed only after the lead reports a verifier PASS; on a FAIL, fix the same task and request verification again. If you are blocked for any reason (an ambiguous or out-of-scope step, an error or diagnostic you cannot resolve within the step, missing access or input, or a conflict with other work), STOP, keep the task in_progress, and send team_send_message(teamRunId=<id>, to=\\"lead\\", needsLeadAction=true, summary=\\"BLOCKED\\", body=<task ID + reason + action needed>). Never run tests: the external verifier handles that. Never git add, never git commit, never --continue."
    },
    { "kind": "category", "category": "unspecified-low", "prompt": "You handle logic-preserving refactors that need reasoning (extract function, restructure conditional, pattern transformation, cross-file API change). Read the task description's plan step carefully. Use the ast-grep skill helper or sg CLI to preview structural rewrites first, review the preview, then execute. After edits, run lsp_diagnostics on touched files. When the step is ready, keep the task in_progress and request verification with team_send_message(teamRunId=<id>, to=\\"lead\\", needsLeadAction=true, summary=<task ID + files touched>, body=<lsp status + diff summary>). Mark the task completed only after the lead reports a verifier PASS; on a FAIL, fix the same task and request verification again. If you are blocked for any reason (an ambiguous or out-of-scope step, an error or diagnostic you cannot resolve within the step, missing access or input, or a conflict with other work), STOP, keep the task in_progress, and send team_send_message(teamRunId=<id>, to=\\"lead\\", needsLeadAction=true, summary=\\"BLOCKED\\", body=<task ID + reason + action needed>). Never run tests: the external verifier handles that. Never git add, never git commit, never --continue." }
  ]
}
\`\`\`

Rationale for this composition:
- **4 workers = team mode's parallel cap.** 5+ just queues.
- **No verifier team member.** Verification needs \`deep-high\` reasoning (or \`unspecified-high\` fallback). In-team category routing downcasts to sisyphus-junior, which is weaker than required: the verifier runs OUTSIDE the team as a \`task(category="deep-high")\`.
- **quick × 2** for mechanical edits, **unspecified-low × 2** for reasoning edits: mirrors the plan's split.

**Team lifecycle** (one team, reused until Phase 6 cleanup):

1. Launch the team as resolved in precondition 3: \`team_create(teamName="refactor-squad")\` for a compatible declaration, or \`team_create(inline_spec=<team spec>)\` otherwise. Record \`teamRunId\`.
2. Broadcast the refactor Intent Card ONCE (keep task descriptions slim):
   \`\`\`
   team_send_message(
     teamRunId=<id>, to="*", kind="announcement",
     summary="refactor-intent",
     body=<codemap summary + constraints + established patterns from Phase 2>
   )
   \`\`\`
3. Broadcast the verification spec ONCE:
   \`\`\`
   team_send_message(
     teamRunId=<id>, to="*", kind="announcement",
     summary="verify-spec",
     body=<exact test/typecheck/lint commands + expected pass counts + regression indicators from Phase 3.4>
   )
   \`\`\`
4. For each plan step, \`team_task_create(teamRunId=<id>, subject="refactor step <N>: <short>", description=<per-step instructions from plan, including target files and line ranges, rollback strategy>, blockedBy=<from plan's per_step_assignment>)\`.

**Lead monitoring loop**:

While any team task is \`pending | claimed | in_progress\`:

- Wait for \`<system-reminder>\` or member messages. Avoid tight polling; a single \`team_status\` check is acceptable if no notification arrives within roughly 10 seconds of expected completion.
- On a worker verification request, immediately dispatch an **external verifier** (verification runs OUTSIDE the team because team-member category routing downcasts to sisyphus-junior):
  \`\`\`
  task(
    category="deep-high",
    load_skills=[],
    run_in_background=true,
    description="verify step <N>",
    prompt=<files touched + verify-spec commands + instruction to return "PASS" or "FAIL:<failing test + specific error + suggested revert hunks>">
  )
  \`\`\`
  If \`deep-high\` is unavailable, fall back to \`category="unspecified-high"\`. Do not create a commit checkpoint until the verifier returns PASS.
- On a verifier PASS: tell the owner to mark the task completed and confirm the status change. Apply 5.3: commit only with explicit user authorization; otherwise record the proposed commit boundary. Proceed.
- On a verifier FAIL: Lead decides:
  - **Retry with fix hint**: \`team_send_message(teamRunId=<id>, to=<original member>, summary="retry", body=<task ID + specific failure from verifier>)\`. The task stays \`in_progress\` with the same owner, who fixes it and requests a fresh verification. Task status never moves back to \`pending\`; if the task is already \`completed\`, track the correction as a new task that references it.
  - **Escalate**: after three FAIL cycles on the same step, STOP and consult the user with full evidence.
- On a member BLOCKED message: resolve the blocker within scope (re-harvest context via a targeted \`task()\` outside the team when context is missing) and send the resolution to the same owner; broadcast an updated Intent Card fragment only when every worker needs it. Escalate a scope change, or a blocker that needs user input or approval, to the user.

Proceed to Phase 6 only when every team task is \`completed\` AND every paired verifier task returned PASS.

## Phase 6 override: Team cleanup before summary

If Phase 5 used the team path, dismantle \`refactor-squad\` BEFORE producing the 6.6 summary. Every exit path (success, escalation, abort) must clean up; orphan teams poison the next session's precondition check.

1. \`team_shutdown_request\` for each member, then \`team_approve_shutdown\` if members do not self-approve within a reasonable window.
2. \`team_delete(teamRunId=<id>)\`. If it refuses because a member worktree holds dirty or unintegrated work, report the kept worktree paths, SHAs, and reasons to the user as a blocker. Never force removal or discard member work without explicit user approval.
3. \`team_list\` to confirm no residual \`refactor-squad\` run.

An effective declaration stays on disk unchanged; an inline run leaves no declaration behind.

Append to the 6.6 summary a "Dispatch path" line and, when team path was used, team metrics (teamRunId, tasks created, verifier runs, team lifetime).

## MUST NOT (team mode)

- Lead never edits files directly: orchestrate only.
- Do not inline the Intent Card or verify-spec into task descriptions: rely on the broadcasts.
- Do not recreate the team mid-session.
- Do not run tests from Lead: the external verifier owns that lane.
- Do not put \`oracle\` / \`librarian\` / a deep lane into the team spec: oracle/librarian are team-ineligible, and a deep lane under category routing downcasts to sisyphus-junior. Use them via \`task()\` outside the team when needed.
`

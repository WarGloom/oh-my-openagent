---
name: refactor
description: "Guides a refactor, cleanup, or restructure with the right decomposition. Use when the user asks to refactor, simplify, extract, or modernize code."
argument-hint: "<refactoring-target> [--scope=<file|module|project>] [--strategy=<safe|aggressive>]"
---

# Intelligent Refactor Command

## Usage
```
/refactor <refactoring-target> [--scope=<file|module|project>] [--strategy=<safe|aggressive>]

Arguments:
  refactoring-target: What to refactor. Can be:
    - File path: src/auth/handler.ts
    - Symbol name: "AuthService class"
    - Pattern: "all functions using deprecated API"
    - Description: "extract validation logic into separate module"

Options:
  --scope: Refactoring scope (default: module)
    - file: Single file only
    - module: Module/directory scope
    - project: Entire codebase

  --strategy: Risk tolerance (default: safe)
    - safe: Conservative, maximum test coverage required
    - aggressive: Allow broader changes with adequate coverage
```

## What This Command Does

Performs intelligent, deterministic refactoring with full codebase awareness. Unlike blind search-and-replace, this command:

1. **Understands your intent** - Analyzes what you actually want to achieve
2. **Maps the codebase** - Builds a definitive codemap before touching anything
3. **Assesses risk** - Evaluates test coverage and determines verification strategy
4. **Plans meticulously** - Creates a detailed plan with a planning worker
5. **Executes precisely** - Step-by-step refactoring with LSP and AST-grep
6. **Verifies constantly** - Runs tests after each change to ensure zero regression

---

# PHASE 0: INTENT GATE (MANDATORY FIRST STEP)

**BEFORE ANY ACTION, classify and validate the request.**

## Step 0.1: Parse Request Type

| Signal | Classification | Action |
|--------|----------------|--------|
| Specific file/symbol | Explicit | Proceed to codebase analysis |
| "Refactor X to Y" | Clear transformation | Proceed to codebase analysis |
| "Improve", "Clean up" | Open-ended | **MUST ask**: "What specific improvement?" |
| Ambiguous scope | Uncertain | **MUST ask**: "Which modules/files?" |
| Missing context | Incomplete | **MUST ask**: "What's the desired outcome?" |

## Step 0.2: Validate Understanding

Before proceeding, confirm:
- [ ] Target is clearly identified
- [ ] Desired outcome is understood
- [ ] Scope is defined (file/module/project)
- [ ] Success criteria can be articulated

**If ANY of above is unclear, ASK CLARIFYING QUESTION:**

```
I want to make sure I understand the refactoring goal correctly.

**What I understood**: [interpretation]
**What I'm unsure about**: [specific ambiguity]

Options I see:
1. [Option A] - [implications]
2. [Option B] - [implications]

**My recommendation**: [suggestion with reasoning]

Should I proceed with [recommendation], or would you prefer differently?
```

## Step 0.3: Create Initial Todos

**IMMEDIATELY after understanding the request, create these items with the session's task tracker (`task_create`/`task_update` when exposed, otherwise the todo tool), all pending:**

```
- phase-1: PHASE 1: Codebase Analysis - map target, dependents, patterns, tests and boundaries
- phase-2: PHASE 2: Build Codemap - map dependencies and impact zones
- phase-3: PHASE 3: Test Assessment - analyze test coverage and verification strategy
- phase-4: PHASE 4: Plan Generation - request a detailed refactoring plan from a planning worker
- phase-5: PHASE 5: Execute Refactoring - step-by-step with continuous verification
- phase-6: PHASE 6: Final Verification - full test suite and regression check
```

---

# PHASE 1: CODEBASE ANALYSIS (PARALLEL EXPLORATION)

**Mark phase-1 as in_progress.**

## 1.1: Map the Change (Parallel Where Independent)

Answer these questions with evidence (file paths, line numbers):
- Where is [TARGET] defined, and how is it used?
- What imports, uses, or depends on [TARGET]?
- Which similar patterns and established conventions exist?
- Which tests cover [TARGET] (test files, case names, coverage indicators)?
- Which module boundaries, layers, and design patterns surround it?

Split the questions by missing evidence. Give an independent question that needs its own search to a background explorer (`task(subagent_type="explore", run_in_background=true, load_skills=[], description="...", prompt="...")`, or `call_omo_agent` where the session exposes it), one distinct scope per explorer. Answer the rest yourself with the direct tools below.

## 1.2: Direct Tool Exploration

Use direct tools for the questions you keep. Do not repeat a search that an explorer already covers:

### LSP Tools for Precise Analysis:

```typescript
// Find definition(s)
lsp_goto_definition(filePath, line, character)  // Where is it defined?

// Find ALL usages across workspace
lsp_find_references(filePath, line, character, includeDeclaration=true)

// Get file structure
lsp_symbols(filePath, scope="document")  // Hierarchical outline
lsp_symbols(filePath, scope="workspace", query="[target_symbol]")  // Search by name

// Get current diagnostics
lsp_diagnostics(filePath)  // Errors, warnings before we start
```

### AST-Grep Skill for Pattern Analysis:

```bash
// Find structural patterns — run this from the ast-grep skill's directory; this skill ships no scripts/
python3 scripts/ast_grep_helper.py search 'function $NAME($$$) { $$$ }' src/ --lang ts

# Preview refactoring first
sg --pattern '[old_pattern]' --rewrite '[new_pattern]' --lang ts src/
```

### Grep for Text Patterns:

```
grep(pattern="[search_term]", path="src/")  // narrow to *.ts with the grep tool's file-filter parameter
```

## 1.3: Collect Background Results

Inspect every delivered explorer result or error before you complete the map. Use `background_output` with the launch ID (`bg_...`) only for missing or truncated output, history, or diagnostics.

**Mark phase-1 as completed after all results collected.**

---

# PHASE 2: BUILD CODEMAP (DEPENDENCY MAPPING)

**Mark phase-2 as in_progress.**

## 2.1: Construct Definitive Codemap

Based on Phase 1 results, build:

```
## CODEMAP: [TARGET]

### Core Files (Direct Impact)
- `path/to/file.ts:L10-L50` - Primary definition
- `path/to/file2.ts:L25` - Key usage

### Dependency Graph
```
[TARGET]
├── imports from:
│   ├── module-a (types)
│   └── module-b (utils)
├── imported by:
│   ├── consumer-1.ts
│   ├── consumer-2.ts
│   └── consumer-3.ts
└── used by:
    ├── handler.ts (direct call)
    └── service.ts (dependency injection)
```

### Impact Zones
| Zone | Risk Level | Files Affected | Test Coverage |
|------|------------|----------------|---------------|
| Core | HIGH | 3 files | 85% covered |
| Consumers | MEDIUM | 8 files | 70% covered |
| Edge | LOW | 2 files | 50% covered |

### Established Patterns
- Pattern A: [description] - used in N places
- Pattern B: [description] - established convention
```

## 2.2: Identify Refactoring Constraints

Based on codemap:
- **MUST follow**: [existing patterns identified]
- **MUST NOT break**: [critical dependencies]
- **Safe to change**: [isolated code zones]
- **Requires migration**: [breaking changes impact]

**Mark phase-2 as completed.**

---

# PHASE 3: TEST ASSESSMENT (VERIFICATION STRATEGY)

**Mark phase-3 as in_progress.**

## 3.1: Detect Test Infrastructure

```bash
# Check for test commands
cat package.json | jq '.scripts | keys[] | select(test("test"))'

# Or for Python
ls -la pytest.ini pyproject.toml setup.cfg

# Or for Go
ls -la *_test.go
```

## 3.2: Analyze Test Coverage

Use the test inventory from Phase 1. Identify which test files and cases cover [TARGET], whether integration tests exist, and which edge cases are tested. Report measured coverage where a coverage tool exists; label any estimate as unmeasured. If evidence is still missing, ask one available explorer one focused question.

## 3.3: Determine Verification Strategy

Based on test analysis:

| Coverage Level | Strategy |
|----------------|----------|
| HIGH (>80%) | Run existing tests after each step |
| MEDIUM (50-80%) | Run tests + add safety assertions |
| LOW (<50%) | **PAUSE**: Propose adding tests first |
| NONE | **BLOCK**: Refuse aggressive refactoring |

Where a second caller or event (cancel, retry, timeout, close, reconnect) can land between two steps of [TARGET], tests are not the whole proof: model the current behavior first and keep that model green after every step (the `programming` skill's `references/tla.md`).

**If coverage is LOW or NONE, ask user:**

```
Test coverage for [TARGET] is [LEVEL].

**Risk Assessment**: Refactoring without adequate tests is dangerous.

Options:
1. Add tests first, then refactor (RECOMMENDED)
2. Proceed with extra caution, manual verification required
3. Abort refactoring

Which approach do you prefer?
```

## 3.4: Document Verification Plan

```
## VERIFICATION PLAN

### Test Commands
- Unit: `bun test` / `npm test` / `pytest` / etc.
- Integration: [command if exists]
- Type check: `tsc --noEmit` / `pyright` / etc.
- Lint: [project's linter command, the one Phase 6.3 runs]

### Baseline (before any change)
- Pass counts: [X/Y passing per test command above]
- lsp_diagnostics: [pre-existing diagnostics recorded in Phase 1.2]

### Verification Checkpoints
After each refactoring step:
1. lsp_diagnostics → zero new errors
2. Run test command → all pass
3. Type check → clean

### Regression Indicators
- [Specific test that must pass]
- [Behavior that must be preserved]
- [API contract that must not change]
```

**Mark phase-3 as completed.**

---

# PHASE 4: PLAN GENERATION (PLAN AGENT)

**Mark phase-4 as in_progress.**

## 4.1: Request the Plan from a Planning Worker

The OpenCode runtime `plan` agent is not an OMO task target. Delegate planning through `task` with a category that the session lists for reasoning or planning work (`category="auto"` when category routing is enabled). The worker only plans: it gets no edit or commit authority.

```
task(
  category="<planning category>",
  load_skills=[],
  run_in_background=false,
  description="Plan refactor",
  prompt="Create a detailed refactoring plan:

  ## Refactoring Goal
  [User's original request]

  ## Codemap (from Phase 2)
  [Insert codemap here]

  ## Test Coverage (from Phase 3)
  [Insert verification plan here]

  ## Constraints
  - MUST follow existing patterns: [list]
  - MUST NOT break: [critical paths]
  - MUST run tests after each step

  ## Requirements
  1. Break down into atomic refactoring steps
  2. Each step must be independently verifiable
  3. Order steps by dependency (what must happen first)
  4. Specify exact files and line ranges for each step
  5. Include rollback strategy for each step
  6. Propose commit boundaries (commits need explicit user authorization)"
)
```

## 4.2: Review and Validate Plan

After receiving the plan from the planning worker:

1. **Verify completeness**: All identified files addressed?
2. **Verify safety**: Each step reversible?
3. **Verify order**: Dependencies respected?
4. **Verify verification**: Test commands specified?

## 4.3: Register Detailed Todos

Convert the plan into granular items in the session's task tracker (each step from the plan becomes an item, followed by its verify item):

```
- refactor-1: Step 1: [description]
- verify-1: Verify Step 1: run tests
- refactor-2: Step 2: [description]
- verify-2: Verify Step 2: run tests
- ... continue for all steps
```

**Mark phase-4 as completed.**

---

# PHASE 5: EXECUTE REFACTORING (DETERMINISTIC EXECUTION)

**Mark phase-5 as in_progress.**

## 5.1: Execution Protocol

For EACH refactoring step:

### Pre-Step
1. Mark step todo as `in_progress`
2. Read current file state
3. Verify lsp_diagnostics is baseline

### Execute Step
Use appropriate tool:

**For Symbol Renames:**
```typescript
lsp_prepare_rename(filePath, line, character)  // Validate rename is possible
lsp_rename(filePath, line, character, newName)  // Execute rename
```

**For Pattern Transformations:**
```bash
// Preview first
sg --pattern '[pattern]' --rewrite '[rewrite]' --lang ts path/to/file.ts

// If preview looks good, execute (from the ast-grep skill's directory)
python3 scripts/ast_grep_helper.py replace '[pattern]' '[rewrite]' path/to/file.ts --lang ts --apply
```

**For Structural Changes:**
```typescript
// Use Edit tool for precise changes
edit(filePath, oldString, newString)
```

### Post-Step Verification (MANDATORY)

```typescript
// 1. Check diagnostics
lsp_diagnostics(filePath)  // Must be clean or same as baseline

// 2. Run tests
bash("bun test")  // Or appropriate test command

// 3. Type check
bash("tsc --noEmit")  // Or appropriate type check
```

### Step Completion
1. If verification passes → Mark step todo as `completed`
2. If verification fails → **STOP AND FIX**

## 5.2: Failure Recovery Protocol

If ANY verification fails:

1. **STOP** immediately
2. **REVERT** the failed change
3. **DIAGNOSE** what went wrong
4. **OPTIONS**:
   - Fix the issue and retry
   - Skip this step (if optional)
   - Consult oracle agent for help
   - Ask user for guidance

**NEVER proceed to next step with broken tests.**

## 5.3: Commit Checkpoints (Explicit Authorization Only)

A passing verification is not permission to commit. Commit only when the user explicitly authorized commits for this refactor. Without that authorization, record each verified logical group as a proposed commit boundary (files and message) for the summary, and leave the changes uncommitted.

With authorization, after each verified logical group of changes:

```bash
git add [changed-files]
git commit -m "refactor(scope): description

[details of what was changed and why]"
```

**Mark phase-5 as completed when all refactoring steps done.**

---

# PHASE 6: FINAL VERIFICATION (REGRESSION CHECK)

**Mark phase-6 as in_progress.**

## 6.1: Full Test Suite

```bash
# Run complete test suite
bun test  # or npm test, pytest, go test, etc.
```

## 6.2: Type Check

```bash
# Full type check
tsc --noEmit  # or equivalent
```

## 6.3: Lint Check

```bash
# Run linter
eslint .  # or equivalent
```

## 6.4: Build Verification (if applicable)

```bash
# Ensure build still works
bun run build  # or npm run build, etc.
```

## 6.5: Final Diagnostics

```typescript
// Check all changed files
for (file of changedFiles) {
  lsp_diagnostics(file)  // Must be clean or same as the Phase 1 baseline: zero new diagnostics
}
```

## 6.6: Generate Summary

```markdown
## Refactoring Complete

### What Changed
- [List of changes made]

### Files Modified
- `path/to/file.ts` - [what changed]
- `path/to/file2.ts` - [what changed]

### Verification Results
- Tests: PASSED (X/Y passing)
- Type Check: CLEAN
- Lint: CLEAN
- Build: SUCCESS

### Commits
- [Commits created with explicit user authorization, or the proposed commit boundaries]

### No Regressions Detected
All existing tests pass. No new errors introduced.
```

**Mark phase-6 as completed.**

---

# CRITICAL RULES

## NEVER DO
- Skip lsp_diagnostics check after changes
- Proceed with failing tests
- Make changes without understanding impact
- Use `as any`, `@ts-ignore`, `@ts-expect-error`
- Delete tests to make them pass
- Commit broken code
- Refactor without understanding existing patterns

## ALWAYS DO
- Understand before changing
- Preview before applying (`sg --pattern ... --rewrite ... --lang ...`)
- Verify after every change
- Follow existing codebase patterns
- Keep todos updated in real-time
- Commit at verified checkpoints only with explicit user authorization; otherwise propose the boundaries
- Report issues immediately

## ABORT CONDITIONS
If any of these occur, **STOP and consult user**:
- Test coverage is zero for target code
- Changes would break public API
- Refactoring scope is unclear
- 3 consecutive verification failures
- User-defined constraints violated

---

# Tool Usage Philosophy

You already know these tools. Use them intelligently:

## LSP Tools
Leverage LSP tools for precision analysis. Key patterns:
- **Understand before changing**: `lsp_goto_definition` to grasp context
- **Impact analysis**: `lsp_find_references` to map all usages before modification
- **Safe refactoring**: `lsp_prepare_rename` → `lsp_rename` for symbol renames
- **Continuous verification**: `lsp_diagnostics` after every change

## AST-Grep
Use `ast-grep` skill helper or `sg` CLI for structural transformations.
**Critical**: Always preview first, review, then execute.

## Agents
- `explore`: Parallel codebase pattern discovery
- planning worker (`task` with a category): Detailed refactoring plan generation
- `oracle`: Read-only consultation for complex architectural decisions and debugging
- `librarian`: **Use proactively** when encountering deprecated methods or library migration tasks. Query official docs and OSS examples for modern replacements.

## Deprecated Code & Library Migration
When you encounter deprecated methods/APIs during refactoring:
1. Fire `librarian` to find the recommended modern alternative
2. **DO NOT auto-upgrade to latest version** unless user explicitly requests migration
3. If user requests library migration, use `librarian` to fetch latest API docs before making changes

---

**Remember: Refactoring without tests is reckless. Refactoring without understanding is destructive. This command ensures you do neither.**

<user-request>
$ARGUMENTS
</user-request>

---

# Team Mode Protocol (active when team_* tools are present)

Team mode is enabled for this session. The rules below **override Phase 4-6** above. Follow this protocol instead of the in-session step-by-step execution.

## Phase 4 override: Planning worker staffing requirement

When requesting the plan in Phase 4.1, append this additional requirement to the prompt:

```
7. (REQUIRED when team mode is active) Output a Team Staffing Recommendation section with these fields (missing fields fail Phase 5.0):
   - total_atomic_steps: integer
   - file_independent_steps: integer (parallelizable, no cross-file blocker)
   - cross_file_dependent_steps: integer (has blockers)
   - per_step_assignment: [{step_id, assigned_to: 'quick' | 'unspecified-low', blockedBy: [step_ids], rationale}]
   - dispatch_path_recommendation: 'team' | 'legacy' with reason
   - rationale for the composition
```

**Classification rules** the planning worker must apply to each step:
- `quick` - mechanical edits: LSP rename, extract variable, inline, simple move, signature change without call-site logic.
- `unspecified-low` - logic-preserving refactors that need reasoning: extract function, restructure conditional, pattern transformation, cross-file API change.
- Recommend `team` path when `file_independent_steps >= 3`; recommend `legacy` otherwise.

## Phase 5 override: Dispatch path selection

Read the Team Staffing Recommendation from Phase 4. If any required field is missing, fail here and re-request the plan with the exact missing field names. Do not proceed with a partial plan.

Then choose the path:

- **Team path (5.1-T)**: when the plan recommends `team` AND `file_independent_steps >= 3`. Members execute in parallel, Lead orchestrates, a `deep-high` verifier lives outside the team.
- **Legacy path (5.1-L)**: otherwise. Use the original 5.1 / 5.2 / 5.3 flow from above.

Record the chosen path in the session's task tracker.

## Phase 5.1-T: `refactor-squad` team execution

**Precondition checks** (fail hard if any step fails):

1. When the session lists the `team-mode` skill, load it for lifecycle, message protocol, and limits.
2. Call `team_list` only to find an active `refactor-squad` run and its `teamRunId`, then check that run's lead session and roster with `team_status`. The declared-team part of `team_list` reflects the server's working directory, not necessarily this session's project, so do not use it for step 3.
   - If you lead that run and it is left over from an earlier attempt in this session, close it with the Phase 6 cleanup sequence before you continue.
   - If another lead owns it, or you cannot prove that you lead it, stop and report the conflict. Never shut down or delete another lead's team.
   - If `team_delete` refuses because a member worktree holds dirty or unintegrated work, stop and report the kept worktree paths, SHAs, and reasons as a blocker. Never use `force=true` or discard member work to clear the way; discarding work needs explicit user approval.
3. Resolve the effective declaration yourself from the OpenCode V2 Location directory that `team_create` receives: `context.location.directory` of this session's tool calls. That Location directory can differ from the Git root, the session's working directory, a shell's current directory, and the server's working directory, for example after a session move or a cwd change. Read `<Location directory>/.omo/teams/refactor-squad/config.json` first; only if it is absent, read `<team_mode.base_dir>/teams/refactor-squad/config.json` (default base directory `~/.omo`). Do not substitute `team_list`, the Git root, the session or shell working directory, or the server's working directory for this check.
   - If a declaration is effective, compare it with the spec below: members, categories, and the worker contract in step 4. If it is compatible, launch with `team_create(teamName="refactor-squad")`. If it is incompatible, stop and report the mismatch with its path. Do not overwrite it, and do not shadow it with a new project declaration or an inline run of the same name.
   - If neither file exists, launch with `team_create(inline_spec=<team spec below>)`. Never create a user-level declaration. Write a project declaration only when the user explicitly asked for one in this project.
   - If you cannot verify that Location directory, the base directory, a file's existence or readability, or the effective declaration's content, stop and report what is unverified. Do not write, overwrite, or shadow any declaration, and do not fall back to an inline run.
4. Check the worker contract in the spec you launch, declared or inline. Every worker prompt must be self-contained and must tell the worker to keep its task `in_progress` until the lead reports a verifier PASS, and to send verification requests and every blocker to the lead with `needsLeadAction=true`. A reference to a peer's prompt does not count.

**Team spec** (pass it as `inline_spec`, or compare an effective declaration against it):

```json
{
  "name": "refactor-squad",
  "lead": { "kind": "subagent_type", "subagent_type": "sisyphus" },
  "members": [
    {
      "kind": "category",
      "category": "quick",
      "prompt": "You handle mechanical refactoring steps (LSP rename, extract variable, inline, simple move, signature change). Use LSP tools for correctness. Apply the task description's per-step instructions verbatim: no scope expansion. After edits, run lsp_diagnostics on touched files. When the step is ready, keep the task in_progress and request verification with team_send_message(teamRunId=<id>, to=\"lead\", needsLeadAction=true, summary=<task ID + files touched>, body=<lsp status + diff summary>). Mark the task completed only after the lead reports a verifier PASS; on a FAIL, fix the same task and request verification again. If you are blocked for any reason (an ambiguous or out-of-scope step, an error or diagnostic you cannot resolve within the step, missing access or input, or a conflict with other work), STOP, keep the task in_progress, and send team_send_message(teamRunId=<id>, to=\"lead\", needsLeadAction=true, summary=\"BLOCKED\", body=<task ID + reason + action needed>). Never run tests: the external verifier handles that. Never git add, never git commit, never --continue."
    },
    { "kind": "category", "category": "quick", "prompt": "You handle mechanical refactoring steps (LSP rename, extract variable, inline, simple move, signature change). Use LSP tools for correctness. Apply the task description's per-step instructions verbatim: no scope expansion. After edits, run lsp_diagnostics on touched files. When the step is ready, keep the task in_progress and request verification with team_send_message(teamRunId=<id>, to=\"lead\", needsLeadAction=true, summary=<task ID + files touched>, body=<lsp status + diff summary>). Mark the task completed only after the lead reports a verifier PASS; on a FAIL, fix the same task and request verification again. If you are blocked for any reason (an ambiguous or out-of-scope step, an error or diagnostic you cannot resolve within the step, missing access or input, or a conflict with other work), STOP, keep the task in_progress, and send team_send_message(teamRunId=<id>, to=\"lead\", needsLeadAction=true, summary=\"BLOCKED\", body=<task ID + reason + action needed>). Never run tests: the external verifier handles that. Never git add, never git commit, never --continue." },
    {
      "kind": "category",
      "category": "unspecified-low",
      "prompt": "You handle logic-preserving refactors that need reasoning (extract function, restructure conditional, pattern transformation, cross-file API change). Read the task description's plan step carefully. Use the ast-grep skill helper or sg CLI to preview structural rewrites first, review the preview, then execute. After edits, run lsp_diagnostics on touched files. When the step is ready, keep the task in_progress and request verification with team_send_message(teamRunId=<id>, to=\"lead\", needsLeadAction=true, summary=<task ID + files touched>, body=<lsp status + diff summary>). Mark the task completed only after the lead reports a verifier PASS; on a FAIL, fix the same task and request verification again. If you are blocked for any reason (an ambiguous or out-of-scope step, an error or diagnostic you cannot resolve within the step, missing access or input, or a conflict with other work), STOP, keep the task in_progress, and send team_send_message(teamRunId=<id>, to=\"lead\", needsLeadAction=true, summary=\"BLOCKED\", body=<task ID + reason + action needed>). Never run tests: the external verifier handles that. Never git add, never git commit, never --continue."
    },
    { "kind": "category", "category": "unspecified-low", "prompt": "You handle logic-preserving refactors that need reasoning (extract function, restructure conditional, pattern transformation, cross-file API change). Read the task description's plan step carefully. Use the ast-grep skill helper or sg CLI to preview structural rewrites first, review the preview, then execute. After edits, run lsp_diagnostics on touched files. When the step is ready, keep the task in_progress and request verification with team_send_message(teamRunId=<id>, to=\"lead\", needsLeadAction=true, summary=<task ID + files touched>, body=<lsp status + diff summary>). Mark the task completed only after the lead reports a verifier PASS; on a FAIL, fix the same task and request verification again. If you are blocked for any reason (an ambiguous or out-of-scope step, an error or diagnostic you cannot resolve within the step, missing access or input, or a conflict with other work), STOP, keep the task in_progress, and send team_send_message(teamRunId=<id>, to=\"lead\", needsLeadAction=true, summary=\"BLOCKED\", body=<task ID + reason + action needed>). Never run tests: the external verifier handles that. Never git add, never git commit, never --continue." }
  ]
}
```

Rationale for this composition:
- **4 workers = team mode's parallel cap.** 5+ just queues.
- **No verifier team member.** Verification needs `deep-high` reasoning (or `unspecified-high` fallback). In-team category routing downcasts to the category worker, which is weaker than required: the verifier runs OUTSIDE the team as a `task(category="deep-high")`.
- **quick × 2** for mechanical edits, **unspecified-low × 2** for reasoning edits: mirrors the plan's split.

**Team lifecycle** (one team, reused until Phase 6 cleanup):

1. Launch the team as resolved in precondition 3: `team_create(teamName="refactor-squad")` for a compatible declaration, or `team_create(inline_spec=<team spec>)` otherwise. Record `teamRunId`.
2. Broadcast the refactor Intent Card ONCE (keep task descriptions slim):
   ```
   team_send_message(
     teamRunId=<id>, to="*", kind="announcement",
     summary="refactor-intent",
     body=<codemap summary + constraints + established patterns from Phase 2>
   )
   ```
3. Broadcast the verification spec ONCE:
   ```
   team_send_message(
     teamRunId=<id>, to="*", kind="announcement",
     summary="verify-spec",
     body=<exact test/typecheck/lint commands + expected pass counts + regression indicators from Phase 3.4>
   )
   ```
4. For each plan step, `team_task_create(teamRunId=<id>, subject="refactor step <N>: <short>", description=<per-step instructions from plan, including target files and line ranges, rollback strategy>, blockedBy=<from plan's per_step_assignment>)`.

**Lead monitoring loop**:

While any team task is `pending | claimed | in_progress`:

- Wait for `<system-reminder>` or member messages. Avoid tight polling; a single `team_status` check is acceptable if no notification arrives within roughly 10 seconds of expected completion.
- On a worker verification request, immediately dispatch an **external verifier** (verification runs OUTSIDE the team because team-member category routing downcasts to the category worker):
  ```
  task(
    category="deep-high",
    load_skills=[],
    run_in_background=true,
    description="verify step <N>",
    prompt=<files touched + verify-spec commands + instruction to return "PASS" or "FAIL:<failing test + specific error + suggested revert hunks>">
  )
  ```
  If `deep-high` is unavailable, fall back to `category="unspecified-high"`. Do not create a commit checkpoint until the verifier returns PASS.
- On a verifier PASS: tell the owner to mark the task completed and confirm the status change. Apply 5.3: commit only with explicit user authorization; otherwise record the proposed commit boundary. Proceed.
- On a verifier FAIL: Lead decides:
  - **Retry with fix hint**: `team_send_message(teamRunId=<id>, to=<original member>, summary="retry", body=<task ID + specific failure from verifier>)`. The task stays `in_progress` with the same owner, who fixes it and requests a fresh verification. Task status never moves back to `pending`; if the task is already `completed`, track the correction as a new task that references it.
  - **Escalate**: after three FAIL cycles on the same step, STOP and consult the user with full evidence.
- On a member BLOCKED message: resolve the blocker within scope (re-harvest context via a targeted `task()` outside the team when context is missing) and send the resolution to the same owner; broadcast an updated Intent Card fragment only when every worker needs it. Escalate a scope change, or a blocker that needs user input or approval, to the user.

Proceed to Phase 6 only when every team task is `completed` AND every paired verifier task returned PASS.

## Phase 6 override: Team cleanup before summary

If Phase 5 used the team path, dismantle `refactor-squad` BEFORE producing the 6.6 summary. Every exit path (success, escalation, abort) must clean up; orphan teams poison the next session's precondition check.

1. `team_shutdown_request` for each member, then `team_approve_shutdown` if members do not self-approve within a reasonable window.
2. `team_delete(teamRunId=<id>)`. If it refuses because a member worktree holds dirty or unintegrated work, report the kept worktree paths, SHAs, and reasons to the user as a blocker. Never force removal or discard member work without explicit user approval.
3. `team_list` to confirm no residual `refactor-squad` run.

An effective declaration stays on disk unchanged; an inline run leaves no declaration behind.

Append to the 6.6 summary a "Dispatch path" line and, when team path was used, team metrics (teamRunId, tasks created, verifier runs, team lifetime).

## MUST NOT (team mode)

- Lead never edits files directly: orchestrate only.
- Do not inline the Intent Card or verify-spec into task descriptions: rely on the broadcasts.
- Do not recreate the team mid-session.
- Do not run tests from Lead: the external verifier owns that lane.
- Do not put `oracle` / `librarian` / a deep lane into the team spec: oracle/librarian are team-ineligible, and a deep lane under category routing downcasts to the category worker. Use them via `task()` outside the team when needed.

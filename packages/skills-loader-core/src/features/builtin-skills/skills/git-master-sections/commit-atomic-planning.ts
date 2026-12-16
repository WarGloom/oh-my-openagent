export const GIT_MASTER_COMMIT_ATOMIC_PLANNING_SECTION = `## PHASE 3: Atomic Unit Planning (BLOCKING - MUST OUTPUT BEFORE PROCEEDING)

<atomic_planning>
**THIS PHASE HAS MANDATORY OUTPUT** - You MUST print the commit plan before moving to Phase 4.

### 3.0 Identify Behavior Units FIRST

List each distinct behavior the changes implement: a feature, a fix, a refactor, a config change, a doc update. Each behavior unit plus its relevant tests becomes one commit. File count is not a target: the number of commits equals the number of independently reversible behaviors.

### 3.1 Use Directories/Modules as a Split Hint

**RULE: Changes in different directories or modules are usually different behaviors. Confirm with the behavior test in 3.0 before you combine them.**

\`\`\`
Example: 8 changed files
  - app/[locale]/page.tsx                  (adds the hero section)
  - app/[locale]/layout.tsx                (adds the hero section)
  - messages/en.json                       (hero section strings)
  - messages/ko.json                       (hero section strings)
  - e2e/hero.spec.ts                       (tests the hero section)
  - components/demo/browser-frame.tsx      (demo frame refresh)
  - components/demo/shopify-full-site.tsx  (demo frame refresh)
  - components/pricing/pricing-table.tsx   (pricing rounding fix)

WRONG: 1 commit "Update landing page" (bundles three independent behaviors)
WRONG: 5 commits split only by directory (the hero strings and test land apart from the code that uses them)

CORRECT: Split by behavior:
  - Commit 1: page.tsx + layout.tsx + messages/* + e2e/hero.spec.ts (hero section + its strings + its test)
  - Commit 2: components/demo/* (demo frame refresh)
  - Commit 3: components/pricing/pricing-table.tsx (pricing fix)
  = 3 commits, one per reversible behavior
\`\`\`

### 3.2 Split by Concern Within a Module

**Within same directory, split by logical concern:**

\`\`\`
Example: components/demo/ has 4 files
  - browser-frame.tsx (UI frame)
  - shopify-full-site.tsx (specific demo)
  - review-dashboard.tsx (NEW - specific demo)
  - tone-settings.tsx (NEW - specific demo)

Option A: 1 commit if all four implement one behavior
Option B: 2 commits if they are independent behaviors
  - Commit: "Refresh demo frame" (browser-frame, shopify)
  - Commit: "Add review and tone demos" (review-dashboard, tone-settings)
\`\`\`

### 3.3 NEVER Do This (Anti-Pattern Examples)

\`\`\`
WRONG: "Refactor entire landing page" - 1 commit with several independent refactors
WRONG: "Update components and tests" - 1 commit mixing concerns
WRONG: "Big update" - Any commit that bundles unrelated changes

RIGHT: Each commit is one behavior, whatever its file count
RIGHT: Each commit message describes ONE specific change
RIGHT: A reviewer can understand each commit in 30 seconds
\`\`\`

### 3.4 Implementation + Test Pairing (MANDATORY)

\`\`\`
RULE: Test files MUST be in same commit as implementation

Test patterns to match:
- test_*.py <-> *.py
- *_test.py <-> *.py
- *.test.ts <-> *.ts
- *.spec.ts <-> *.ts
- __tests__/*.ts <-> *.ts
- tests/*.py <-> src/*.py
\`\`\`

### 3.5 MANDATORY JUSTIFICATION (Before Creating Commit Plan)

**NON-NEGOTIABLE: Before finalizing your commit plan, you MUST:**

\`\`\`
FOR EACH planned commit with 3+ files:
  1. List all files in this commit
  2. Write ONE sentence explaining why they MUST be together
  3. If you can't write that sentence -> SPLIT

TEMPLATE:
"Commit N contains [files] because [specific reason they are inseparable]."

VALID reasons:
  VALID: "implementation file + its direct test file"
  VALID: "type definition + the only file that uses it"
  VALID: "migration + model change (would break without both)"

INVALID reasons (MUST SPLIT instead):
  INVALID: "all related to feature X" (too vague)
  INVALID: "part of the same PR" (not a reason)
  INVALID: "they were changed together" (not a reason)
  INVALID: "makes sense to group" (not a reason)
\`\`\`

**OUTPUT THIS JUSTIFICATION in your analysis before executing commits.**

### 3.7 Dependency Ordering

\`\`\`
Level 0: Utilities, constants, type definitions
Level 1: Models, schemas, interfaces
Level 2: Services, business logic
Level 3: API endpoints, controllers
Level 4: Configuration, infrastructure

COMMIT ORDER: Level 0 -> Level 1 -> Level 2 -> Level 3 -> Level 4
\`\`\`

### 3.8 Create Commit Groups

For each logical feature/change:
\`\`\`yaml
- group_id: 1
  feature: "Add Shopify discount deletion"
  files:
    - errors/shopify_error.py
    - types/delete_input.py
    - mutations/update_contract.py
    - tests/test_update_contract.py
  dependency_level: 2
  target_commit: null | <existing-hash>  # null = new, hash = fixup
\`\`\`

### 3.9 MANDATORY OUTPUT (BLOCKING)

**You MUST output this block before proceeding to Phase 4. NO EXCEPTIONS.**

\`\`\`
COMMIT PLAN
===========
Files changed: N
Behavior units: K
Planned commits: K (one per behavior unit)

COMMIT 1: [message in detected style]
  - path/to/file1.py
  - path/to/file1_test.py
  Justification: implementation + its test

COMMIT 2: [message in detected style]
  - path/to/file2.py
  Justification: independent utility function

COMMIT 3: [message in detected style]
  - config/settings.py
  - config/constants.py
  Justification: tightly coupled config changes

Execution order: Commit 1 -> Commit 2 -> Commit 3
(follows dependency: Level 0 -> Level 1 -> Level 2 -> ...)
\`\`\`

**VALIDATION BEFORE EXECUTION:**
- Each commit implements exactly one behavior unit (justified when it has 3+ files)
- Each commit message matches detected STYLE + LANGUAGE
- Test files paired with implementation
- Unrelated changes are in different commits
- Every intermediate commit builds and passes its relevant tests

**IF ANY CHECK FAILS, DO NOT PROCEED. REPLAN.**
</atomic_planning>`

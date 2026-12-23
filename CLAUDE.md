# Repo Agent Context

This is the root routing contract for Claude Code, Codex, Gemini, and Pi. Load this before task-local artifacts.

## Workflow
- Multi-agent work follows the `repo-harness-issue-flow` skill (`~/.claude/skills/repo-harness-issue-flow/` or `~/.codex/skills/repo-harness-issue-flow/`): roles, claims, handoff, dispatch, acceptance and merge.
- `docs/architecture/archimap.html` is the single architecture entry when the architecture projection writes it. Change boundaries only through `repo-harness-architecture`; do not hand-write other architecture docs.
- Ask the user only for credentials, tokens and secrets; release and production operations; and deletion that git cannot restore. Git can revert everything else, so finish it without asking.
- One question is an exception: who uses this product. Before the first edit that changes or removes a stored data format, a published interface or behavior that existing users rely on, run `rh project-profile show`. It prints the rule for existing users, or the question to ask when `.ai/harness/policy.json#project_profile` has no answer. An edit that only adds something, a fix, a refactor, a test or a document does not need it.
- After the user agrees the plan, push, open the PR and squash-merge it into main when the required checks pass. A red check blocks the merge because a red main blocks every later PR. `publication.acceptance_merge` `off` in the policy on the PR base stops agent merges; a user's merge request still merges. In multi-seat work the skill defines who merges. An explicit no-merge instruction always wins.
- The diff's Review by risk tier (`rh docs show agentic-development-flow`) selects independent review; the skill defines the reviewers and their model families. Changing implementation and test assertions together does not raise the tier.
- Create task worktrees only at `/tmp/<repo>-wt-<slug>` (Windows: the OS temp directory) with `rh worktrees start --issue <number>`, or `git worktree add` with that path. Never create one beside the main checkout (`../`). Commit or push before a reboot or a tmp cleanup. Closeout and sweep remove only merged, clean and unowned worktrees; to keep one, give it an unmerged commit, keep it dirty, or mark or lock it.
- For non-trivial work, follow the global Progressive Due Diligence rule (P1 map, P2 trace, P3 decision) before design decisions or code edits.
- When `tasks/lessons.md` exists, read it at session start and apply its active lessons. Current repo state and evidence override a lesson. `rh docs show agentic-development-flow` gives the entry format for a new ledger.
- Ordinary tasks use the PR description: goal, scope, changes, verification, risk and rollback. No plan, contract, review, notes or approval artifact is mandatory. Record a one-time decision in the issue.
- Treat `interfaces/`, merged code and `docs/spec.md` as current system truth. Keep pre-implementation proposals, open approval items and rollout plans in the GitHub issue or an unmerged PR; `docs/adr/` holds only in-force `archcontext.adr/v1` decisions with no `status` or temporal rollout prose. In the same PR that overturns or revises an ADR, `git rm` the superseded file or replace the obsolete clauses in place (noting dropped choices briefly under `Retired Options`). When an ADR conflicts with `docs/spec.md` or live code, never blend both: raise a boundary question in `issue-flow`, or verify Git history and remove the stale ADR in the same change.
- Read the current request and repo-local agent context, work on a branch, make bounded commits, verify once, then report the PR outcome. Finish the main task first. Fix a small problem found on the way directly; for a large problem, open a GitHub issue before you work on it.
- GitHub operations (PRs, reviews, merges, labels, releases, comments) go only through the gh/git CLI or the GitHub API. Never use simulated browser clicks on github.com: the account can be banned.

## Code Optimization Principles
- Map entry points, sibling callers, and the authority that owns the invariant. Change the shared rule or primitive so every consumer inherits the fix.
- Probes, admission, retries, recovery, and cleanup reuse the primary path's builders, validators, and isolation boundaries.
- Keep one source of truth for each datum; other representations are deterministic projections with drift checks.
- Do not add steady-state compatibility code, dual authority, semantic fallbacks, aliases or shadow parsers; one-shot migrations fail closed and remove the retired path.
- Share components only for observed reuse or a cross-module invariant. Do not convert a single-package repository into a workspace without an independently meaningful consumer boundary.
- Prefer platform/standard-library features, then installed dependencies, and the smallest direct implementation; shrink obsolete code before adding layers.
- Preserve invariant, race-window, and failure-mode comments while the conditions they describe still apply.
- Never satisfy a requirement with a substitute that only looks compliant; say what cannot be done and flag the deviation in the PR.

## Testing
- Run required checks once on the stable change. Use the project's documented typecheck and affected tests for code. For prose only, check the changed documents. Keep all mandatory checks.
- Prefer a focused failing regression before a bug fix. For other work, select tests by observable risk and owning runtime boundary, including error and recovery paths.
- Use this project's test runner. Extend existing coverage before creating a new test file. Leave full suites to CI unless the project or task requires a local run.
- Report added test lines, added product lines and added test files in the PR as data; the report blocks no merge.
- Never modify or delete a test assertion to make a test pass; justify every necessary test change item by item in the PR.
- Report failed, timed-out, incomplete or omitted coverage explicitly; do not manufacture receipts.

## Writing
- Write human-facing documents in the language set by `.ai/harness/policy.json#documentation.language`; keep section headers, field keys and technical terms in English.
- Write output text in a plain technical style: short sentences, one idea per sentence, active voice. For `en`, follow ASD-STE100 Simplified Technical English. For `zh-CN`, write plain Chinese (简明中文) with the same rules and keep technical terms in English. For `follow-user`, use the user's language with the same rules.
- Prefer high information density: evidence first, mechanism and business effect second. Delete process commentary, repeated summaries and transitions that exist only for completeness.
- A conclusion must add a cause, mechanism, constraint, testable prediction or business effect.

## UI
- 「用 UI 说话」 (hard rule): a control is its icon, its name and its state.
- Do not add a description or help sentence under a row, section or dialog title. Do not add a page intro sentence, a disclaimer, or an "On: … / Off: …" explanation.
- Do not add a confirmation step that the user did not ask for.
- Do not show facts that the user does not act on (ids, paths, versions, revisions, hashes, raw error codes). Do not add a "Technical details" disclosure.
- Show meaning with grouping, alternating light and dark areas, icons and avatars.
- If a control needs a sentence before people understand it, redesign the control. Check each screen with all of its text covered.

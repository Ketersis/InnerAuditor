# Audit issues

Rules in `README.md`. Open: 1 (0 critical, 0 high, 1 medium, 0 low). Next id: **AU-37**.

## Open

### AU-07 · Codex quota checks can read a different provider from the audit · medium

`src/providers/codex.mjs:132`. Users with a configured custom provider can be blocked by the wrong quota data, and cost measurements are not tied to the audit's provider. Fix: Use the same isolated provider and authentication configuration for the quota probe and the audit. Reject quota responses that do not describe the provider the audit will use. [2026-12-14 Auditor · sol](2026-12-14-auditor-providers.md)

Checked 2026-12-14 by sonnet (medium): **unclear**. `src/providers/codex.mjs:132` The asymmetry is real. `runTask` passes `--ignore-user-config`, but `readQuota` spawns `app-server` with no such isolation, so user config such as a custom provider could apply to the quota probe. Whether `account/rateLimits/read` returns different data under a custom provider depends on Codex's internal behavior, which this repo doesn't show. That call normally reads account-level ChatGPT login limits. The likely failure is a null result, not wrong data, and I can't confirm the claimed blocking or mismatched cost data. Would rate it low.

## Accepted

## Rejected

- **AU-14 · Model text can hide later register entries in rendered Markdown.** Model fields are collapsed to one line before they reach the register (src/findings.mjs:111), so they can't open a heading or a fence. Rejected by Sonnet on verification, agreed in triage 2026-12-14.

- **AU-06 · Commit scans and Claude sweeps can start after checks use up the quota reserve.** Checks are local commands and use no model quota; the quota is read just before them. Rejected by Sonnet on verification, agreed in triage 2026-12-14.

- **AU-12 · A cut commit diff can clear coverage for changes the model did not see.** By design: coverage records that the file's current content was shown in full, the same rule as area audits. A cut diff is already called out in the scan's report. Triage 2026-12-14.

## Solved

- AU-36 · Commit reports distinguish dry runs, unmapped changes and touched areas whose file coverage stayed due (src/report.mjs, src/commit.mjs; commit reports distinguish diff-only coverage from a dry run).

- AU-35 · A configured Solved heading maps to the canonical solved outcome (src/register.mjs; custom solved headings count as solved).

- AU-34 · Init generates a fallback area for root and singleton code, or reports when no code is tracked (src/commands.mjs; init produces a loadable map for root and singleton code).

- AU-28 · Changed-line counts use NUL-delimited Git numstat paths (src/git.mjs; numstat counts files with Git-quoted paths).

- AU-27 · Root scans resolve a read-only empty tree for the repository's object format (src/git.mjs, src/commit.mjs; root commit scans use the repository object format).

- AU-26 · Brace alternatives compile with the same segment wildcard syntax as the rest of a glob (src/glob.mjs; wildcards work inside glob brace alternatives).

- AU-17 · Quote validation matches literal source first and tries stripping display numbering only as a fallback (src/findings.mjs; quote checking prefers literal source with a number and pipe).

- AU-16 · Closing an issue adjusts spacing only at its destination and preserves unrelated lines (src/register.mjs; closing one issue preserves blank lines elsewhere).

- AU-29 · Triage rejects --dry-run before taking the lock or editing the register (src/cli.mjs; triage rejects dry runs before editing the register).

- AU-22 · Commit scans honor aborts during final asynchronous validation before publishing (src/commit.mjs; a second Ctrl+C during final commit validation prevents publication).

- AU-11 · Publication carries forward the original coverage and register baselines and rechecks each destination before rename (src/save.mjs, src/util.mjs, src/coverage.mjs, src/audit.mjs, src/commit.mjs; publication preserves coverage edited during staging or replacement).

- AU-10 · Writer ownership is published atomically with a unique marker and dead claims can be reclaimed safely (src/control.mjs; interrupted lock acquisition and recovery can be retried).

- AU-02 · Claude requests use restricted mode and allow only built-in read tools (src/providers/claude.mjs). CLI help checked with Claude Code 2.1.332; live read confinement requires a real authenticated session.

- AU-01 · Windows Codex subprocesses use a validated absolute native executable outside the launch directory (src/providers/codex.mjs; Windows Codex discovery excludes the launch directory and relative PATH).

- AU-33 · Open and closed register IDs share a parser for configured prefixes and legacy IDs (src/register.mjs; closed register entries recognize configured numeric prefixes).

- AU-32 · Audit, commit and verification records carry a canonical checkout path that scopes status history (src/config.mjs, src/commands.mjs, src/audit.mjs, src/commit.mjs; status excludes same-name repositories and unattributed history).

- AU-31 · Register parsing and mutations agree on section and entry boundaries outside fences (src/register.mjs; closing an issue keeps fenced register examples together).

- AU-30 · Verification rechecks the source and rules supplied in the pack and keeps stale answers without recording a verdict (src/commands.mjs; verification preserves the answer and withholds stale verdicts).

- AU-25 · Parent lookup uses the empty tree only for a true root commit and reports a missing shallow parent (src/git.mjs; parent lookup refuses a shallow boundary).

- AU-24 · Rule sections use Markdown headings outside fenced examples, preserving the full section for reviews (src/pack.mjs, src/util.mjs; rule section boundaries ignore Markdown code fences).

- AU-23 · Commit scans retain Git deletions when the deleted path has an untracked working copy (src/commit.mjs; commit scans show a staged deletion even when a local copy remains).

- AU-21 · Both audit modes recheck the exact raw configuration parsed by loadApp (src/config.mjs, src/util.mjs, src/audit.mjs, src/commit.mjs; planning rechecks the exact configuration it parsed).

- AU-20 · Coverage and stale checks fingerprint working source and retain separate historical Git IDs (src/git.mjs, src/coverage.mjs, src/audit.mjs, src/commit.mjs, src/commands.mjs; Git clean filters do not hide changes to audited source).

- AU-19 · Commit scans recheck the tracked and changed paths alongside source hashes before the model call and publication (src/commit.mjs; a commit scan rejects a newly changed path during review).

- AU-18 · Sweeps prioritize complete deletion diffs and keep omitted removals due in coverage and reports (src/git.mjs, src/coverage.mjs, src/pack.mjs, src/audit.mjs, src/report.mjs; sweeps keep removals due until the full deletion diff fits).

- AU-15 · Accepted and rejected titles match repeat findings independently of rationale and trailing punctuation (src/register.mjs, src/findings.mjs; closed issue titles match independently of the closing rationale).

- AU-13 · Recovery returns after publishing a matching commit scan, keyed by range, options and source (src/commit.mjs, src/audit.mjs, src/save.mjs; resuming a matching commit scan publishes it once).

- AU-09 · Codex accepts a completed turn with valid output after a reconnect, and still rejects terminal failures (src/providers/codex.mjs; Codex accepts a completed turn after a reconnect notice).

- AU-08 · Quota floors use Codex window durations, including weekly-only responses (src/providers/codex.mjs; Codex quota windows are classified by duration).

- AU-04 · Windows Codex discovery skips npm shims and explains how to configure an executable (src/providers, src/audit.mjs, src/commit.mjs, src/commands.mjs; Codex discovery skips Windows npm shims).

- AU-05 · Claude quota probes and tasks verify the subscription login in a scrubbed environment (src/providers/claude.mjs; Claude checks subscription login with the scrubbed request environment).

- AU-03 · Timed-out and aborted commands stop their process tree and bound pipe waits (src/util.mjs; timed out and aborted processes release inherited output pipes).

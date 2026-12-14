# Code audits

Where every code audit of {{name}} (correctness, data safety, security, privacy, accessibility) and the issues it finds are kept:

| File | What it is |
| --- | --- |
| `issues.md` | **The register.** Every issue an audit found, open, accepted, rejected or solved, one entry each, with a stable id. The only place an issue's status lives. |
| `<yyyy-mm-dd>-<topic>.md` | **One report per audit**: what was checked, how, what held up, what was not covered, and the ids it raised. Written once, never edited after; later changes go in the register. The Auditor's are named `<date>-auditor-<area>.md`. |
| `auditor.json` | The areas, rules and checks the Auditor (InnerAuditor) works from. Edit it when a feature is added or moves. |
| `coverage.json`, `coverage.md` | Written by the Auditor: each area's last audited commit and model. Never edit by hand. |

## The register's rules

- **Ids** are `{{first}}`, `{{second}}`, … in the order found, never reused or renumbered. Ids from an older register keep their names. Commits and changelogs name the id.
- **Severity:** `critical` (user data lost or exposed to someone else now: fix before anything else), `high` (data loss, a leak between accounts or a broken core flow, with some precondition), `medium` (wrong results or a broken secondary flow in real use), `low` (polish, accessibility gaps with a workaround, hardening).
- **Status is the section:** `## Open` (an open entry may say `in progress` and name the session or branch); `## Accepted` (the owner decided to live with it, or it is by design: who, when, why, and the sign to watch for); `## Rejected` (reported, but not a defect: one line with the id, the title and why it holds, so no audit raises it again); `## Solved`.
- **An open entry holds:** where (paths and lines), the risk to the user in one or two sentences, the fix proposed, and the report it was found in.
- **Solving one:** move it to "Solved" in the same commit as the fix, cut to one line: id, what now holds, version or commit, how it was checked, and what is still unverified (phone, live provider, screen reader).
- Open entries are sorted by severity, then id. Solved ones newest first.
- Update the summary line at the top (open count by severity, next id) whenever the register changes.
- Never write a secret, a key or real user data into these files: name it.

## Running an audit

1. Read `issues.md` first: re-check the open entries, and don't re-report an open or accepted one (add to its entry instead).
2. Write the report `<date>-<topic>.md` (scope, method, findings by id, what checked out, not covered).
3. Add new issues to `issues.md` with new ids; mark the ones found fixed as solved.
4. Note any open critical or high issue wherever the app tracks its current state.

## With the Auditor

`audit . -m <model>` from the repo root reviews due files area by area and writes new issues and reports (see the InnerAuditor README). `audit status` shows what is left. Review held findings, decide issue status and handle step 4 yourself. Its findings are written short; the trace is in its report. A finding marked "likely" needs a failing test before it is fixed, and `audit verify . {{prefix}}xx -m <other service's model>` gets a second opinion on a serious one.

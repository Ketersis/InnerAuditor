# Code audits

Where every code audit of {{name}} (correctness, data safety, security, privacy, accessibility) and the issues it finds are kept:

| File | What it is |
| --- | --- |
| `issues/<id>.md` | **The register: one file per issue**, open, accepted, rejected or solved, named after its stable id. The only place an issue's status lives. |
| `issues.md` | **The index**, generated from `issues/` by the Auditor: counts, the next id, one line per open, accepted and rejected issue. Solved ones aren't listed. Never edit it by hand. |
| `<yyyy-mm-dd>-<topic>.md` | **One report per audit**: what was checked, how, what held up, what was not covered, and the ids it raised. Written once, never edited after; later changes go in the issue's file. The Auditor's are named `<date>-auditor-<area>.md`. |
| `auditor.json` | The areas, rules and checks the Auditor (InnerAuditor) works from. Edit it when a feature is added or moves. |
| `coverage.json`, `coverage.md` | Written by the Auditor: each area's last audited commit and model. Never edit by hand. |

## Finding an issue

- **What's open:** read `issues.md`. It stays small however many issues are solved.
- **One issue:** open `issues/{{first}}.md`.
- **Anything else:** search `issues/`, never read the folder whole: by a file path, a word, or a field (`status: accepted`, `severity: high`). Before changing code an issue was about, search for its path: a solved issue often explains why the code is the way it is.

## The register's rules

- **Ids** are `{{first}}`, `{{second}}`, … in the order found, never reused or renumbered: an issue's file is never deleted. Ids from an older register keep their names. Commits and changelogs name the id.
- **Severity:** `critical` (user data lost or exposed to someone else now: fix before anything else), `high` (data loss, a leak between accounts or a broken core flow, with some precondition), `medium` (wrong results or a broken secondary flow in real use), `low` (polish, accessibility gaps with a workaround, hardening).
- **An issue file** starts with a header (`id`, `title`, `severity`, `status`: open, accepted, rejected or solved, `found`, and `closed` once it isn't open), then where (paths and lines), the risk to the user in one or two sentences, the fix proposed, and the report it was found in. An open one may say `in progress` and name the session or branch.
- **Closing one** keeps its details and adds a closing section, in the same commit as the fix or the decision:
  - `audit solve . <id> "<what holds now, version or commit, how it was checked, what is still unverified>"`;
  - `audit accept . <id> "<who, when, why, and the sign to watch for>"` for a trade-off or something by design;
  - `audit reject . <id> "<why it is not a defect>"`, or "Duplicate of X", so no audit raises it again.
- Write the closing line as fully as it needs to be: nothing reads a closed issue unless it searches for it.
- **Never edit a header or the index by hand.** After a hand edit anyway, `audit index .` rebuilds the index; `audit index . --check` says whether it is current.
- Never write a secret, a key or real user data into these files: name it.

## Running an audit

1. Read `issues.md` first: re-check the open issues, and don't re-report one (add to its file instead).
2. Write the report `<date>-<topic>.md` (scope, method, findings by id, what checked out, not covered).
3. Add each new issue with `audit add . <severity> "<title>" "<details>"` (the next id, its file, the index); close the ones found fixed with `audit solve`.
4. Note any open critical or high issue wherever the app tracks its current state.

## With the Auditor

`audit . -m <model>` from the repo root reviews due files area by area and writes new issues and reports (see the InnerAuditor README). `audit status` shows what is left. Review held findings, decide issue status and handle step 4 yourself. The model is given the open issues and the accepted and rejected ones that concern the area it reviews, never the solved ones. Its findings are written short; the trace is in its report. A finding marked "likely" needs a failing test before it is fixed, and `audit verify . {{prefix}}xx -m <other service's model>` gets a second opinion on a serious one.

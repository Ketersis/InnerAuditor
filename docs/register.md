# The issue register: one file per issue

How every app keeps the issues its audits find, why it is built this way, and how to move an app onto it. Decided 2026-12-18; Áncoras was the first app converted.

## The layout

```
docs/audits/
  README.md                 the app's rules for audits and the register
  issues.md                 the index, generated: never edited by hand
  issues/A-001.md           one file per issue, named after its id
  issues/A-002.md
  <date>-<topic>.md         one report per audit, never edited afterwards
  auditor.json, coverage.*  the Auditor's map and record
```

**An issue file** is a short header and the text:

```md
---
id: A-153
title: Dropping a category traps new áncoras
severity: medium
status: solved
found: 2026-12-18
closed: 2026-12-18
---

Where (`path:line`), who is hurt and how, the fix proposed, the report it was found in.

## Solved · 2026-12-18

What holds now, the version or migration, how it was checked, what is still unverified.
```

- `status` is `open`, `accepted`, `rejected` or `solved`. The closing section's heading matches it: `## Solved`, `## Accepted` (who decided, when, why, the sign to watch for) or `## Rejected` (why it is not a defect, or which issue it duplicates).
- Closing an issue keeps its details. Nothing reads a closed issue unless it searches for it, so its length costs nothing: write it in full.
- `severity` is one of the app's severities (`critical`, `high`, `medium`, `low` by default).

**The index** (`issues.md`) holds the counts, the next id, and one line per open, accepted and rejected issue, linking its file. Solved issues aren't listed. The Auditor rewrites it every time an issue is added or changes status.

## Why

Agents read what they open whole, and every token they read stays in their context. A single register file grows with every issue ever found, so every session that touches it pays for the whole history, and trimming it loses the reasons behind old fixes. The published practice for agent context converges on one answer: keep small handles (ids, paths) in view and fetch the one item needed when it is needed. Architecture decision records and the issue trackers built for coding agents (tisket, git-issues, Beads and others) all keep one record per item, with status as a field and a generated index.

What this gives:

- **Flat cost.** An agent reads the index (open work only) and the one file it needs. A register 100 times bigger costs the same to use; only the folder grows.
- **Nothing is lost or trimmed.** Every issue keeps its full details and closing note forever; git keeps each file's history.
- **No collisions.** Closing an issue edits one small file and the index. Two sessions closing different issues never touch the same text in an issue file; if they both rewrite the index, `audit index` rebuilds it.
- **The model sees only what matters.** An audit call gets the open issues (so it doesn't repeat them) and the accepted and rejected ones that name a file in the area under review, or name no file at all. Solved issues never go to the model.
- **The index is an alarm.** It only grows with open work, so a size cap on it (for example in a docs check) warns that too much is open, not that history piled up.

## How agents use it

Put this in the app's `docs/audits/README.md` and a line in `AGENTS.md`:

- **What's open:** read `docs/audits/issues.md`.
- **One issue:** open `docs/audits/issues/<id>.md`.
- **Anything else:** search `docs/audits/issues/`, never read the folder whole. Search by a file path, a word, or a field (`status: accepted`, `severity: high`). Before changing code that an issue was about, search for its path: a solved issue often explains why the code is the way it is.
- **Changing status:** only through the commands below, in the same commit as the fix or the decision. Never edit a header or the index by hand.

## The commands

`audit` is `node <path-to-Auditor>/audit.mjs`, run from the app's root.

| Command | What it does |
| --- | --- |
| `audit add . <severity> "<title>" "<details>"` | A new open issue from a manual audit, with the next id. |
| `audit solve . <id> "<line>"` | Marks it solved, dates it, adds the closing section, updates the index. |
| `audit accept . <id> "<line>"` / `audit reject . <id> "<line>"` | The same for an accepted risk or a rejected finding. |
| `audit verify . <id> -m <model>` | A second model re-checks an open issue; its verdict is added to the file. |
| `audit index .` | Rebuilds the index from the files (after a hand edit). `--check` exits 1 if the index is stale: use it in a docs or CI check. |
| `audit convert .` | Moves an app from the old single-file register (below). |

Area audits and commit scans write new issues as files themselves.

## Moving an app onto it

Once per app, in a working session. It costs no model quota.

1. **Update the Auditor** in the app's machine (`git pull` in the Auditor repo). Commands on an unconverted app stop with "the old single-file register. Split it…".
2. **Check the old register.** Every id needs one entry. The converter stops when an id has two (for example still under Open while a Solved line says it was fixed): read the code or migration, keep the true one, delete the stale one. Áncoras had two such ids (A-120, A-121: fixed by a migration, never moved out of Open).
3. **Bring back what was cut, if anything.** If Solved lines were shortened in a recent commit, restore the longer text from git into the old file first (the converter takes whatever the file says now).
4. **Dry run:** `audit convert . --dry-run` prints the counts and how many closed issues get their full details back from git. The converter walks the old file's git history and, for each closed issue, takes the newest version of its full entry (`### ID · Title · severity` and its text) as the issue's details; the old one-line note becomes its closing section. Issues that were only ever one line keep that line; their details are in the reports they link.
5. **Convert:** `audit convert .`. It writes `issues/<id>.md` for every entry, keeps ids (also older ones like `B1`, `K-sync5`), rewrites relative links so they work from the folder, carries reference-style link definitions into the files that use them, splits a line that closed several ids (`- A-120, A-121 · …`) into one file each, and replaces `issues.md` with the index. Git keeps the old file.
6. **Read a sample:** the index, two or three solved files (one with recovered details, one without) and an accepted one.
7. **Update the app's docs:**
   - `docs/audits/README.md`: the layout and rules above (start from the Auditor's `templates/audits-README.md` and keep the app's own severity definitions and extra rules);
   - `AGENTS.md` (or the app's agent instructions): the `docs/audits/` line says to read the index, search the folder, never read it whole, and close issues with `audit solve`;
   - `auditor.json`: `"register": { "path": "docs/audits/issues.md", "dir": "docs/audits/issues", … }`; the old `…Heading` settings are only read by `convert` and can go;
   - any docs check: cap the index, not the folder;
   - skills or close checklists that said "move it to Solved" or "trim the register".
8. **Check:** `audit index . --check` and `audit status .` both run clean.
9. **Commit** the folder, the index and the doc changes in one commit, separate from other work: `Audit register: one file per issue`.

## A new app

`audit init` writes `auditor.json` (with `register.dir`), the README from `templates/audits-README.md` and an empty index. Issues arrive as files from the first audit.

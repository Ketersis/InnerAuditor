# The audit system

How an app gets audited, from its first day to every release. This is the system we use. `README.md` covers the commands, `LEARNINGS.md` what real runs taught us.

## What it is for

You run the Auditor by hand to catch defects before release, leaving evidence in the app's register, a record of what was supplied, and a next step within your quota.

**What to check before calling a sweep complete**

1. Every shipped file has an owner or a deliberate exclusion. Resolve map warnings, legacy gaps and pending files.
2. Incremental passes send only due source. Use a full review on purpose.
3. A verified quote establishes the location. Triage decides whether the failure is real. Review held items in each report.
4. Check the measured range and the floor. A single call can exceed its estimate.
5. Resume with the same Auditor and runs folder. Check status after any interruption.

## The parts

| Part | Where | What it holds |
| --- | --- | --- |
| The map | `docs/audits/auditor.json` → `areas`, in the app | Each feature as globs, with its risk, notes and focus |
| Coverage | `docs/audits/coverage.json` (+ `coverage.md`), in the app | Per area: when, which commit, model, findings, report, and **per file** the content audited and whether it was shown in full |
| The register | `docs/audits/issues/<id>.md`, in the app, with the generated index `issues.md` | One file per issue; status open, accepted, rejected or solved; ids are never reused ([docs/register.md](docs/register.md)) |
| Reports | `docs/audits/<date>-auditor-<area>.md`, in the app | What one area's audit checked, found, dropped and cost |
| Run log | `runs/runs.jsonl`, in the Auditor | Every area call: tokens, quota, tool steps, message size, ids raised |
| Work files | `runs/<app>/<date>-<area>-<uuid>/`, in the Auditor | The message sent, the answer, the model's tool steps |

## How an area is tracked

An area's record keeps a fingerprint of the working source, the Git blob ID for matching history, and whether the source was supplied in full, deferred or unknown. Older file records that have only a Git blob ID stay current only if it also matches the working source fingerprint.

| The file now | Status | What the model gets |
| --- | --- | --- |
| Same content as audited | current | Nothing |
| Content changed | changed | Current file and, when reliable and affordable, a diff |
| In the area, but not in its record (a new file, or the map grew) | changed | The file in full, labelled "new to this area" |
| Only listed last time | pending | Due without any further edit. Supply it on a later pass |
| Removed or renamed | changed | A complete deletion diff when available and within budget. The removal stays due otherwise. A new name also gets a full read |
| Old record with only a commit | legacy | Compare the old tree for changes. Use the old map if present. Delivery is unknown |
| Area has no record at all | never | The whole area |

Why per file rather than one commit per area:

- **The map can change.** A file moved into an area, or an old file newly matched by a glob, would never be audited under a commit-only record, because it has no diff. Now it shows up as new to the area.
- **Uncommitted edits.** The model reads the working tree. The source fingerprint reflects the text the model saw, even when Git clean filters change the stored blob.
- **Oversized areas** get one pass per launch. Continue without `--full`. Raise the configured limits, split the source or deliberately exclude a blocked file. A blocked file alone never triggers a call.
- **Legacy records** keep unknown files marked as such even after an incremental pass. Check the old report and map before choosing `-a <id> --full`.
- **Deletions** are visible while the area still exists. Check removals before retiring an area. Stage new files before a run. A new path has no audit history.
- **Rewritten history** no longer forces a full re-audit, since blobs don't depend on commits.

Ordering: areas never audited come first (high, medium, low risk), then changed areas by lines changed × risk weight (high 3, medium 2, low 1).

## The map

- **Made once at onboarding, then kept.** Coverage is keyed by area id: renaming an area or rebuilding the map throws its history away. Never regenerate the map.
- **A good area** is one feature, 20–60 files, up to about 120k characters (one message). Its risk is the worst a bug there can do: high means user data, accounts, privacy or money.
- **Maintained in the same commit as the code.** A change that adds or moves a feature's files updates the areas (the rule is in each app's AGENTS.md).

### The map check (automatic: in `audit status` and at the start of every run)

| It reports | Meaning | Do |
| --- | --- | --- |
| Code file in no area `→ likely X` | New file in a folder area X already covers | Add it to X's paths |
| Code file in no area `→ new folder` | A new feature | Add an area |
| Area matches no file | The feature moved or was removed | Fix its paths, or remove the area |
| A path matches nothing | A renamed file | Fix the path |
| File in more than one area | It's paid for twice | Exclude it from one, unless deliberate |
| Area over the message budget | Some files are only listed | Split it, unless the excess is data or text |

**No `audit map --apply`.** Its only safe automatic fix would be to add an orphan file to the area that already covers its folder. That's a one-line edit, and it's the part where judgement matters (is this file really that feature? is it high risk?). The check prints the suggestion; whoever runs the session applies it. Since per-file tracking, a file added to an area later is audited at that area's next run, so a late map fix loses nothing.

## Onboarding: once per app

Done in a working session. No audit quota is spent until step 6.

1. `audit init <app>` drafts `docs/audits/auditor.json` from the folders, and writes the register's `README.md` and an empty index `issues.md`; issues go in `docs/audits/issues/`.
2. **Draw the map by feature** from the app's docs and folder sizes: risk, notes, focus. Done when `audit status` shows a clean map.
3. **Rules:** `rules` points to the doc sections a reviewer must respect (e.g. `AGENTS.md#App rules`). Add `checks` (type check, lint, tests) that run once per eligible session.
4. **Convert the existing register**, if the app has one: an old single-file `issues.md` with `audit convert <app>`; issues tracked elsewhere become files in `docs/audits/issues/` with their ids, then `audit index`. Old files are frozen as dated reports and references repointed. Steps in [docs/register.md](docs/register.md#moving-an-app-onto-it).
5. Add the map rule to the app's AGENTS.md. **Commit the setup** in the app's repo.
6. **Baseline sweep:** `audit <app> -m sol -e medium`, run again across 5-hour windows until every area is current and the map and held items have been reviewed.

## An audit session (launched by hand)

When a release is closed or a batch of work has landed. Each session has three parts: run, triage, commit.

**After the baseline sweep, start with a commit scan:** `audit commit <app> <last release>.. -m sol -e medium` reviews the release's change in one call, and records what it showed in its areas. Then `audit status` shows what's still due (files seen as diff only, areas never audited); run the area audit for those only.

1. **`audit status <app>`** shows:
   - the map check (fix what it reports first);
   - which areas are due and why;
   - quota left;
   - cost per area and tool steps;
   - where earlier findings went.
2. Resolve any interrupted save first with a normal audit. The tool checks the floor before checks. A protected window with no reading stops the run. A dry run skips checks and app writes but can still cost quota.
   **`audit <app> -m sol -e medium`** runs the due areas in order and stops at the quota floor (`--keep 30`, `--keep-week 20` by default). Lower the floor (e.g. `--keep 15`) when the window would reset unused anyway. `audit stop` or Ctrl+C finishes the current area and saves it.
3. **Triage** each new id, note and held finding in the session. Check the traces against the code. A verified location can still support a wrong conclusion. Recover distinct defects from held items using the existing register rules.

   | Verdict | Do |
   | --- | --- |
   | Real defect | Leave it in Open. A "likely" one needs a failing test before a fix |
   | Real, but an accepted trade-off or by design | `audit accept <app> <id> "<who, when, why>"` |
   | Not a defect (the model misread) | `audit reject <app> <id> "<why>"`. The model sees the decision. Check for repeats in different words |
   | Same as an existing issue | Move its text into the older issue's file as a note; `audit reject <app> <id> "Duplicate of X."` |
   | Critical or high, and you're unsure | `audit verify <app> <id> -m <model>`. A second opinion from another service when quota allows. An unsupported verdict becomes unclear. Move the issue yourself after deciding |

4. **Commit** the register (issue files and index), reports and coverage in the app's repo, in one commit `Audit: <areas>` (or `Audit: commit scan <range>`), separate from fixes.

There is no scheduler and no automatic trigger. A session starts when you ask for one.

### Interrupted work

A failed call leaves its area due. Check the saved answer and retry. If the process stops during publication, the next normal audit replays the pending files and log before planning. It checks what has already been written and stops on a conflict. Preserve any manual edits, compare them with the pending file named in the error, and reconcile before retrying. Never delete a pending file as a shortcut. A crash before the pending file exists may cost another call.

## Fix sessions (in the app's repo)

- Fix by id, highest severity first. A fix closes its issue **in the same commit** with `audit solve <app> <id> "<line>"`: what holds now, the files, how it was checked, and what's still unverified. Write it in full: closed issues are read only when searched for.
- Work on one branch per round, one commit per fix or small group of fixes, staging files by name. Run the app's own checks (type check, lint, its regression suite) after each batch.
- What can't be fixed in the round falls into three kinds; say which in the hand-off: needs a device or development build, needs the backend, or needs the owner's wording or decision.
- Fixes touching sign-in, sync, purchases or secrets get a security review before merging (the workspace rule).
- Nothing to tell the Auditor: the changed files are due at the next run, which checks the fix.

## Before a major release

Diff-only runs see changes, not old code that now means something different around them.

1. **Full re-audit of the high-risk areas:** `audit <app> -m sol -e medium -a <ids> --full`.
2. **No open critical or high issue**, or each one has a written decision.
3. **Device and preview-build checks** from the app's `open-items.md`. No model replaces them.

## Who does what

| Step | Automated | The operator (Claude in this folder, or you) |
| --- | --- | --- |
| Order, scope per file, quota floor, resume | ✓ | |
| Map check | ✓ | Applying what it reports |
| Ids, summary line, reports, coverage, run log | ✓ | |
| Quote check and exact duplicate checks | ✓ | |
| Showing open, accepted and rejected issues to the model | ✓ | |
| Onboarding map and register conversion | draft only (`init`) | ✓ once per app |
| Triage: open, accepted, rejected, verify | | ✓ every session |
| Committing audit results | | ✓ |
| Learning: cost, outcomes, what the prompt misses → `LEARNINGS.md` | numbers in `status` | ✓ |
| Fixes | | ✓ in the app's own sessions |

## Design decisions

- **Areas, and commit scans between them.** A sweep audits each area with the code around its changes. After a release, a commit scan reviews the change once instead of once per area, and records the files it showed in their areas as reviewed `via: commit`. Both see the net change: code introduced and removed between runs is outside the review. A commit scan doesn't re-read old code the change makes wrong elsewhere in an area, so `--full` on the high-risk areas stays part of a major release.
- **One area at a time, at most one audit call per area per launch.** Parallel agents would multiply the fixed cost of each call, which is most of the cost (see `LEARNINGS.md`), and race on the register.
- **The model gets one message with the code already in it.** Every tool step resends the whole conversation, so steps are what cost. Showing the code up front saves the steps spent reading it.
- **Quote check rather than a second model.** It is free and catches invented quotations. A second model (`verify`) is kept for serious findings only.
- **The model sees the register, as much of it as matters.** Open issues so it doesn't report duplicates (it adds to them instead), Accepted so it leaves trade-offs alone, Rejected so its past mistakes don't come back. Accepted and rejected issues that name files go only to the areas holding those files; solved issues never go. Each call's context stays flat however big the register grows.
- **Launched by hand.** Quota is shared with other work, and triage needs a person or a working session.

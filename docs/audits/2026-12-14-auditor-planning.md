# Planning, packing and commit scans · audit · 2026-12-14

Audited by the Auditor with **sol · medium** at `655885bd` (Audit the Auditor: config and empty register). Scope: the whole area: 5 file(s). Risk: medium.

I audited area selection, glob matching, Git queries, and prompt packing for sweeps and commit scans. I traced what each run gives the model through stale-state checks, coverage updates, and publication, and compared those paths with the documented audit rules.

## Findings

### AU-18 · A sweep clears removal coverage even when it omits the deletion diff · medium

`src/pack.mjs:125`

```
let diffText = budget && diffFiles.length ? await git.diff(cfg.app, last.commit, diffFiles) : '';
```

Delete a previously reviewed file while changing another file whose numbered source fills the budget. The pack includes the removed path by name but none of its deleted code. On success, audit.mjs publishes a fileRecord built only from current files, so the next sweep no longer sees that removal as due. This is the sweep path, not the commit-scan coverage path in AU-12.

**Impact.** A sweep can permanently mark a deletion reviewed without giving the model the change it needed to assess.

**Fix.** Prioritize deletion diffs and track which removals were shown in full. Keep the prior coverage entry for any removal whose diff was omitted or cut.

### AU-19 · Commit scans accept changes that appear outside the original file list · medium

`src/commit.mjs:156`

```
const same = async () => readText(cfg.configPath) === configText && readText(coveragePath) === coverageText &&
    await git.head(cfg.app) === head && sameBlobs(await git.blobs(cfg.app, scanned), blobs);
```

Start a scan whose only changed file is A. During checks or the model call, edit an initially unchanged tracked file B without committing. HEAD and A's blob stay the same, so both validation calls pass. The pack uses the original path list, and the scan succeeds without reviewing B. The same check also fails to notice when a path originally planned as removed is restored.

**Impact.** An operator can get a successful report for the checkout even though the scan missed part of its net change.

**Fix.** Recompute the tracked and changed path sets before the model call and before publication, and compare them with the planned paths and removal states as well as the content fingerprints.

### AU-20 · Git clean filters can hide source changes from coverage and stale checks · medium

`src/git.mjs:71`

```
const r = await run('git', ['-C', app, 'hash-object', '--stdin-paths'], { input: chunk.join('\n') + '\n' });
```

With a Git clean filter that maps two different working-tree texts to the same stored representation, hash-object without --no-filters returns the same ID for both texts. Coverage planning and stale-state checks compare those IDs, but sourceBlock reads the unfiltered disk text. A file whose visible text changes can stay current, and a change to that text during a model call can pass revalidation.

**Impact.** Auditors using clean filters can skip source that changed or save a review against content the model did not see.

**Fix.** Fingerprint the text actually shown to the model for coverage and revalidation. Keep a separate Git blob ID for matching historical trees, and migrate existing coverage records explicitly.

### AU-21 · The config recheck can validate a different version from the one used to plan · medium

`src/commit.mjs:99`

```
const configText = readText(cfg.configPath);
```

commitScan loads and parses cfg before runScan awaits Git commands. If the owner edits an area's path mapping during that interval, configText captures the new file while planScan still uses the old cfg. The recheck then accepts the new file as unchanged and publishes a scan planned under the old mapping. The sweep has the same split around its initial tracked-file lookup.

**Impact.** An edit at startup can leave the audit reviewing and recording coverage under a mapping the owner has already replaced.

**Fix.** Capture the raw config text in loadApp and parse that exact snapshot. Use it as the comparison baseline for both audit modes.

### AU-22 · A second Ctrl+C can still publish a commit scan · medium

`src/commit.mjs:196`

```
else if (readText(appPath(cfg, cfg.register.path)) !== registerText || !(await same())) {
```

After the model returns, the scan checks control.aborted and then awaits same(), which runs Git commands. If the second Ctrl+C arrives during that await and the snapshot still matches, the signal sets control.aborted but the successful result continues to publish. The sweep rechecks the abort flag after its equivalent await; the commit scan does not.

**Impact.** The operator can be told that nothing will be saved while the scan still writes its report, coverage, and any register changes.

**Fix.** Recheck control.aborted after final asynchronous validation and return the aborted result before publication.

### AU-23 · Commit scans skip staged removals when a local copy remains · medium

`src/commit.mjs:78`

```
if (removed && existsSync(appPath(cfg, path))) continue; // untracked now: not part of the app's history
```

Remove a previously committed source file from the index while keeping its local copy. Git reports the deletion against the base revision, and trackedFiles no longer contains the path. The existence check then drops that deletion from the plan. If it was the only change, the scan returns 'Nothing to review'.

**Impact.** A release audit can miss code being removed from the shipped tree and never check its remaining callers.

**Fix.** Distinguish a deletion of a base-tree path from an unrelated untracked file using Git state, not filesystem existence.

### AU-24 · A code example can silently truncate the app rules sent to the model · medium

`src/pack.mjs:31`

```
while (end < lines.length && !(/^#{1,6}\s/.test(lines[end]) && lines[end].match(/^#+/)[0].length <= level)) end++;
```

Select a Markdown rule section by heading. If the section includes a fenced shell example with a line such as `# Check the result`, the section reader treats that comment as a level-one Markdown heading and stops there. Rules below the example are silently omitted from the pack.

**Impact.** Both sweep and commit audits can overlook violations because part of a configured rule section never reaches the model.

**Fix.** Recognize headings only outside fenced code blocks, or use a Markdown parser to identify section boundaries.

### AU-25 · A scan at a shallow-history boundary reviews the whole tree as new · medium

`src/git.mjs:115`

```
return (await resolveCommit(app, sha + '^')) ?? EMPTY_TREE;
```

Run the default commit scan in a depth-one checkout whose HEAD is not a root commit. Git cannot resolve HEAD's parent in that checkout, and parentOf substitutes the empty tree. The scan then treats all eligible files as additions instead of reviewing the latest commit against its parent.

**Impact.** The operator can spend quota reviewing unrelated code and miss the intended commit in a much larger, possibly truncated diff.

**Fix.** Use the empty tree only when the commit object has no parent. If a parent is recorded but unavailable, ask the operator to deepen the checkout.

### AU-26 · A glob with wildcards inside brace alternatives can crash planning · low

`src/glob.mjs:20`

```
re += '(?:' + glob.slice(i + 1, end).split(',').map(escape).join('|') + ')';
```

With an area path such as `src/{*.js,*.ts}`, brace parsing bypasses the wildcard parser and escape leaves each `*` as a regex operator. The generated group starts with a bare `*`, so RegExp construction throws when the map is used.

**Impact.** Combining the documented brace and wildcard syntax can stop audit planning until the owner splits the pattern into separate entries.

**Fix.** Compile each brace alternative using the same wildcard rules as the rest of the glob, and validate patterns when loading the map.

### AU-27 · Root commit scans fail in SHA-256 repositories · low

`src/git.mjs:111`

```
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
```

Resolve a true root commit in a SHA-256 repository. parentOf returns the SHA-1 empty-tree ID, and changedPaths passes it to Git as the base. That ID does not identify the empty tree in the repository's object format, so planning fails before the model is called.

**Impact.** Owners of SHA-256 repositories cannot use commit scans for a range starting at the root commit.

**Fix.** Resolve the empty-tree ID for the repository's object format and keep the root-range marker separate from any particular hash.

### AU-28 · Git-quoted filenames get the wrong change count · low

`src/git.mjs:43`

```
const r = await git(app, ['diff', '--numstat', '--no-renames', from, '--', ...chunk]);
```

On a filesystem that allows tabs in names, change a tracked file whose name contains a tab. Git quotes and escapes that name in line-delimited numstat output even with core.quotepath disabled. changedLines stores the quoted spelling, but callers look it up by the literal path. A commit scan gets zero changed lines, and a sweep can substitute the entire file's line count.

**Impact.** Files and areas can be prioritized incorrectly, including which files fit in a commit pack.

**Fix.** Use NUL-delimited numstat output with `-z` and parse the two count fields separately from the raw path.

## What checked out

- User-supplied revisions pass through rev-parse with --end-of-options before downstream Git calls; file-limited diff and tree queries use literal pathspecs.
- A present file deferred by a sweep stays due unless the same blob already had coverage; a commit scan records present files only when it inlines them.
- Commit scans leave first-time and legacy-only areas due for a full area audit.
- Sweep source budgeting counts the actual numbered blocks and their separators, and blocked files are not counted as inlined.
- A sweep rechecks the area's tracked membership and blob IDs before calling the model and again before saving a successful answer.

## Not covered

- I did not run live provider calls or reproduce signal and concurrent-edit timing; those paths were traced in code.
- I did not create fixture repositories for the Git edge cases because the workspace was read-only.

## Automatic checks

- Tests: passed

## Run

- Model: sol · effort medium · 2m 44s · tokens in 283k (cached 242k), out 10k · 7 tool steps
- Given in full: 5 files; deferred: 0
- Quota used: 3% of the 5-hour window, 0% of the week

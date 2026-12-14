# Register, coverage and safe saving · audit · 2026-12-14

Audited by the Auditor with **sol · medium** at `655885bd` (Audit the Auditor: config and empty register). Scope: the whole area: 6 file(s). Risk: high.

I reviewed the six supplied modules and followed their callers through audit, commit scan, verification, and register editing. I traced how model output and coverage become staged writes, and checked how those writes behave after interruption or a concurrent edit.

## Findings

### AU-10 · An interrupted lock acquisition can block all later runs · high

`src/control.mjs:83`

```
const guard = file + '.recover';
    try {
      writeFileSync(guard, owner, { flag: 'wx' });
```

A run finds a dead owner and creates the recovery guard. If it is killed before removing the old active file, the next run recognizes the same dead owner but cannot create the existing guard. Nothing checks or reclaims the guard's owner. The initial lock has a similar interruption window: if the process dies after creating active.json but before writing valid JSON, later runs treat the parse failure as a live lock.

**Impact.** All commands that need the shared runs lock remain blocked until an operator manually removes the stale lock artifacts.

**Fix.** Use a lock primitive that releases ownership when the process exits, or make both acquisition and stale-lock recovery tolerate interruption without allowing two owners.

### AU-11 · Publishing can overwrite a newer coverage edit · high

`src/save.mjs:21`

```
const files = outputs.map(([path, content]) => ({
    path: relative(cfg.app, path), before: digest(JSON.stringify(readText(path) ?? null)), content,
  }));
```

The audit and commit callers compare coverage.json with the planning snapshot, then await Git checks before publishing. If an operator saves a coverage edit during those checks, publish builds replacement coverage from the old in-memory state but hashes the newly edited file as its expected baseline. Recovery sees that baseline and overwrites the edit instead of reporting a conflict.

**Impact.** An operator can lose uncommitted coverage updates even though the save reports success.

**Fix.** Carry the exact snapshots used to compute the outputs into the transaction as its expected baselines. Do not refresh those baselines at publication time, and check each destination again before replacing it.

### AU-12 · A cut commit diff can clear coverage for changes the model did not see · medium

`src/coverage.mjs:243`

```
} else if (shown.has(f.path)) {
        files[f.path] = { blob: blobs.get(f.path), shown: true, via: 'commit' };
```

In an area with existing coverage, a commit can delete a block from a file whose current version still fits in the prompt. The diff can be cut before the deletion hunk, which the prompt explicitly says puts the change outside the review. The current file does not show the deleted block, but scanRecords still marks its new blob reviewed. The next normal area audit sees the matching blob and does not queue the file.

**Impact.** Operators can miss removed behavior and its effects while coverage says the file has already been reviewed.

**Fix.** Track which files had their complete change included in the diff. Advance commit coverage only when both the full current source and the complete change for that file were supplied.

### AU-13 · Resuming an interrupted commit scan can publish the same scan twice · medium

`src/commit.mjs:36`

```
const recovered = recover(cfg);
    if (recovered) say('Recovered the interrupted save (' + recovered + ') without another model call.');
    return await runScan(cfg, model, rev, opts, activity, control);
```

A commit scan is interrupted after staging its completed answer. The operator retries the same range with an unchanged checkout. Recovery publishes the original report and coverage, then the command unconditionally runs the same scan again. If quota permits, it calls the model and publishes a second report and scan-history entry.

**Impact.** Retrying a completed scan consumes quota again and leaves two reports for the same requested review.

**Fix.** Persist the scan identity with the staged save and return after recovering a transaction that matches the requested range and source state. Continue only when the new invocation requests different work.

### AU-14 · Model text can hide later register entries in rendered Markdown · medium

`src/register.mjs:164`

```
const block = [`${level} ${id} · ${f.title.replace(/[\r\n]+/g, ' ')} · ${f.severity}`, '', ...f.body.trim().split(/\r?\n/), ''];
```

A finding has a valid source quote and a nonempty title, but its impact or fix contains an unclosed HTML comment. Finding review only flattens newlines in those fields, and registerBody embeds them as raw Markdown. The resulting comment can hide subsequent entries and section headings in the rendered register even though the line-based parser still counts them.

**Impact.** People triaging the rendered register can miss open issues or entire sections that still exist on disk.

**Fix.** Render model-controlled fields as literal text in register headings, bodies, and notes. Add a round-trip test that checks both parsed entries and visible Markdown structure.

### AU-15 · Accepting or rejecting an issue can defeat title-based duplicate checks · medium

`src/findings.mjs:115`

```
const prior = closed.find(e => key(e.id) === key(f.known ?? '') ||
      key(e.text.split('·')[1] ?? '') === key(f.title));
```

An operator accepts or rejects an issue whose title has no final period. moveEntry adds a period when writing the closed bullet. If a later valid finding repeats the original title without supplying the closed ID, reviewFindings compares that title with the punctuated version from the bullet. The keys differ, so the finding can reopen the same issue under a new ID.

**Impact.** Accepted trade-offs and rejected findings can reappear as new work despite recorded triage decisions.

**Fix.** Parse closed entries into explicit ID and title fields and normalize the closing punctuation consistently before comparing titles.

### AU-16 · Closing one issue rewrites spacing throughout the register · low

`src/register.mjs:230`

```
for (const l of lines) if (!(l.trim() === '' && out.length && out[out.length - 1].trim() === '' )) out.push(l); // no double blanks
```

An operator closes one issue in a register that has consecutive blank lines elsewhere. After moving the issue, moveEntry collapses consecutive blank lines across the whole file, including in untouched sections or fenced examples.

**Impact.** A routine triage command changes unrelated formatting and can alter examples that rely on exact spacing.

**Fix.** Adjust spacing only at the removal and insertion points, and preserve all unrelated lines verbatim.

### AU-17 · Quote validation can reject an exact source line · low

`src/findings.mjs:84`

```
const wanted = quote.trim().split(/\r?\n/).map(l => l.replace(/^\s*\d+\|\s?/, '').trim());
```

A model quotes a complete source line that itself starts with digits followed by a pipe, such as a bitwise expression with no space before the operator. The validator strips that prefix as though it were a displayed line number, then searches the unmodified source for the shortened line. If the shortened line does not occur separately, it drops the finding despite the exact quote.

**Impact.** A valid finding can be held back because the checker changes its evidence before comparing it.

**Fix.** Try matching the literal quote first. Only try stripping displayed line numbers as a fallback when the literal quote does not match.

## What checked out

- Audit and commit scan validate the answer schema before interpreting an answer as clean or publishing it.
- Quote checks require a tracked regular file inside the app and reject an ambiguous match if the supplied line does not identify it.
- A normal incremental area audit leaves changed files that were not shown in full due for another pass.
- Recovery skips files already written by the same transaction and checks the run ID before appending a log entry again.
- Model answer fields supply report and register content, not destination paths; the callers derive destinations from the app configuration and run metadata.

## Not covered

- I did not run crash or concurrent-edit tests because the workspace was read-only and those tests require creating or changing audit artifacts.
- I did not establish durability across power loss or filesystem failure; the recovery findings concern process interruption and edits visible to the application.

## Automatic checks

- Tests: passed

## Run

- Model: sol · effort medium · 2m 16s · tokens in 278k (cached 229k), out 7k · 7 tool steps
- Given in full: 6 files; deferred: 0
- Quota used: 2% of the 5-hour window, 1% of the week

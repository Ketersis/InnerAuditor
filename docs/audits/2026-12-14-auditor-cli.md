# Command line, status and reports · audit · 2026-12-14

Audited by the Auditor with **sol · medium** at `655885bd` (Audit the Auditor: config and empty register). Scope: the whole area: 6 file(s). Risk: low.

I audited the CLI entry point, command dispatch, status and verification flows, register templates, and Markdown reports. I followed the relevant calls into configuration, coverage planning, register parsing, quota providers, and report publishing to check what each command actually reads, writes, and reports.

## Findings

### AU-29 · Triage edits the register even with --dry-run · medium

`src/cli.mjs:115`

```
return move({ solve: 'solved', accept: 'accepted', reject: 'rejected' }[pos[0]], pos[1], pos[2], pos[3]);
```

Run solve, accept, or reject with a valid open ID, a closing note, and --dry-run. The parser accepts the flag, but the dispatcher calls move without it. moveEntry removes the full open entry and writes the one-line closure to the real register.

**Impact.** A maintainer trying to preview a triage decision can close a live issue and lose its detailed open entry.

**Fix.** Reject --dry-run for triage commands before taking the lock, or implement a preview that never writes the register.

### AU-30 · Verification can record a verdict for source that changed during the call · medium

`src/commands.mjs:251`

```
const current = openEntries(cfg).find(e => e.id === entry.id);
    if (!current || current.title !== entry.title || current.body !== entry.body) {
```

Start verification with a named source file in the pack. While the model is responding, fix the defect by changing the control flow around the line it quotes, leaving the quoted line and register entry intact. The quote still matches live source, and the pre-write guard compares only the issue's title and body, so verification appends the verdict based on the old source.

**Impact.** Maintainers can receive an authoritative-looking confirmation for a defect that is already fixed, or the reverse.

**Fix.** Fingerprint the source and rules used to build the pack and recheck them before recording a verdict. If they changed, keep the saved answer for inspection but do not append it to the issue.

### AU-31 · Closing an issue can leave half of its code example behind · medium

`src/register.mjs:46`

```
if (/^#{1,2}\s/.test(line)) {
      close(i);
      section = line.trim();
```

An open issue contains a fenced Markdown example with a line such as `## Example`. The parser treats that line inside the fence as a real section boundary. When solve, accept, or reject splices out the parsed entry, it removes the opening fence but leaves the rest of the example and its closing fence behind.

**Impact.** Routine triage can corrupt the register and make subsequent entries render incorrectly.

**Fix.** Ignore section and issue-heading syntax inside fenced blocks when detecting entry boundaries, and use those same boundaries for register mutations.

### AU-32 · Status mixes history from repositories with the same app name · medium

`src/commands.mjs:88`

```
const history = readLog().filter(r => r.app === cfg.name && r.ok && !r.dryRun && r.provider !== 'fake' && r.model !== 'fake');
```

Audit two different repositories with the same configured name using the same Auditor runs folder. Their log records contain the same app key. Status in either repository pools their costs and verification opinions, then resolves both repositories' logged issue IDs against only the current register. If both start at A-001, the ID set also collapses those distinct issues.

**Impact.** Maintainers can see another repository's costs, verification opinions, and issue outcomes as if they belonged to the current repository.

**Fix.** Persist a stable repository identifier in audit, commit, and verification log records, and filter status by it. Do not attribute ambiguous legacy records by display name alone.

### AU-33 · A supported issue prefix can stop accepted and rejected decisions from reaching the model · medium

`src/register.mjs:63`

```
const ID_TOKEN = /^([A-Za-z][A-Za-z0-9_-]*?\d+)\b/;
```

Configure an ID prefix such as `24-`. Configuration accepts it, and the open-entry parser recognizes IDs generated with it. Accept or reject one of those issues: the generated closure bullet starts with a digit, so sectionEntries skips it. Later audit packs omit the decision, and status also fails to map the ID to its current section.

**Impact.** Maintainers can repeatedly triage findings they already accepted or rejected, while status shows those outcomes as unknown.

**Fix.** Use a shared ID parser that recognizes the configured prefix as well as supported legacy IDs in both open and closed sections.

### AU-34 · Init can report success after writing a configuration that no audit command can load · low

`src/commands.mjs:281`

```
const areas = [...groups.entries()]
    .filter(([k, n]) => k !== '(root)' && n >= 2)
```

Run init in a committed small app whose tracked code files all live at the root. Init drops the root group, writes `areas: []`, and exits successfully. The next status or audit command rejects that configuration because at least one area is required, and re-running init refuses to replace it.

**Impact.** A maintainer of a small repository must repair the generated file by hand before even checking status.

**Fix.** Generate a valid fallback area for root-level or singleton code. If no valid starter map can be generated, explain why before writing the config.

### AU-35 · Status counts issues under a custom Solved heading as unknown · low

`src/register.mjs:95`

```
const headings = new Map(['open', 'accepted', 'rejected'].map(k => [cfg.register[k + 'Heading'], k]));
```

Set `register.solvedHeading` to `## Fixed` and solve an issue with a logged ID. moveEntry writes it under the configured heading, but idSections treats that heading as the literal status `fixed`. Status has no `fixed` counter and increments `unknown` instead of `solved`.

**Impact.** Maintainers using a custom Solved heading get incorrect model outcome totals.

**Fix.** Map the configured Solved heading to the canonical `solved` status alongside the other configured headings.

### AU-36 · Commit reports give the wrong reason when only diffs were reviewed · low

`src/report.mjs:82`

```
if (!coverage.recorded.length && !coverage.never.length) L.push('Nothing recorded (dry run, or no area touched).');
```

Run a real commit scan that touches an area with a per-file record, but whose changed file is too large to inline. With no removals, scanRecords adds the scan to the area's history but adds no file coverage and leaves both `recorded` and `never` empty. The report says it was a dry run or touched no area, neither of which is true.

**Impact.** Readers cannot tell from the saved coverage section that a real scan touched the area but left its changed files due.

**Fix.** Pass the dry-run state explicitly and distinguish no area touched from an area touched with no file coverage updated.

## Adds to known issues

- **AU-18** · Sweep reports say removals were reviewed even when their diff was omitted. `src/report.mjs:112` · confirmed. In a sweep that includes a deletion, let the full-source blocks consume the entire source budget. buildAuditPack then skips the optional diff and supplies only the removed path name. The report still labels the path as reviewed. This adds a misleading permanent report to AU-18's coverage-clearing failure.

      if (row.removed.length) L.push('Removed paths reviewed: ' + row.removed.join(', '), '');


## What checked out

- Status does not send a model request: Codex uses the account rate-limit RPC, Claude uses cache only, and --no-quota skips both.
- Commit scans reject area-selection flags, and sweeps validate the area limit and deduplicate explicitly selected IDs.
- Triage takes the writer lock and refuses to edit the register while an interrupted publish is pending.
- Verification downgrades a decisive verdict to unclear if its source quote does not pass the evidence check.
- Report filenames get a numeric suffix if a report for the same date and area already exists.

## Not covered

- I did not run live provider calls or write to a register. Node was not available on this shell's PATH, so I could not run standalone CLI reproductions.

## Automatic checks

- Tests: passed

## Run

- Model: sol · effort medium · 2m 04s · tokens in 333k (cached 278k), out 6k · 8 tool steps
- Given in full: 6 files; deferred: 0
- Quota used: 2% of the 5-hour window, 1% of the week

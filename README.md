# InnerAuditor

A command-line code auditor for your own apps that runs on the AI subscription you already pay for (Claude or ChatGPT/Codex), not API credits. It splits an app into feature areas, sends a model one area at a time with the code already in the message, and writes what it finds into an issue register in the app's own repo. It remembers which version of every file was reviewed, so the next run only reviews what changed. After a release, `audit commit` reviews just that change in one call.

**Why it exists.** Asking an agent to "audit my app" gives a long, unrepeatable answer that forgets what it already checked. InnerAuditor makes audits incremental, cheap and checkable:

- **Read-only by design.** The model gets read tools only (Codex in its read-only sandbox, Claude Code in restricted mode with Read, Grep and Glob). Fixing is a separate step you start yourself.
- **Evidence, not opinions.** Every finding must quote one to three exact lines of the current source; the script checks each quote before it is recorded. `audit verify` asks a second model, ideally from the other service, to confirm or reject one finding.
- **A register that remembers, at any size.** Each issue is one file in `docs/audits/issues/`, with a generated index of what's open. The model sees the open issues and the accepted and rejected ones that concern the code it reviews, so trade-offs and past false alarms aren't reported again; solved ones never cost context. See [docs/register.md](docs/register.md).
- **Honest coverage.** Per file, `coverage.json` records what was shown in full. `audit status` shows what's due, what's partial and what no area covers.
- **Quota-aware.** It reads your 5-hour and weekly limits, estimates each call from past runs and stops before a floor you set.
- **No dependencies.** Node 22.5+ and git. Built and used on Windows; the code is cross-platform but less tested elsewhere.

**Status: 0.1.** Built to audit its author's own apps, and audited by itself (see [docs/audits](docs/audits)). Expect rough edges, and treat findings as leads to verify, not verdicts.

## A run

```powershell
audit C:\code\my-app -m sol -e medium
```

```
Auditor · My App  C:\code\my-app
Model sol (gpt-6.2-sol) · effort medium

Queue (9): payments·high, accounts·high, …
Quota 5-hour 100% left (resets in 4h 07m) · week 99% left · keeping 30% (5-hour) and 20% (week)

  ✓ TypeScript 1m 23s

▸ Payments and checkout · high risk · 77 files, never audited
  given 31 files in full (~30k tokens), 46 deferred
  ⠼ sol is auditing 2m 14s · 23 steps · rg -n "createCharge" src
```

Clone it anywhere; `C:\tools\InnerAuditor` below is an example.

**How it's used, from onboarding an app to each release:** [PROCESS.md](PROCESS.md).

## Setup

Node 22.5 or newer, git, and at least one of:

- **Claude Code** (`claude` on PATH), signed in with a Claude subscription. The CLI must support `--restricted`.
- **Codex**, signed in with ChatGPT. On Windows, use the desktop app or put a native `codex.exe` on PATH. You can also set `AUDITOR_CODEX` to its absolute path. On other platforms, put `codex` on PATH.

No `npm install`: there are no dependencies. To type `audit` anywhere, add this folder to your PATH once (`audit.cmd` runs `audit.mjs`):

```powershell
[Environment]::SetEnvironmentVariable('Path', [Environment]::GetEnvironmentVariable('Path','User') + ';C:\tools\InnerAuditor', 'User')
```

Otherwise use `node C:\tools\InnerAuditor\audit.mjs …`.

## Commands

| Command | What it does |
| --- | --- |
| `audit <app> -m <model>` | Audits the next areas in order once each until the queue ends, you stop it, or the floor is reached. Partial areas stay due. |
| `audit commit <app> [<rev>] -m <model>` | Reviews one change in a single call: `<rev>` and every commit after it, up to the checkout (default: the last commit), or `<from>..` for what came after `<from>` (a tag of the last release, say). Uncommitted edits are included. The diff comes first; the changed files are shown in full as far as the budget allows, riskiest area first, the rest as diff only. Docs and excluded files outside every area are skipped. Findings go to the register like an area audit's; the report is `<date>-auditor-commit-<sha>.md`. `--focus "<text>"` says what to look for first. See [Commit scans](#commit-scans). |
| `audit status [app]` | Shows due, pending, blocked and legacy work, map gaps, the next runnable area and urgent open ids. Reports measured costs, outcomes and verification opinions for the current checkout. Older records without a checkout path are excluded. Codex quota is live. Claude uses recent cache only. Use `--no-quota` for neither. |
| `audit verify <app> <id> -m <model>` | A second model re-checks one open issue and adds its verdict (confirmed / rejected / unclear) to the issue's file. Use the other service than the one that found it. |
| `audit init [app]` | Writes a starter `docs/audits/auditor.json` from the repo's folders and `package.json`, plus the register's `README.md` and an empty index `issues.md` (unless they exist). Edit the config before the first run. |
| `audit solve\|accept\|reject <app> <id> "<line>"` | Closes an open issue: sets its status and date, adds the closing section (`## Solved · date` and the line) under its details, and rebuilds the index. Keeps the files' line endings. Rejects `--dry-run`. Use it in the same commit as the fix or the triage decision. |
| `audit add <app> <severity> "<title>" ["<details>"]` | A new open issue from a manual audit: the next id, its file, the index. |
| `audit index <app> [--check]` | Rebuilds the index from the issue files; `--check` exits 1 if it is stale. |
| `audit convert <app> [--no-history] [--dry-run]` | Splits an old single-file `issues.md` into one file per issue, bringing back closed issues' full entries from git. See [docs/register.md](docs/register.md#moving-an-app-onto-it). |
| `audit stop` | Asks the running audit to finish the area it's on, save it, and exit. |

Options: `-m/--model`, `-e/--effort` (low … max), `-a/--area id,id` (these areas, even if current, ignoring duplicate ids), `--full` (review the chosen areas in full for a major release. Without `-a`, only pending areas are selected), `-n/--areas N` (at most N), `--keep 30` / `--keep-week 20` (quota % to leave untouched), `--dry-run` (skips app checks and app writes, saves reports in `runs/`, still calls the chosen model), `--no-checks`. `audit --help` has examples.

### Commit scans

One area audit costs mostly a fixed amount per call (every tool step resends the conversation), so a small release that touches six areas would cost six calls. A commit scan reviews the change once: the diff, the changed files, the notes and focus of the areas they belong to, the app's rules, checks and register.

**Coverage.** In every touched area that already has a per-file record, the files the scan showed in full are recorded with their new blob and `"via": "commit"`, and files it saw removed leave the record. So `audit status` shows those areas current, marked `(N by commit scan)`, and the sweep doesn't pay for them again. Files seen as diff only stay due. An area never audited as a whole is not recorded: it still needs its first full audit. Each area keeps its last ten scans under `scans`.

**What it doesn't see.** A scan reviews the change and the code it reaches, not old code elsewhere in an area that the change makes wrong. `--full` on an area shows every file again and drops the mark. Run it on high-risk areas before a major release (see PROCESS.md).

### Models

| Name | Service | Model | Tier |
| --- | --- | --- | --- |
| `astra` | Codex | gpt-6.3-astra | strong |
| `sol` | Codex | gpt-6.2-sol | strong |
| `terra` | Codex | gpt-6.1-terra | standard |
| `luna` | Codex | gpt-6-luna | light |
| `fable`, `opus` | Claude | latest Fable / Opus | strong |
| `sonnet` | Claude | latest Sonnet | standard |
| `haiku` | Claude | latest Haiku | light |

Any full id works too (`gpt-…` goes to Codex, `claude-…` to Claude). Edit `models.json` when new models come out. A light model on a high-risk area gets a warning: a clean result there is weak evidence.

## Stopping and quota

- `audit stop` or Ctrl+C once finishes the active area. Ctrl+C twice requests an abort. Failed calls leave coverage unchanged and return a nonzero exit code. A quota stop before a call is a normal stop.
- One audit or verification can write at a time in a runs folder. Use the same folder to resume. Avoid editing the app or register during a run.
- The floor applies to both audit and verify. The tool checks before app checks and before a call. It stops at either floor or if a protected reading is missing. A zero floor waives the requirement for that reading.
- Estimates use the median of up to ten recent successful measurements for that provider, model and task, preferring matching effort. Each window is sampled separately. With no measurements the tool can start above the floor. A long call or other activity can cross it. Leave extra room.
- Codex quota comes from its app server. A Claude run can make a small Haiku request for an initial reading when its cache is stale. **Status never sends a model request.**

## What happens on a run

1. Plan tracked files, including local edits. Stage new files first. Check the map for unassigned code, overlaps and dead paths. Legacy rows compare against a commit but cannot prove which files were shown. Inspect the old report before choosing a full review.
2. If a runnable area fits the floor, run the app's checks once unless skipped. These are shell commands. Use only trusted apps and configs.
3. Supply numbered source, rules, checks and current register context. Changed files come first. History files run newest first within their group. Include a diff only when the old commit matches the recorded blob and space remains. Complete deletion diffs take priority. Removals whose diff is unavailable or too large stay due.
4. One model reviews one area at a time with read-only tools. Claude Code uses restricted mode with Read, Grep and Glob scoped to the app. Codex uses a read-only sandbox. The model can follow leads across areas. Only files supplied in full count as shown.
5. Check the answer shape, tracked path and one to three complete lines. Correct a uniquely misplaced quote. Hold unmatched quotes, duplicates and uncertain issue links in the report. Check these in triage. The script cannot prove the model's reasoning.
6. Save a local recovery file, the report, any register changes, the table, coverage JSON and a log entry. A normal launch completes interrupted saves before planning. On conflict, preserve edits and compare the named pending file with the app before retrying.

**Partial area?** Run the normal command again without `--full`. Files that fit later stay pending. A single file above either limit, binary data or invalid UTF-8 needs a decision. Fix the config, split it, or explicitly exclude it. With only blocked work, no model starts. The source limit covers numbered source and diff content. Instructions, rules, issues and checks add to the message.

## Per-app files

Everything about an app lives in the app's repo, so its audit history travels with its code:

| File | What |
| --- | --- |
| `auditor.json` (root, `docs/audits/` or `.auditor/`) | The app's configuration. |
| `<auditsDir>/coverage.json` | The record: each area's last audited commit, date, model, effort, findings, and per file the source fingerprint, Git blob ID and whether the file was shown in full. A legacy file has unknown delivery until supplied in full. The old map is used for comparison if it exists at the recorded commit. |
| `<auditsDir>/coverage.md` | The same as a table, for people. Rewritten each time. |
| `<auditsDir>/<date>-auditor-<area>.md` | One report per audited area: scope, findings with quote, trace, impact and fix, what checked out, what wasn't covered, what was dropped, the run's cost. |
| the register (`register.dir`, `register.path`) | New issues, one file each, and the index rebuilt. |

The Auditor's own `runs/` folder (git-ignored) keeps measurements, input messages (`pack.md`), answers, dry-run reports, the writer lock, the stop flag and pending saves. Keep it private. Exclude secrets and personal data from source, rules, checks and registers before running.

### The register

Every app uses the same layout, kept in `docs/audits/` (`templates/` holds the README). The full guide, with the reasons and the steps to move an app onto it, is [docs/register.md](docs/register.md).

- `issues/<id>.md`: **one file per issue**, a header (`id`, `title`, `severity`, `status`: open, accepted, rejected or solved, `found`, `closed`) and its details; a closed issue keeps them and gains a closing section (`## Solved · date`, `## Accepted · date` or `## Rejected · date`). The files are the only place status lives.
- `issues.md`: **the index**, generated: counts, the next id, one line per open, accepted and rejected issue. Solved ones aren't listed, so it grows with open work only. Never edited by hand; `audit index` rebuilds it.
- Severity is `critical`, `high`, `medium`, `low`.
- Ids are never reused or renumbered: files are never deleted, and the next id follows the highest file. Ids from an older register (`B1`, `K-sync5`) keep their names; new ones use `idPrefix`.
- `README.md` holds the rules; one report per audit sits next to them and is never edited afterwards.
- Agents read the index for what's open and search the folder for anything else, never read it whole.

**Converting an app:** `audit convert <app>` splits the old single-file register; issues tracked elsewhere (a `known-issues.md`) become files with their ids. See the guide.

### auditor.json

```jsonc
{
  "name": "My App",
  "auditsDir": "docs/audits",
  "register": {
    "path": "docs/audits/issues.md",             // the index, generated
    "dir": "docs/audits/issues",                 // one file per issue (default: path without .md)
    "idPrefix": "A-", "idDigits": 3,
    "severities": ["critical", "high", "medium", "low"]   // worst first
  },
  "rules": ["AGENTS.md#Non-negotiables"],        // file, or file#heading for one section
  "checks": [{ "name": "TypeScript", "run": "npx tsc --noEmit", "timeoutSec": 300 }],
  "exclude": ["src/types/database.ts"],          // excluded from planned source
  "history": ["supabase/migrations/**"],         // append-only folders: newest file shown first
  "context": { "maxInlineChars": 120000, "maxFileChars": 40000 },
  "timeoutMin": 40,                              // per area
  "areas": [
    {
      "id": "sales-caja", "name": "Sales, Caja and costs",
      "risk": "high",                            // high | medium | low: order, and the light-model warning
      "paths": ["src/features/{sales,costs}/**", "supabase/migrations/*{sale,cost}*"],
      "exclude": [],
      "notes": "What this area is, for the model.",
      "focus": ["a total that differs between screen and database"]
    }
  ]
}
```

Globs: `**` any folders, `*` within a name, `{a,b}` alternatives, and a plain folder path means everything inside it. Each overlap is reported and costs another review. Keep it only on purpose.

**Order:** never-audited areas first (high risk before medium before low, then config order), then changed areas by lines changed × risk weight (3/2/1). Current areas are skipped unless named with `-a`.

## Design choices

| Choice | Picked | Over | Why |
| --- | --- | --- | --- |
| How models run | Headless CLIs (`claude -p`, `codex exec`) | APIs; third-party orchestrators | Uses the subscription; the CLIs strip down well; no logins handed to someone else's code. |
| What the model gets | A prepared message plus read-only tools | Tools only; message only | The message makes cost predictable and saves exploration; the tools let it follow a caller outside the area. |
| Reviewers per area | One model per run; a second only through `verify` | Several reviewers per area | Several reviewers multiply quota for overlapping findings. A cross-service `verify` on serious issues gets an independent check for a fraction. |
| Proof | Quote check by the script, plus "likely" findings marked as needing a failing test | A verifier pass on everything | Catches invented code for free; a reproducing test is the real proof and belongs to the fix. |
| State | `coverage.json` in the app's repo | A database; state in the Auditor | Travels with the code, reviewable in git, no extra service. |
| Tracking | Per file: the source fingerprint and whether the file was shown | One commit per area | Catches files that join an area without changing, uncommitted edits, and files an oversized area only listed. |
| Map upkeep | The map check suggests; a person applies | `map --apply` | The fix is one line and the judgement (which feature, what risk) is the point. |
| Launching | By hand | A scheduler | Quota is shared with other work, and each run needs a triage. |
| Language | Node, no dependencies | Python; npm packages | Already on the machine; nothing to install or trust. |

## Development

```powershell
npm test
```

**Use fake only on throwaway apps.** Without `--dry-run` it writes simulated findings and coverage. The tests run full audits against throwaway git repos with `--model fake`, a stand-in that "finds" one issue and keeps a pretend quota. Use `-m fake --dry-run` to try a config without spending quota.

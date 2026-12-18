# Learnings from real audits

What running the Auditor on real apps taught us, to make audits cheaper and better. "App A" is a mid-sized React Native and web app with cloud sync; ids like `PT-A46` are its register ids.

## Measured costs

| Date | App · area | Model · effort | Size given | Time | Tokens in (cached) · out | 5-hour | Week | Findings |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-12 | App A · sign-in | sol · medium | 13 files, 46k chars (17k tokens) | 2m 52s | 982k (891k) · 6k | 4% | ~1% | 5 (2 medium, 3 low), 0 dropped |
| 2026-12-12 | App A · cloud-sync | sol · medium | 13 files, 79k chars (25k tokens) | 3m 47s | 1.3M (1.21M) · 12k | 5% | ~1% | 7 (6 medium, 1 low), 0 dropped |
| 2026-12-12 | App A · library-data | sol · medium | 76k chars | 4m 04s | 1.6M (94%) · 12k | 6% | ~1% | 7 |
| 2026-12-12 | App A · privacy-stats | sol · medium | 52k chars | 3m 09s | 740k (91%) · 7k | 3% | 0% | 6 |
| 2026-12-12 | App A · settings | sol · medium | 84k chars | 3m 12s | 1.2M (91%) · 8k | 5% | ~1% | 8 |
| 2026-12-12 | App A · show-detail | sol · medium | 57k chars | 2m 33s | 783k (90%) · 5k | 4% | 0% | 6, 1 dropped |
| 2026-12-12 | App A · home-search | sol · medium | 81k chars | 2m 44s | 1.3M (92%) · 7k | 5% | ~1% | 7 |
| 2026-12-12 | App A · notifications | sol · medium | 97k chars | 2m 53s | 993k · 8k | 4% | ~1% | 10, 1 added to a known issue |
| 2026-12-12 | App A · news-updates (oversized) | sol · medium | 120k chars, rest listed | 3m 35s | 2.1M · 10k | 7% | ~1% | 7 |
| 2026-12-12 | App A · app-shell | sol · medium | 25 of 25 files, about 16k tokens | 4m 49s | 2.78M (2.66M) · 12k | 8% | 1% | 4 |

**Ten Sol medium areas** used 3–8% each, median 5%. They recorded 13,848,679 input tokens and 67 new findings. At that median, starting at 100% and keeping 30% leaves room for about 14 areas. Real calls vary. Treat the estimate as a guide.

**A commit reviewed directly (2026-12-13), App A 2.0.0, Sol medium:** one call with the diff (~67k chars) and read access, about 89k tokens in total, 7 findings, 5 of them real when checked against the code (the rest documented trade-offs). The same change through the area sweep would have been about five areas at ~1M input tokens each. This is why `audit commit` exists.

## Observations

- **Input can be 50–60× the message or more.** A 17k–25k-token message became 1–1.3M input tokens, because every tool step resends the whole conversation. Caching (~92%) keeps this cheap, but **the number of steps drives cost**, not the size of the area. The prompt now asks for grouped reads on specific leads. Measure that before considering any limit.
- **Codex is stripped down** (our own instructions file, no user config, no AGENTS.md, 18 features off, read-only, ephemeral). Its built-in tool definitions, its sandbox note and the environment details remain; flags can't remove them, and they're small next to the per-step resend.
- **The quota can already be partly used.** The Codex 5-hour window showed 68% left before the first App A run. Check `audit status` first, not the plan's nominal 100%.
- **Astra is out** for cost reasons (user, 2026-12-12). The default for Codex is Sol at medium.
- **The model goes beyond the area to verify claims.** Sol read `node_modules/@supabase/auth-js` and grepped the UI for callers. That's useful, and it's part of the step count.
- **A finding can be next to an accepted risk.** PT-A46 (local unlink failing after a successful deletion) reaches the same state as an accepted risk (K-sync4) by a different path. The accepted list stops repeats, not near neighbours: the owner decides.

## One file per issue (decided 2026-12-18)

The single `issues.md` replaced on 2026-12-18 by `docs/audits/issues/<id>.md` and a generated index (guide: [docs/register.md](docs/register.md)). Why:

- Áncoras' register reached its 25 KB cap at 156 issues. Trimming Solved lines to stay under it threw away the reasons behind old fixes, and a register 100 times bigger could not have been trimmed into shape at all.
- Agents read a file whole when they open it. One file per issue plus an index of open work makes what an agent reads grow with the open work, not the history: the pattern of architecture decision records and of issue trackers built for coding agents.
- The model was sent every accepted and rejected entry on every call (never solved ones). Those now go only to the areas whose files they name.
- Converting Áncoras recovered the full entries of 69 closed issues from git (36 versions of the old file), and found two issues (A-120, A-121) still open in the file though a migration had fixed them.

## The unified register (decided 2026-12-12, layout superseded 2026-12-18)

Every app uses one layout: `docs/audits/issues.md` with Open / Accepted / Solved, a summary line, one dated report per audit, a README with the rules (see README → The register). Reasons:

- App A's old register had drifted from itself: its status table stopped at PT-A21 while PT-A22–A35 lived only in later sections, and accepted risks sat in another file. When status is the section an entry sits in, it can't drift that way.
- The Auditor needs to read status (what's open, what's accepted). One format beats a parser per app.
- Converting once costs no model quota.

**How an app is converted** (done for App A, 2026-12-12): open issues under Open, accepted and by-design items under Accepted with their "watch for", fixed ones cut to one line under Solved. Ids are kept (PT-A##, B#, S#, K-sync#, P#). The old files move into `docs/audits/` as dated reports with a "frozen" note, and every reference is repointed (rules, AGENTS.md, docs, other repos that cite it). P1/P2/P3 became high/medium/low.

**Auditor changes that came with it:** older ids are read as entries; the Accepted section goes to the model as "don't report"; the summary line is kept current (and its "Next id" no longer counts as an id in use, which would otherwise skip one); `audit init` writes the layout from `templates/`.

## How a full sweep runs (decided 2026-12-12)

- **Areas, not commits.** The first sweep audits every area at HEAD: what ships is the code as it is now, and an old commit's bug either still lives in HEAD (so the area audit finds it) or is gone. After that, each area is re-audited only on the diff since its last audited commit, which is how the commits keep getting checked. Reviewing commit by commit re-reads the same files many times and costs more.
- **Every code file in an area.** `audit status` lists code files that are in no area and aren't excluded. A sweep is complete when that list is empty and every area is current. App A: 12 areas, with only generated data, translations and dev/test scripts excluded.
- **One area at a time, not parallel agents.** The 5-hour window is the limit. Parallel runs would only drain it faster for the same total cost, and they would race on the register. Sequential runs with the quota floor stop cleanly and resume.
- **The order is fixed and recorded,** not random: never-audited high-risk areas first, then medium, then low, then changed areas by lines changed × risk. `coverage.json` remembers each area's commit.
- **Long horizon, by hand:** one `audit` command runs until the floor. The next session's `audit` continues the queue. The first App A sweep used a temporary loop (run, wait 30 minutes, run again). The system keeps no scheduler (decided 2026-12-12: audits are launched by hand).

## The pipeline rethink (2026-12-12)

The pipeline was reviewed as a machine, worst problems first. `PROCESS.md` is the result.

| Problem found | Before | After |
| --- | --- | --- |
| Files joining an area were never audited | Coverage kept one commit per area; a file moved in or newly matched had no diff, so the area stayed "current" | Per-file records (blob + shown in full); a file new to the area is due and sent in full |
| Uncommitted edits | The record said HEAD while the model read the working tree | The record is the blob actually read |
| Oversized areas left files unread for good | Files over the budget were only listed, and the area became "current" | Listed files are recorded as not shown and sent at the area's next run |
| Rewritten history forced a full re-audit | The area's commit gone → audit everything again | Blobs don't depend on commits; only the diff text needs the old commit |
| False positives had no place | Only Open / Accepted / Solved; a wrong finding would be deleted and could come back | `## Rejected`, shown to the model; counted in each model's hit rate |
| No measure of quality | Cost only | `status` shows where each model's ids went (open, solved, accepted, rejected) |
| Steps drive cost, but weren't recorded | Tokens only | Tool steps per run in the log, report and `status`; `steps.txt` per run |
| Pre-release "full re-audit" wasn't full | `-a` on a changed area sent only its diff | `--full` |
| Double-paid files | Nothing reported a file in two areas | The map check lists overlaps (App A: `updates/useSyncOffer.ts`, now excluded from news-updates) |

**Left as they are, on purpose:**
- No `map --apply`. The check suggests the fix, a person applies it.
- No scheduler.
- No parallel runs.
- No second model on every finding.
- No cap on steps yet. Try that once `steps` has data across apps. A cap that cuts a trace short would trade findings for quota.

## Second review (2026-12-13)

- **The most expensive area fit.** App-shell used about 170 times its estimated message tokens in cumulative input. Its answer followed behavior into the installed framework. Two of four quotes are outside the area. Keep those leads possible. Skip location checks, skill loading and rereading material already supplied. The old logs have no step counts, so the savings are unmeasured.
- **The median missed the floor.** The last call started with 25% left and ended at 17% against a 20% reserve. Four retries at 17% spent 43 + 6 + 6 + 58 = 113 seconds on TypeScript and finished no areas. Check affordability first. Measure weekly and five-hour costs separately.
- **A commit is incomplete evidence.** All ten completed areas in the supplied state have commit-only records. Settings, show-detail and home-search listed one file each. News-updates listed three. The old commit lacks the map. Today's globs and the old tree cannot tell which of those files were delivered. Mark them unknown. For future passes, keep omitted files due and name those that cannot fit by themselves.
- **A good quote is only one check.** All four saved app-shell quotes still match complete tracked lines. That says nothing about whether the claimed behavior happens. Hold ambiguous evidence for review. Count outcomes separately from verification opinions. A rejected duplicate is different from a false claim.
- **The provided log lacks ids for all 67 findings.** Status reports the missing attribution. Once ids are recorded, missing cost readings no longer hide outcomes.

This review used fake calls only.

**How it was run, and what followed.** The redesign was handed to Astra (gpt-6.3-astra, high effort, its own full system prompt) with the same /great loop, in a copy of the Auditor. It ran three rounds, raised the tests from 24 to 35, and wrote a review of its changes. All of it was taken. The most useful catches:

- deferred files that never came back;
- crash-safe saving with replay (`src/save.mjs`);
- quota checked before the app's checks;
- an exclusive lock;
- a stricter quote check;
- the model told not to load skills or personal config (Sol had been reading `~/.codex` skills);
- `status` showing legacy, pending and blocked files.

- **Cost:** 54 steps, 8.9M input tokens (99% cached), **31% of the Codex 5-hour window and 5% of the week**. Running the tool against throwaway repos with the fake model was 4 of the 54 steps. A second-opinion review of the machine is worth it after a big change, not every time.
- **Legacy records rebuilt without quota:** each area's saved message (`runs/<app>/…/pack.md`) shows which files were sent in full and which only listed. App A's ten records were rebuilt from them: six areas are current, and four have files still to show.
- **The per-file limit hid main screens.** `settings.tsx` (40k characters) and `show/[id].tsx` (46k) were over the 40k `maxFileChars`, so the model only saw their names. App A's limit is now 60k. Check `status` for "Blocked" after onboarding any app.

## First triage-and-fix round (2026-12-13, App A)

- 97 open after the sweep; 51 fixed in one unattended round, 20 commits on one branch, the register updated in the same commit as each fix. Nothing was rejected as a false positive: Sol's findings held up when read against the code, though a few were edge cases.
- A small script that moves an entry to Solved and recounts the summary line (`Open: n (…)`) made "fix moves its entry in the same commit" cheap. Now built in: `audit solve|accept|reject <app> <id> "<line>"`.
- The app's own regression suite (`scripts/audit-regressions.cjs`) caught one behavior change (the sign-out marker became queued) and one test that encoded the bug (PT-A41's export fell back to the device list). A fix that flips a test needs the finding as the reason, not "update test".
- What stayed open sorts into three kinds: needs a device or dev build, needs the backend, or needs the owner's wording (privacy policy, product copy). The register should be able to mark these as blocked with the reason, so the next round doesn't re-read them.

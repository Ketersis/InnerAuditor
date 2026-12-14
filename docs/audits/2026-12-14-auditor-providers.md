# Model calls, sandbox and quota · audit · 2026-12-14

Audited by the Auditor with **sol · medium** at `655885bd` (Audit the Auditor: config and empty register). Scope: the whole area: 13 file(s). Risk: high.

I audited the model launchers, sandbox arguments, quota decisions, and check runner, then followed their callers through audit, commit, verify, and status. I compared the process and provider assumptions with upstream documentation and protocol behavior, without launching either model or rerunning the supplied checks.

## Findings

### AU-01 · Windows can launch a repository executable instead of the installed Codex CLI · high

`src/providers/codex.mjs:27`

```
const where = await run(process.platform === 'win32' ? 'where.exe' : 'which', ['codex'], { timeoutMs: 10000 }).catch(() => null);
  const onPath = where?.code === 0 ? where.stdout.split(/\r?\n/).find((l) => /codex(\.exe|\.cmd)?$/i.test(l.trim())) : null;
  if (onPath) return (binCache = onPath.trim());
```

When Auditor is launched from an app checkout and there is no usable override or cached executable, discovery takes the first matching result from `where.exe`. [Microsoft documents that `where` searches the current directory as well as PATH](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/where), so a repository-local `codex.exe` can be selected ahead of the installed CLI. `readQuota()` then launches that selected executable before any read-only `exec` flags apply, even with app checks disabled.

**Impact.** An audited checkout can cause code to run with the operator's Windows permissions instead of under the Codex sandbox.

**Fix.** Search trusted installation locations and PATH entries explicitly, excluding the launch directory and relative PATH entries. Resolve and validate the executable before using it for any Codex subprocess.

### AU-02 · Claude can read private files outside the app being audited · high

`src/providers/claude.mjs:42`

```
'--tools', 'Read,Grep,Glob',
    '--allowedTools', 'Read,Grep,Glob',
    '--permission-mode', 'dontAsk',
```

The caller sets `cwd` to the app, but the provider grants bare file-tool permissions. [Claude's permission documentation](https://code.claude.com/docs/en/permissions) says a bare `Read` permission also approves reads outside working directories. If untrusted audit material induces a read of another local project and no managed policy blocks it, the file can enter the model context without user approval. The prompt's instruction to stay within the audit is not a filesystem boundary.

**Impact.** An audit can disclose unrelated private source or local files to the model service.

**Fix.** Enforce a repository-scoped read boundary using Claude's restricted mode or an equivalent OS-enforced policy. Verify that out-of-tree paths and links are refused before accepting a CLI version.

### AU-03 · A timed-out or aborted check can keep the audit hung · high

`src/util.mjs:57`

```
? setTimeout(() => {
          timedOut = true;
          child.kill();
```

`runChecks()` launches the check through `cmd.exe` on Windows. When a test runner launched by that shell hangs, the timeout and abort paths kill only the shell, not the runner. [Windows does not terminate descendants when their parent is killed](https://learn.microsoft.com/en-us/windows/desktop/ProcThread/terminating-a-process). If the runner inherits a captured output pipe, the `close` event that `run()` awaits cannot arrive until that pipe closes.

**Impact.** A hanging test can survive both its configured timeout and an abort, leaving the audit and its shared run lock stuck.

**Fix.** Supervise the whole process tree with a Windows Job Object or equivalent, and terminate it on timeout or abort. Bound the time the caller waits for output pipes to close.

### AU-04 · Windows Codex discovery accepts npm shims it cannot launch · high

`src/providers/codex.mjs:28`

```
const onPath = where?.code === 0 ? where.stdout.split(/\r?\n/).find((l) => /codex(\.exe|\.cmd)?$/i.test(l.trim())) : null;
```

If PATH provides Codex through an npm `codex.cmd` shim, discovery accepts that path and returns before trying the desktop executable. Both `readQuota()` and `runTask()` then use direct `spawn()` without a shell. [Node documents that Windows `.cmd` files cannot be launched directly](https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows). With default floors the failed quota lookup blocks the audit; zero floors only let it reach the same launch failure in the task.

**Impact.** Windows users whose Codex installation is exposed through an npm shim cannot run a Codex audit.

**Fix.** Resolve the shim to a supported native executable, or skip shims and keep looking for one. If no native executable is found, explain how to configure it instead of reporting unknown quota.

### AU-05 · Claude can bill an API key instead of using the subscription · high

`src/providers/claude.mjs:110`

```
const r = await run(BIN, [...baseArgs({ model: 'haiku', system: 'Reply with OK.' }), '--tools', ''], {
```

Neither the Haiku probe nor `runTask()` supplies a filtered environment, so `util.run()` inherits `process.env`. [Claude's authentication documentation](https://code.claude.com/docs/en/authentication) says noninteractive `-p` uses an available `ANTHROPIC_API_KEY` even when the user has a subscription login. On a cold cache the probe can incur an API charge before `decide()` runs; a review that proceeds can use the same key.

**Impact.** An operator running Auditor from a development shell with an API key can incur charges despite the subscription-only promise.

**Fix.** Enforce subscription authentication for both the probe and the task. Use an explicit child environment that excludes API and alternate-provider overrides, and fail before making a request if subscription authentication cannot be established.

### AU-06 · Commit scans and Claude sweeps can start after checks use up the quota reserve · medium

`src/commit.mjs:147`

```
if (control.stopRequested) return 0;

  const scanned = files.filter(f => !f.removed).map(f => f.path);
```

`commit` approves the quota at lines 128–133, runs app checks, then prepares and launches the model without another reading or floor decision. The sweep's post-check refresh at `src/audit.mjs:123` also explicitly skips Claude. If shared-account usage drops below a configured floor while checks run, the next call still starts on the earlier above-floor reading.

**Impact.** A user can lose quota they reserved for other work before a new scan or area even starts.

**Fix.** Check quota again after checks and immediately before dispatch. Do not approve a protected window using a pre-check snapshot if a fresh, authoritative reading is unavailable.

### AU-07 · Codex quota checks can read a different provider from the audit · medium

`src/providers/codex.mjs:132`

```
const p = spawn(exe, ['app-server'], { windowsHide: true });
```

The quota server starts with the user's configuration, while `runTask()` passes `--ignore-user-config`. [The Codex app-server documentation](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) says `account/rateLimits/read` without a thread uses the configured non-project provider and can return a custom provider's spend data rather than ChatGPT's rolling windows. A user who configured that provider can therefore get an unknown-quota stop even though the ChatGPT subscription that the audit would use has room.

**Impact.** Users with a configured custom provider can be blocked by the wrong quota data, and cost measurements are not tied to the audit's provider.

**Fix.** Use the same isolated provider and authentication configuration for the quota probe and the audit. Reject quota responses that do not describe the provider the audit will use.

### AU-08 · Codex can apply the five-hour floor to a weekly limit · medium

`src/providers/codex.mjs:164`

```
const w = (x) => (x ? { usedPct: x.usedPercent, resetsAt: x.resetsAt } : null);
          done({
            fiveHour: w(rl.primary),
```

The parser assigns windows by position and ignores `windowDurationMins`. [A documented Codex response has a weekly window in `primary` and no `secondary`](https://github.com/openai/codex/issues/32707). On that response, a valid weekly reading is treated as missing. Even if the operator waives the absent five-hour floor with `--keep 0` and leaves the weekly floor enabled, `decide()` stops because it sees the weekly quota as unknown.

**Impact.** Users with weekly-only Codex limits cannot enforce their weekly reserve without Auditor misreading their quota.

**Fix.** Identify windows by duration and leave a window unknown only when the corresponding duration is absent or unrecognized.

### AU-09 · Codex discards completed audits after a successful reconnect · medium

`src/providers/codex.mjs:113`

```
if (r.timedOut) return fail('timed out');
  if (signal?.aborted) return fail('stopped');
  if (error) return fail(error);
```

[Codex can emit a top-level `error` for a reconnect, then emit `turn.completed` and exit zero](https://github.com/openai/codex/issues/60993). Auditor stores the reconnect notice at lines 107–108. `turn.completed` records usage but does not clear or supersede the notice, so line 115 returns failure without reading the valid final answer.

**Impact.** A transient connection drop can waste a completed model call and leave the area due for another paid-in-quota review.

**Fix.** Use terminal turn status and the exit code to decide success. Retain earlier error events for diagnostics, but do not let a retry notice override a completed turn with valid output.

## What checked out

- Audit, commit, and verify pass source, rules, check output, and issue text as prompt input over stdin, not as shell commands.
- Dry runs and --no-checks skip the app's configured shell checks.
- Status reads only Claude's quota cache and does not start a Claude model request.
- A positive quota floor stops a run when the corresponding reading is missing or invalid; a reported provider block stops it even when both floors are zero.
- Cost estimation samples each quota window separately and excludes deltas when the reset timestamp changes.

## Not covered

- I did not run the installed Codex or Claude CLIs against a live account, so I did not test installation-specific sandbox behavior, billing, or quota responses.
- I did not run a Windows process-tree test; the timeout finding follows the runner's code and Windows process termination semantics.

## Automatic checks

- Tests: passed

## Run

- Model: sol · effort medium · 3m 01s · tokens in 853k (cached 757k), out 8k · 6 tool steps
- Given in full: 13 files; deferred: 0
- Quota used: 4% of the 5-hour window, 0% of the week

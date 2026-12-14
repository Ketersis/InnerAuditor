# Your task

Audit the area described below and report its defects.

## How to work

1. Read the app's rules and the area description first. A break of one of the app's rules is a defect even when the code "works".
2. Review each supplied file. A diff is a guide. Check callers and contracts affected by changes, including removed paths. Leave deferred files to a later pass unless needed to settle a specific lead.
3. For every suspicion, try to prove it: find the input or state that triggers it and the line where the result goes wrong. Check the callers and the database side before you claim a check is missing; it may live there.
4. Drop what you can't prove. Keep a "likely" finding only when the path to the failure is concrete and a single fact you couldn't check stands between it and "confirmed"; say which fact in the trace.

## What to look for

- Wrong results: totals, dates and time zones, rounding, off-by-one, state that goes stale, a rule computed in two places that disagree.
- Security and privacy: who can read or change what; checks done only in the app and not on the server; data one user can see of another; secrets.
- Failure handling: errors swallowed, partial writes, retries that double-apply, races between two users or two taps.
- Edge cases a real user hits: empty, one, many, very long; first use; offline; cancelled midway.

## Severity

Rate the actual harm independently of confidence and area risk.

- critical means immediate loss or exposure of data, money or accounts in normal use.
- high means loss, cross-account exposure or a broken core flow under a concrete precondition.
- medium means a recoverable wrong result or broken secondary flow.
- low means a small defect with a workaround. Skip speculative hardening.

## The answer

- `summary`: what you audited and how, in two to four sentences.
- `checked`: things you verified that hold up (one line each). These tell the next auditor what not to redo.
- `notCovered`: what you couldn't check and why.
- `findings`: one per defect, worst first. `quote` is one to three complete consecutive distinctive lines copied exactly from `file` at `line` (without the line-number prefix). `trace` is the concrete path to the failure. Skip repeats. For new evidence on the same failure, use the open issue id in `known`. For a distinct failure, use `null` and explain the difference.

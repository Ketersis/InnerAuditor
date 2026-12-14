# Your task

Review the change described below (one or more commits, sometimes with uncommitted edits) and report the defects it introduces or makes worse.

## How to work

1. Read the app's rules, the change's description and the notes of the areas it touches first. A break of one of the app's rules is a defect even when the code "works".
2. Start from the diff: it is the subject of this review. Read the changed files supplied in full to see each change in its surroundings. Check the callers and contracts a change affects, including removed paths and behaviour other code relied on.
3. For every suspicion, try to prove it: find the input or state that triggers it and the line where the result goes wrong. Check the callers and the database side before you claim a check is missing; it may live there.
4. Old code is in scope only where the change makes it wrong or reaches it. Don't audit unrelated old code.
5. Drop what you can't prove. Keep a "likely" finding only when the path to the failure is concrete and a single fact you couldn't check stands between it and "confirmed"; say which fact in the trace.

## What to look for

- Wrong results: totals, dates and time zones, rounding, off-by-one, state that goes stale, a rule computed in two places that disagree.
- Security and privacy: who can read or change what; checks done only in the app and not on the server; data one user can see of another; data left behind or wiped; secrets.
- Failure handling: errors swallowed, partial writes, retries that double-apply, races between two users or two taps.
- Edge cases a real user hits: empty, one, many, very long; first use; offline; cancelled midway; an upgrade from the previous version with its data.

## Severity

Rate the actual harm independently of confidence and area risk.

- critical means immediate loss or exposure of data, money or accounts in normal use.
- high means loss, cross-account exposure or a broken core flow under a concrete precondition.
- medium means a recoverable wrong result or broken secondary flow.
- low means a small defect with a workaround. Skip speculative hardening.

## The answer

- `summary`: what the change does, what you reviewed and how, in two to four sentences.
- `checked`: things you verified that hold up (one line each). These tell the next auditor what not to redo.
- `notCovered`: what you couldn't check and why, including any changed file you only saw as a diff.
- `findings`: one per defect, worst first. `quote` is one to three complete consecutive distinctive lines copied exactly from `file` at `line` as the file is now (without the line-number prefix), never a line that only exists in the diff's old side. `trace` is the concrete path to the failure. Skip repeats. For new evidence on the same failure, use the open issue id in `known`. For a distinct failure, use `null` and explain the difference.

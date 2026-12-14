# Your task

Another auditor reported the finding below. Decide whether it is real, as an independent second reviewer. Don't trust its description: check the code.

1. Read the source given, then whatever else you need (callers, the database side, tests) to settle it.
2. Look for what would make it false: a check elsewhere, a constraint, a caller that never passes that input, a test that covers it.
3. Decide:
   - `confirmed`: you can point to the code that makes it happen.
   - `rejected`: you can point to the code that prevents it, or the described path can't occur.
   - `unclear`: it hinges on something you can't see (live data, configuration, platform behavior). Say what.

Answer with: `verdict`; `reason` (two to four sentences, citing the code); `severity` you'd give it (or `null` if rejected); and `file`, `line`, `quote` for the decisive code, copied exactly as one to three complete, consecutive lines. A verdict without verified evidence is `unclear`. Use `null` for unavailable evidence.

// The app's own deterministic checks (type checker, linter, tests), run once per audit run.
import { runShell } from './util.mjs';

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

export async function runChecks(cfg, { onStart, onDone, control } = {}) {
  const results = [];
  for (const ch of cfg.checks) {
    if (control?.stopRequested) break;
    onStart?.(ch);
    const t0 = Date.now();
    const r = await runShell(ch.run, { cwd: cfg.app, signal: control?.signal, timeoutMs: (ch.timeoutSec ?? 300) * 1000 }).catch((e) => ({
      code: -1,
      stdout: '',
      stderr: e.message,
      timedOut: false,
    }));
    const out = (r.stdout + '\n' + r.stderr).replace(ANSI, '').trim();
    const res = {
      name: ch.name,
      ok: r.code === 0 && !r.timedOut,
      code: r.timedOut ? null : r.code,
      ms: Date.now() - t0,
      tail: out.split('\n').slice(-(ch.tailLines ?? 60)).join('\n'),
    };
    results.push(res);
    onDone?.(res);
  }
  return results;
}

// Run log and quota decisions: how much an area costs (measured, not guessed) and whether the next
// one fits above the floor the user keeps for their own work.
import { appendFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { RUNS, c, relTime } from './util.mjs';

const LOG = join(RUNS, 'runs.jsonl');

export function logRun(entry) {
  mkdirSync(RUNS, { recursive: true });
  // A killed append must not swallow the next complete record.
  if (existsSync(LOG) && !readFileSync(LOG, 'utf8').endsWith('\n')) appendFileSync(LOG, '\n');
  appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
}

export function readLog() {
  if (!existsSync(LOG)) return [];
  return readFileSync(LOG, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(r => r && typeof r === 'object');
}

export const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};

/** What one area cost, in % of each window, from past runs of the same model (and effort if we can). */
export function estimate(log, { provider, model, effort, kind = 'audit' }) {
  const usable = log.filter(r => r.ok && !r.dryRun && r.kind === kind && r.provider === provider && r.model === model);
  const sample = w => {
    const valid = usable.filter(r => measured(r.cost?.[w]));
    const same = valid.filter(r => r.effort === effort);
    const pick = (same.length ? same : valid).slice(-10);
    return { cost: median(pick.map(r => r.cost[w])), n: pick.length, same: !!same.length };
  };
  const five = sample('fiveHour'), week = sample('week');
  if (!five.n && !week.n) return null;
  return { fiveHour: five.cost, week: week.cost, runs: five.n, sameEffort: five.same };
}

export const measured = n => Number.isFinite(n) && n >= 0 && n <= 100;

export function costBetween(before, after) {
  if (!before || !after) return null;
  // A window that reset in between makes the difference meaningless.
  const d = (b, a) => (measured(b?.usedPct) && measured(a?.usedPct) && a.usedPct >= b.usedPct && a.resetsAt === b.resetsAt ? Math.round((a.usedPct - b.usedPct) * 10) / 10 : null);
  return { fiveHour: d(before.fiveHour, after.fiveHour), week: d(before.week, after.week) };
}

/**
 * May the next area start? keep = { fiveHour, week }: % of each window to leave untouched.
 * Returns { go, reason }.
 */
export function decide(quota, est, keep) {
  if (quota?.blocked) return { go: false, reason: 'the provider says the limit is reached' };
  for (const [w, label] of [['fiveHour', '5-hour'], ['week', 'weekly']]) {
    const q = quota?.[w];
    if (!measured(q?.usedPct)) {
      if (keep[w] > 0) return { go: false, reason: label + ' quota unknown. Check sign-in and try again' };
      continue;
    }
    const left = 100 - q.usedPct;
    const need = est?.[w] ?? 0;
    if (left <= keep[w] || left - need < keep[w] - 1e-9) {
      const resets = q.resetsAt ? `, resets ${relTime(q.resetsAt)}` : '';
      const why = need
        ? `${label} quota: ${fmt(left)}% left, an area takes about ${fmt(need)}%, and you keep ${keep[w]}%${resets}`
        : `${label} quota: ${fmt(left)}% left, at or below the ${keep[w]}% you keep${resets}`;
      return { go: false, reason: why };
    }
  }
  return { go: true, reason: null };
}

const fmt = (n) => (Math.round(n * 10) / 10).toString();

export function describeQuota(q) {
  if (!q) return c.dim('unknown');
  const part = (w, label) =>
    w && w.usedPct != null ? `${label} ${fmt(100 - w.usedPct)}% left${w.resetsAt ? c.dim(` (resets ${relTime(w.resetsAt)})`) : ''}` : null;
  return [part(q.fiveHour, '5-hour'), part(q.week, 'week')].filter(Boolean).join(' · ') + (q.blocked ? c.red(' · LIMIT REACHED') : '');
}

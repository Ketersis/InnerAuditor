// A stand-in model for tests and for trying the Auditor without spending quota (--model fake).
// It "finds" one issue on the first source line it is shown, and keeps a pretend quota.
import { join } from 'node:path';
import { RUNS, readJson, writeJson } from '../util.mjs';

const QUOTA = join(RUNS, 'quota-fake.json');
const STEP = Number(process.env.AUDITOR_FAKE_STEP ?? 7);

export async function runTask({ prompt, schema, onActivity, signal }) {
  onActivity?.('Read (pretend)');
  const delay = Number(process.env.AUDITOR_FAKE_DELAY_MS ?? 0);
  if (delay) await new Promise((r) => setTimeout(r, delay));
  if (signal?.aborted) return { ok: false, error: 'stopped' };
  const q = currentQuota();
  q.fiveHour.usedPct = Math.min(100, q.fiveHour.usedPct + STEP);
  q.week.usedPct = Math.min(100, q.week.usedPct + STEP / 5);
  writeJson(QUOTA, q);
  const usage = { input: Math.round(prompt.length / 4), cached: 0, output: 400 };

  const m = prompt.match(/^## (.+)\n\n`{3,}\n\s*(\d+)\| (.*\S.*)$/m);
  if (schema.required.includes('verdict')) {
    return { ok: true, usage, quota: q, output: { verdict: 'confirmed', reason: 'Pretend check.', severity: null,
      file: m?.[1] ?? null, line: m ? Number(m[2]) : null, quote: m?.[3] ?? null } };
  }
  const findings = m
    ? [{
        title: `Pretend finding in ${m[1].split('/').pop()}`,
        severity: 'low',
        file: m[1],
        line: Number(m[2]),
        quote: m[3],
        trace: 'Pretend trace.',
        impact: 'Nobody; this is the fake model.',
        fix: 'Nothing to fix.',
        confidence: 'likely',
        known: null,
      }]
    : [];
  return {
    ok: true,
    usage,
    quota: q,
    output: { summary: 'Pretend audit by the fake model.', checked: ['Nothing, really.'], notCovered: ['Everything.'], findings },
  };
}

export async function readQuota() {
  return currentQuota();
}

function currentQuota() {
  return readJson(QUOTA) ?? { fiveHour: { usedPct: 10, resetsAt: null }, week: { usedPct: 5, resetsAt: null }, blocked: false, at: Date.now() };
}

export async function check() {
  return 'fake 1.0';
}

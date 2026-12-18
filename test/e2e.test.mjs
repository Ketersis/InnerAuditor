// Full runs against a throwaway git repo with the fake model: plan, pack, evidence check,
// register ids and sorting, report, coverage, incremental re-audit, stop, quota floor.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const AUDIT = fileURLToPath(new URL('../audit.mjs', import.meta.url));
let RUNS = '';
const freshRuns = () => (RUNS = mkdtempSync(join(tmpdir(), 'auditor-runs-')));
const issueFile = (id, title, severity, body, status = 'open') =>
  `---\nid: ${id}\ntitle: ${title}\nseverity: ${severity}\nstatus: ${status}\nfound: 2026-12-01\n---\n\n${body}\n`;
/** The register as one text: the index, then every issue file. */
const registerText = (dir) => {
  const folder = join(dir, 'docs/audits/issues');
  return readFileSync(join(dir, 'docs/audits/issues.md'), 'utf8') + '\n' +
    (existsSync(folder) ? readdirSync(folder).sort().map(f => `== ${f}\n` + readFileSync(join(folder, f), 'utf8')).join('\n') : '');
};

function makeApp(objectFormat) {
  const dir = mkdtempSync(join(tmpdir(), 'auditor-app-'));
  const w = (p, s) => {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), s);
  };
  w('src/pay/total.ts', 'export function total(x: number) {\n  return x * 1.12;\n}\n');
  w('src/ui/button.tsx', 'export const Button = () => null;\n');
  w('AGENTS.md', '# App\n\n## Rules\n\n- Money is computed on the server.\n');
  w('docs/audits/issues.md', '# Issues\n\n## Open\n\n- [A-007](issues/A-007.md) · Old high one · high\n- [A-009](issues/A-009.md) · Old low one · low\n');
  w('docs/audits/issues/A-007.md', issueFile('A-007', 'Old high one', 'high', 'Body.'));
  w('docs/audits/issues/A-009.md', issueFile('A-009', 'Old low one', 'low', 'Body.'));
  w('auditor.json', JSON.stringify({
    name: 'Test app',
    rules: ['AGENTS.md#Rules'],
    checks: [{ name: 'Always passes', run: 'node -e "process.exit(0)"' }],
    areas: [
      { id: 'ui', name: 'UI', risk: 'low', paths: ['src/ui/**'] },
      { id: 'pay', name: 'Pay', risk: 'high', paths: ['src/pay/**'] },
    ],
  }));
  const g = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' });
  g('init', '-q', ...(objectFormat ? ['--object-format=' + objectFormat] : []));
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'one');
  return { dir, w, g };
}

const env = () => ({ ...process.env, NO_COLOR: '1', AUDITOR_RUNS: RUNS });
const audit = (...args) => {
  try {
    return { code: 0, out: execFileSync('node', [AUDIT, ...args], { encoding: 'utf8', env: env(), stdio: 'pipe' }) };
  } catch (e) {
    return { code: e.status, out: (e.stdout ?? '') + (e.stderr ?? '') };
  }
};

function resetFakeQuota(five = 10) {
  freshRuns();
  writeFileSync(join(RUNS, 'quota-fake.json'), JSON.stringify({ fiveHour: { usedPct: five, resetsAt: 1 }, week: { usedPct: 5, resetsAt: 2 }, at: Date.now() }));
}

test('first run audits high risk first, writes register, report and coverage', () => {
  resetFakeQuota();
  const { dir } = makeApp();
  const r = audit(dir, '-m', 'fake');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Queue \(2\): pay·high, ui·low/);
  assert.match(r.out, /✓ Always passes/);
  assert.match(r.out, /2 of 2 areas audited/);

  const index = readFileSync(join(dir, 'docs/audits/issues.md'), 'utf8');
  // New low findings get A-010 and A-011, each in its own file; the index lists open issues worst first.
  const order = [...index.matchAll(/^- \[(A-\d+)\]/gm)].map((m) => m[1]);
  assert.deepEqual(order, ['A-007', 'A-009', 'A-010', 'A-011']);
  assert.match(index, /Open: 4 \(0 critical, 1 high, 0 medium, 3 low\)\. .*Next id: \*\*A-012\*\*/);
  const a10 = readFileSync(join(dir, 'docs/audits/issues/A-010.md'), 'utf8');
  assert.match(a10, /^---\nid: A-010\ntitle: .+\nseverity: low\nstatus: open\nfound: \d{4}-\d\d-\d\d\n---/);
  assert.match(a10, /`src\/pay\/total.ts:1`\. Nobody; this is the fake model\. Fix: Nothing to fix\..*\]\(\.\.\/\d{4}-\d\d-\d\d-auditor-pay\.md\)/);

  const cov = JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8'));
  assert.deepEqual(Object.keys(cov.areas).sort(), ['pay', 'ui']);
  assert.match(readFileSync(join(dir, 'docs/audits/coverage.md'), 'utf8'), /\| Pay \| high \| \d{4}-\d\d-\d\d \| `/);
  const reports = readdirSync(join(dir, 'docs/audits')).filter((f) => f.includes('-auditor-'));
  assert.equal(reports.length, 2);
  const rep = readFileSync(join(dir, 'docs/audits', reports.find((f) => f.includes('pay'))), 'utf8');
  assert.match(rep, /# Pay · audit/);
  assert.match(rep, /Scope: the whole area: 1 file\(s\)/);

  // Nothing changed: nothing to do.
  assert.match(audit(dir, '-m', 'fake').out, /Every area is audited at its latest code/);
});

test('second run audits only what changed, with the diff', () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  audit(dir, '-m', 'fake', '--no-checks');
  w('src/ui/button.tsx', 'export const Button = () => null;\nexport const Big = () => null;\n');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'two');
  const st = audit('status', dir, '--no-quota');
  assert.match(st.out, /ui\s+low\s+1\s+0k\s+1 line changed/);
  assert.match(st.out, /pay\s+high\s+1\s+0k\s+current/);
  const r = audit(dir, '-m', 'fake', '--no-checks');
  assert.match(r.out, /Queue \(1\): ui·low/);
  assert.match(r.out, /1 changed file, 1 line since/);
});

test('quota floor stops before an area that would cross it, and says why', () => {
  resetFakeQuota(60); // 40% left; past runs say an area costs 7%; keep 30%
  const past = { ok: true, kind: 'audit', provider: 'fake', model: 'fake', effort: null, cost: { fiveHour: 7, week: 1 } };
  writeFileSync(join(RUNS, 'runs.jsonl'), JSON.stringify(past) + '\n');
  const { dir } = makeApp();
  const r = audit(dir, '-m', 'fake', '--no-checks');
  assert.match(r.out, /1 of 2 areas audited; stopped because 5-hour quota: 33% left, an area takes about 7%, and you keep 30%/);
  assert.match(r.out, /Next time: ui is first in line/);
});

test('a stop request finishes the current area, then stops', async () => {
  resetFakeQuota();
  const { dir } = makeApp();
  const { spawn } = await import('node:child_process');
  const child = spawn('node', [AUDIT, dir, '-m', 'fake', '--no-checks'], { env: { ...env(), AUDITOR_FAKE_DELAY_MS: '3000' } });
  let out = '';
  let stop;
  child.stdout.on('data', d => {
    out += d;
    if (!stop && out.includes('Read (pretend)')) stop = audit('stop');
  });
  const code = await new Promise((r) => child.on('close', r));
  assert.equal(code, 0, out);
  assert.match(stop.out, /finishes the area it is on/);
  assert.match(out, /Stop requested: finishing this area/);
  assert.match(out, /1 of 2 areas audited; stopped because you asked to stop/);
  const cov = JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8'));
  assert.deepEqual(Object.keys(cov.areas), ['pay'], 'the finished area is saved');
  assert.ok(!existsSync(join(RUNS, 'STOP')), 'the request is cleared');
});

test('dry run writes nothing to the app', () => {
  resetFakeQuota();
  const { dir } = makeApp();
  const before = readFileSync(join(dir, 'docs/audits/issues.md'), 'utf8');
  const r = audit(dir, '-m', 'fake', '--no-checks', '--dry-run');
  assert.equal(r.code, 0, r.out);
  assert.equal(readFileSync(join(dir, 'docs/audits/issues.md'), 'utf8'), before);
  assert.ok(!existsSync(join(dir, 'docs/audits/coverage.json')));
});

test('verify downgrades a verdict with no supporting quote', () => {
  resetFakeQuota();
  const { dir } = makeApp();
  const r = audit('verify', dir, 'A-007', '-m', 'fake');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /unclear/);
  assert.match(readFileSync(join(dir, 'docs/audits/issues/A-007.md'), 'utf8'), /Body\.\n\nChecked \d{4}-\d\d-\d\d by fake: \*\*unclear\*\*/);
});

test('clear errors for common mistakes', () => {
  freshRuns();
  const { dir } = makeApp();
  assert.match(audit(dir).out, /Choose a model with --model/);
  assert.match(audit(dir, '-m', 'gpt9').out, /Don't know the model "gpt9"/);
  assert.match(audit(dir, '-m', 'fake', '-a', 'nope').out, /No area "nope". Areas: /);
  assert.match(audit(tmpdir(), '-m', 'fake').out, /No auditor.json/);
  assert.match(audit(dir, '-m', 'fake', '-e', 'huge').out, /--effort must be one of/);
});

test('init writes a starter config', () => {
  freshRuns();
  const { dir, w, g } = makeApp();
  w('src/pay/more.ts', 'export const more = 1;\n');
  g('add', '.');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'more');
  rmSync(join(dir, 'auditor.json'));
  const r = audit('init', dir);
  assert.equal(r.code, 0, r.out);
  const cfg = JSON.parse(readFileSync(join(dir, 'docs/audits/auditor.json'), 'utf8'));
  assert.deepEqual(cfg.areas.map((a) => [a.id, a.paths[0]]), [['pay', 'src/pay/**']], 'folders with one code file are too small for an area');
  assert.match(readFileSync(join(dir, 'docs/audits/issues.md'), 'utf8'), /\[A-007\]\(issues\/A-007\.md\) · Old high one/, 'an existing register is never replaced');
  assert.doesNotMatch(readFileSync(join(dir, 'docs/audits/README.md'), 'utf8'), /\{\{/);
  assert.match(audit('init', dir).out, /already exists/);
});

test('per-file tracking: files joining an area, uncommitted edits, only-listed files', () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  w('src/shared/fmt.ts', 'export const fmt = (n: number) => String(n);\n');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'shared helper, in no area yet');
  assert.equal(audit(dir, '-m', 'fake').code, 0);
  const cov = JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8'));
  assert.match(cov.areas.pay.files['src/pay/total.ts'].blob, /^[0-9a-f]{40}$/);
  assert.equal(cov.areas.pay.files['src/pay/total.ts'].shown, true);
  assert.match(audit('status', dir, '--no-quota').out, /src\/shared\/fmt\.ts {2}→ new folder/);

  // The map grows to include an old, unchanged file: the area is due again, for that file only.
  const cfg = JSON.parse(readFileSync(join(dir, 'auditor.json'), 'utf8'));
  cfg.areas[1].paths.push('src/shared/**');
  writeFileSync(join(dir, 'auditor.json'), JSON.stringify(cfg));
  let s = audit('status', dir, '--no-quota').out;
  assert.match(s, /pay .*changed.*\(1 new to the area\)/);
  assert.match(s, /ui .*current/);
  let r = audit(dir, '-m', 'fake');
  assert.equal(r.code, 0, r.out);
  const pack = readdirSync(join(RUNS, 'test-app')).filter((d) => d.includes('-pay-')).map((d) => readFileSync(join(RUNS, 'test-app', d, 'pack.md'), 'utf8')).find((p) => p.includes('joined the area'));
  assert.ok(pack, 'the message says a file joined the area');
  assert.match(pack, /## src\/shared\/fmt\.ts/, 'and shows it in full');
  assert.match(audit('status', dir, '--no-quota').out, /pay .*current/);

  // An uncommitted edit is due too: the record is the content the model read, not the commit.
  w('src/ui/button.tsx', 'export const Button = () => "x";\n');
  assert.match(audit('status', dir, '--no-quota').out, /ui .*changed/);
  assert.equal(audit(dir, '-m', 'fake').code, 0);
  assert.match(audit('status', dir, '--no-quota').out, /ui .*current/);
});

test('per-file tracking: a file only listed by name is shown on the next run of its area', () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  const cfg = JSON.parse(readFileSync(join(dir, 'auditor.json'), 'utf8'));
  cfg.context = { maxInlineChars: 200, maxFileChars: 200 };
  writeFileSync(join(dir, 'auditor.json'), JSON.stringify(cfg));
  w('src/pay/big.ts', `export const big = ${JSON.stringify('x'.repeat(400))};\n`);
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'add', '.');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'big');
  assert.equal(audit(dir, '-m', 'fake', '-a', 'pay').code, 0);
  const cov = JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8'));
  assert.equal(cov.areas.pay.files['src/pay/big.ts'].shown, false);
  assert.match(audit('status', dir, '--no-quota').out, /pay .*pending.*\(1 only listed so far\)/);
});

test('per-file tracking: coverage from before per-file records is rebuilt from its commit', () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  const head = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  w('docs/audits/coverage.json', JSON.stringify({ areas: { pay: { commit: head, date: '2026-12-01', model: 'fake', findings: 0 } } }));
  assert.match(audit('status', dir, '--no-quota').out, /pay .*legacy/);
  w('src/pay/total.ts', 'export function total(x: number) {\n  return x * 1.15;\n}\n');
  assert.match(audit('status', dir, '--no-quota').out, /pay .*2 lines changed/);
});

test('--full re-audits a changed area whole, not only its diff', () => {
  resetFakeQuota();
  const { dir, w } = makeApp();
  assert.equal(audit(dir, '-m', 'fake').code, 0);
  w('src/pay/total.ts', 'export function total(x: number) {\n  return x * 1.2;\n}\n');
  const r = audit(dir, '-m', 'fake', '-a', 'pay', '--full');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Pay · high risk · 1 file, in full/);
  const packs = readdirSync(join(RUNS, 'test-app')).filter((d) => d.includes('-pay-')).map((d) => readFileSync(join(RUNS, 'test-app', d, 'pack.md'), 'utf8'));
  assert.ok(packs.some((p) => p.includes('a full re-audit') && !p.includes('# What changed since the last audit')));
  assert.match(audit('status', dir, '--no-quota').out, /pay .*current/);
});

// Re-entry and failure paths use the CLI, including the real git index.
const logRows = () => readFileSync(join(RUNS, 'runs.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
const config = ({ dir, w }, update) => {
  const cfg = JSON.parse(readFileSync(join(dir, 'auditor.json'), 'utf8'));
  update(cfg);
  w('auditor.json', JSON.stringify(cfg));
};
const packs = id => readdirSync(join(RUNS, 'test-app')).filter(d => d.includes('-' + id + '-'))
  .map(d => readFileSync(join(RUNS, 'test-app', d, 'pack.md'), 'utf8'));

test('exact floor skips checks and verification. Dry run never runs app commands', () => {
  resetFakeQuota(70);
  const { dir } = makeApp();
  const r = audit(dir, '-m', 'fake');
  assert.match(r.out, /Checks skipped/);
  assert.doesNotMatch(r.out, /Always passes/);
  assert.match(audit('verify', dir, 'A-007', '-m', 'fake').out, /Verification stopped/);
  assert.ok(!existsSync(join(RUNS, 'runs.jsonl')));
  const dry = audit(dir, '-m', 'fake', '--dry-run', '--keep', '0');
  assert.equal(dry.code, 0, dry.out);
  assert.doesNotMatch(dry.out, /Always passes/);
  assert.ok(logRows().every(r => r.dryRun));
  assert.ok(!existsSync(join(dir, 'docs/audits/coverage.json')));
});

test('legacy map expansion picks up an existing helper and keeps old coverage unknown', () => {
  resetFakeQuota();
  const app = makeApp();
  const { dir, g, w } = app;
  w('src/shared.ts', 'export const shared = true;');
  g('add', 'src');
  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'add helper');
  const commit = g('rev-parse', 'HEAD').toString().trim();
  w('docs/audits/coverage.json', JSON.stringify({ areas: { pay: { commit, date: '2026-12-01', model: 'fake', findings: 0 } } }));
  config(app, cfg => cfg.areas[1].paths.push('src/shared.ts'));
  assert.match(audit('status', dir, '--no-quota').out, /pay .*1 new to the area/);
  assert.equal(audit(dir, '-a', 'pay', '-m', 'fake').code, 0);
  assert.match(packs('pay')[0], /## src\/shared.ts/);
  assert.doesNotMatch(packs('pay')[0], /## src\/pay\/total.ts/);
  const files = JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'))).areas.pay.files;
  assert.equal(files['src/pay/total.ts'].shown, null);
  assert.equal(files['src/shared.ts'].shown, true);
});

test('stable continuation fills gaps without repeating files or starving another area', () => {
  resetFakeQuota();
  const app = makeApp();
  const { dir, w, g } = app;
  w('src/pay/extra.ts', 'export const extra = "extra";\n');
  w('src/pay/binary.dat', 'binary\0data');
  g('add', 'src');
  config(app, cfg => { cfg.context = { maxInlineChars: 120 }; });
  assert.equal(audit(dir, '-m', 'fake', '-n', '1').code, 0);
  assert.match(audit('status', dir, '--no-quota').out, /pay .*pending/);
  assert.equal(audit(dir, '-m', 'fake', '-a', 'pay,pay').code, 0);
  const messages = packs('pay');
  assert.equal(messages.length, 2);
  for (const f of ['extra.ts', 'total.ts']) assert.equal(messages.filter(p => p.includes('## src/pay/' + f)).length, 1);
  const blocked = audit(dir, '-m', 'fake', '-a', 'pay');
  assert.match(blocked.out, /binary.dat · binary/);
  assert.doesNotMatch(blocked.out, /Always passes|is auditing/);
  assert.equal(logRows().length, 2);
  const next = audit(dir, '-m', 'fake', '-n', '1');
  assert.match(next.out, /Queue \(1\): ui/);
  config(app, cfg => { cfg.exclude = ['**/*.dat']; });
  assert.match(audit('status', dir, '--no-quota').out, /All 2 areas are current/);
});

test('renamed literal paths, unstaged deletion of last file and untracked code stay visible', () => {
  resetFakeQuota();
  const { dir, g, w } = makeApp();
  const pay = () => audit(dir, '-a', 'pay', '-m', 'fake', '--no-checks');
  assert.equal(pay().code, 0);
  g('mv', 'src/pay/total.ts', 'src/pay/[id].ts');
  w('outside.cts', 'const outside = 1;');
  const status = audit('status', dir, '--no-quota');
  assert.match(status.out, /1 removed/);
  assert.match(status.out, /1 new to the area/);
  assert.match(status.out, /outside.cts/);
  assert.equal(pay().code, 0);
  assert.ok(packs('pay').some(p => p.includes('total.ts (removed') && p.includes('## src/pay/[id].ts')));
  rmSync(join(dir, 'src/pay/[id].ts'));
  assert.match(audit('status', dir, '--no-quota').out, /1 removed/);
  assert.equal(pay().code, 0);
  assert.ok(packs('pay').some(p => p.includes('[id].ts (removed')));
  assert.doesNotMatch(audit('status', dir, '--no-quota').out, /1 removed/);
});

test('register refresh inside a sweep, repeated selection, --full, and verification evidence', () => {
  resetFakeQuota();
  const { dir } = makeApp();
  assert.equal(audit(dir, '-m', 'fake', '-a', 'pay,pay,ui').code, 0);
  assert.equal(logRows().length, 2);
  assert.match(packs('ui')[0], /A-010 · Pretend finding in total.ts/);
  assert.match(audit(dir, '-m', 'fake', '-a', 'pay', '--full').out, /held for review/);
  assert.deepEqual(logRows().at(-1).ids, []);
  const verify = audit('verify', dir, 'A-010', '-m', 'fake');
  assert.match(verify.out, /confirmed/);
  assert.match(verify.out, /src\/pay\/total.ts:1/);
  assert.doesNotMatch(audit('status', dir, '--no-quota').out, /Measured cost|raised|verification opinions/);
});

test('status separates audit costs, closed outcomes, unknown ids and verification', () => {
  freshRuns();
  const { dir } = makeApp();
  const base = { app: 'Test app', repository: realpathSync(dir), model: 'm', kind: 'audit', ok: true };
  const rows = [
    { ...base, cost: { fiveHour: 3 }, steps: 3, ids: ['A-007'] },
    { ...base, cost: { fiveHour: 7 }, steps: 5, ids: ['A-008'] },
    { ...base, cost: null, ids: ['A-009'] },
    { ...base, cost: { fiveHour: 80 }, dryRun: true, ids: ['A-010'] },
    { ...base, cost: { fiveHour: 90 }, kind: 'verify', verdict: 'unclear' },
  ];
  writeFileSync(join(RUNS, 'runs.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  const r = audit('status', dir, '--no-quota');
  assert.match(r.out, /5% of 5-hour · 2 measurements · 4 steps/);
  assert.match(r.out, /3 raised · 2 open .*1 unknown/);
  assert.match(r.out, /verification opinions .*1 unclear/);
});

test('interrupted publish resumes exactly once. It refuses to overwrite intervening edits', () => {
  resetFakeQuota();
  const app = makeApp();
  const { dir, w, g } = app;
  w('src/pay/second.ts', 'export const second = true;');
  g('add', 'src');
  config(app, cfg => { cfg.context = { maxInlineChars: 120 }; });
  // Fail the final coverage rename, after the register, report and table are visible.
  const loader = join(RUNS, 'interrupt.cjs');
  writeFileSync(loader, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to.endsWith('coverage.json')) process.exit(17);
      rename(from, to);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  assert.throws(() => execFileSync('node', ['-r', loader, AUDIT, dir, '-m', 'fake', '-a', 'pay'], { env: env() }), { status: 17 });
  const original = readFileSync(join(dir, 'docs/audits/issues.md'), 'utf8');
  assert.match(original, /A-010/);
  assert.match(audit('status', dir, '--no-quota').out, /Interrupted save/);
  w('docs/audits/issues.md', original + 'Manual edit.');
  assert.match(audit(dir, '-m', 'fake').out, /Recovery stopped/);
  assert.match(readFileSync(join(dir, 'docs/audits/issues.md'), 'utf8'), /Manual edit/);
  w('docs/audits/issues.md', original);
  const result = audit(dir, '-m', 'fake', '-a', 'pay', '--full');
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Recovered the interrupted save/);
  assert.equal(logRows().length, 2);
  assert.deepEqual(logRows().map(r => r.ids), [['A-010'], ['A-011']]);
  const messages = packs('pay');
  for (const f of ['second.ts', 'total.ts']) assert.equal(messages.filter(p => p.includes('## src/pay/' + f)).length, 1);
  assert.equal(readFileSync(join(dir, 'docs/audits/issues.md'), 'utf8').match(/\[A-010\]/g).length, 1);
  assert.equal(readdirSync(join(dir, 'docs/audits/issues')).filter(f => f === 'A-010.md').length, 1);
});

test('a change during the call fails the area and concurrent writers cannot start', async () => {
  resetFakeQuota();
  const { dir, w } = makeApp();
  const { spawn } = await import('node:child_process');
  const child = spawn('node', [AUDIT, dir, '-a', 'pay', '-m', 'fake'], { env: { ...env(), AUDITOR_FAKE_DELAY_MS: '2000' } });
  let out = '', changed = false;
  child.stdout.on('data', d => {
    out += d;
    if (!changed && out.includes('Read (pretend)')) {
      changed = true;
      w('src/pay/total.ts', 'export const total = 42;');
      out += audit('verify', dir, 'A-007', '-m', 'fake').out;
    }
  });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 1, out);
  assert.match(out, /already running/);
  assert.match(out, /source changed during audit/);
  assert.equal(logRows()[0].ok, false);
  assert.ok(!existsSync(join(dir, 'docs/audits/coverage.json')));
  assert.match(audit('status', dir, '--no-quota').out, /pay .*never audited/);
});

// ---- commit scans ----------------------------------------------------------

const commitAll = (g, msg) => g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', msg);

test('commit scan: one call for the change, recorded in its areas, so the sweep skips it', () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  audit(dir, '-m', 'fake', '--no-checks');
  w('src/pay/total.ts', 'export function total(x: number) {\n  return Math.round(x * 1.12);\n}\n');
  w('src/ui/button.tsx', 'export const Button = () => null;\nexport const Big = () => null;\n');
  w('src/pay/fee.ts', 'export const fee = 2;\nexport const cap = 50;\nexport const floor = 1;\nexport const min = 0;\n');
  w('docs/notes.md', 'Docs are not reviewed.\n');
  g('add', 'docs/notes.md', 'src/pay/fee.ts');
  commitAll(g, 'round the total');
  const r = audit('commit', dir, '-m', 'fake', '--no-checks', '--focus', 'security');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /commit scan/);
  assert.match(r.out, /Areas pay·high, ui·low · 3 files/);
  assert.match(r.out, /given the diff and 3 files in full/);
  assert.match(r.out, /1 finding/);
  assert.match(r.out, /Recorded as reviewed in: pay, ui/);

  const reports = readdirSync(join(dir, 'docs/audits')).filter(f => f.includes('-auditor-commit-'));
  assert.equal(reports.length, 1);
  const rep = readFileSync(join(dir, 'docs/audits', reports[0]), 'utf8');
  assert.match(rep, /# Commit scan · [0-9a-f]{8} · round the total/);
  assert.match(rep, /Areas: pay \(high\), ui \(low\)\. Focus: security\./);
  assert.match(rep, /Recorded as reviewed by a commit scan in: pay \(high\), ui \(low\)/);
  const pack = readFileSync(join(RUNS, 'test-app', readdirSync(join(RUNS, 'test-app')).find(d => d.includes('-commit-')), 'pack.md'), 'utf8');
  assert.match(pack, /# The diff/);
  assert.match(pack, /\+  return Math\.round/);
  assert.doesNotMatch(pack, /docs\/notes\.md/);
  assert.match(pack, /Look especially for: security/);

  // The fake model's finding, on the new file (the biggest change in the riskiest area), links the report.
  const issues = registerText(dir);
  assert.match(issues, /\[A-\d+\]\(issues\/A-\d+\.md\) · Pretend finding in fee\.ts · low/);
  assert.match(issues, /title: Pretend finding in fee\.ts\nseverity: low[\s\S]*`src\/pay\/fee\.ts:1`/);
  assert.ok(issues.includes('../' + reports[0]));

  const cov = JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8'));
  assert.deepEqual(cov.areas.pay.files['src/pay/total.ts'].via, 'commit');
  assert.equal(cov.areas.pay.files['src/pay/fee.ts'].via, 'commit');
  assert.equal(cov.areas.pay.scans.length, 1);
  assert.match(readFileSync(join(dir, 'docs/audits/coverage.md'), 'utf8'), /2 by commit scan \(last/);

  const st = audit('status', dir, '--no-quota');
  assert.match(st.out, /pay\s+high\s+2\s+0k\s+current .*\(2 by commit scan\)/);
  assert.match(st.out, /All 2 areas are current/);
  assert.match(audit(dir, '-m', 'fake', '--no-checks').out, /Every area is audited at its latest code/);

  // A full audit of the area shows the file in full again, and the mark goes.
  audit(dir, '-m', 'fake', '--no-checks', '-a', 'pay', '--full');
  const after = JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8'));
  assert.equal(after.areas.pay.files['src/pay/total.ts'].via, undefined);
  assert.equal(after.areas.pay.scans.length, 1);
});

test('commit scan: ranges, uncommitted edits, never-audited areas and nothing to review', () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  const first = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  audit(dir, '-m', 'fake', '--no-checks', '-a', 'pay');
  w('src/ui/button.tsx', 'export const Button = () => 1;\n');
  commitAll(g, 'ui two');
  w('src/pay/total.ts', 'export function total(x: number) {\n  return x * 1.13;\n}\n');
  commitAll(g, 'pay three');
  w('src/pay/total.ts', 'export function total(x: number) {\n  return x * 1.14;\n}\n'); // uncommitted

  assert.match(audit('commit', dir, 'nope', '-m', 'fake').out, /No commit "nope"/);
  assert.match(audit('commit', dir, `${first}..HEAD~1`, '-m', 'fake').out, /reviews up to the current checkout/);
  assert.match(audit('commit', dir, 'HEAD', '-m', 'fake', '-a', 'pay').out, /not commit scans/);
  assert.match(audit('commit', '-m', 'fake').out, /Which app\?/);

  const r = audit('commit', dir, `${first}..`, '-m', 'fake', '--no-checks', '--dry-run');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2 commits · uncommitted edits in 1 file/);
  assert.match(r.out, /pay three/);
  assert.ok(!existsSync(join(dir, 'docs/audits/coverage.json')) ||
    !readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8').includes('"via"'), 'dry run records nothing');

  const real = audit('commit', dir, `${first}..`, '-m', 'fake', '--no-checks');
  assert.equal(real.code, 0, real.out);
  assert.match(real.out, /Recorded as reviewed in: pay/);
  assert.match(real.out, /Never audited as a whole, so not recorded: ui/);
  const cov = JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8'));
  assert.equal(cov.areas.ui, undefined);
  assert.equal(cov.areas.pay.files['src/pay/total.ts'].via, 'commit'); // the uncommitted content was what it read

  g('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qam', 'pay four');
  w('README.md', '# Docs only\n');
  g('add', 'README.md');
  commitAll(g, 'docs');
  assert.match(audit('commit', dir, '-m', 'fake', '--no-checks').out, /Nothing to review/);
});

test('commit scan: a removed file leaves its area record; files too big to show stay due', () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  const long = (n) => 'export function total(x: number) {\n' + '  // padding\n'.repeat(400) + `  return x * ${n};\n}\n`;
  w('src/pay/tax.ts', 'export const tax = 0.12;\n');
  w('src/pay/total.ts', long(1));
  g('add', '.');
  commitAll(g, 'tax');
  audit(dir, '-m', 'fake', '--no-checks');
  g('rm', '-q', 'src/pay/tax.ts');
  w('src/pay/total.ts', long(2));
  const cfg = JSON.parse(readFileSync(join(dir, 'auditor.json'), 'utf8'));
  cfg.context = { maxInlineChars: 4000, maxFileChars: 60000 };
  writeFileSync(join(dir, 'auditor.json'), JSON.stringify(cfg));
  commitAll(g, 'drop tax, long total');
  const r = audit('commit', dir, '-m', 'fake', '--no-checks');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /1 as diff only/);
  assert.match(r.out, /seen as diff only stay due/);
  const cov = JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8'));
  assert.equal(cov.areas.pay.files['src/pay/tax.ts'], undefined);
  assert.equal(cov.areas.pay.files['src/pay/total.ts'].via, undefined);
  assert.match(audit('status', dir, '--no-quota').out, /pay\s+high.*lines changed/);
});

test('resuming a matching commit scan publishes it once', () => {
  resetFakeQuota();
  const { dir } = makeApp();
  const loader = join(RUNS, 'interrupt.cjs');
  writeFileSync(loader, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to.endsWith('coverage.json')) process.exit(17);
      rename(from, to);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const args = ['commit', dir, '-m', 'fake', '--no-checks'];
  assert.throws(() => execFileSync('node', ['-r', loader, AUDIT, ...args], { env: env() }), { status: 17 });
  const result = audit(...args);
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Recovered the interrupted save/);
  assert.equal(logRows().filter(r => r.kind === 'commit').length, 1, result.out);
  assert.equal(readdirSync(join(dir, 'docs/audits')).filter(f => f.includes('-auditor-commit-')).length, 1);
});

test('sweeps keep removals due until the full deletion diff fits', () => {
  resetFakeQuota();
  const app = makeApp();
  const { dir, w, g } = app;
  const gone = 'src/pay/gone.ts';
  w(gone, '// Removed source\n'.repeat(50));
  g('add', gone);
  commitAll(g, 'add removable file');
  const pay = () => audit(dir, '-a', 'pay', '-m', 'fake', '--no-checks');
  assert.equal(pay().code, 0);
  g('rm', '-q', gone);
  w('src/pay/total.ts', 'export const total = 42;\n');
  commitAll(g, 'remove file and update total');
  config(app, cfg => { cfg.context = { maxInlineChars: 100 }; });
  const partial = pay();
  assert.equal(partial.code, 0, partial.out);
  const coverage = () => JSON.parse(readFileSync(join(dir, 'docs/audits/coverage.json'), 'utf8')).areas.pay.files;
  assert.ok(coverage()[gone], 'a removal omitted from the pack stays due');
  for (const file of readdirSync(join(dir, 'docs/audits')).filter(f => f.includes('-auditor-pay'))) {
    assert.doesNotMatch(readFileSync(join(dir, 'docs/audits', file), 'utf8'), /Removed paths reviewed:/);
  }
  config(app, cfg => { cfg.context.maxInlineChars = 5000; });
  assert.equal(pay().code, 0);
  assert.equal(coverage()[gone], undefined);
  assert.ok(packs('pay').some(pack => pack.includes('-// Removed source')));
});

test('a commit scan rejects a newly changed path during review', async () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  w('src/pay/total.ts', 'export const total = 2;\n');
  commitAll(g, 'update pay');
  const { spawn } = await import('node:child_process');
  const child = spawn('node', [AUDIT, 'commit', dir, '-m', 'fake', '--no-checks'],
    { env: { ...env(), AUDITOR_FAKE_DELAY_MS: '1500' } });
  let out = '', changed = false;
  child.stdout.on('data', data => {
    out += data;
    if (!changed && out.includes('Read (pretend)')) {
      changed = true;
      w('src/ui/button.tsx', 'export const Button = () => 2;\n');
    }
  });
  child.stderr.on('data', data => { out += data; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 1, out);
  assert.match(out, /source changed during the scan/);
  assert.ok(!existsSync(join(dir, 'docs/audits/coverage.json')));
});

test('Git clean filters do not hide changes to audited source', () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  const file = 'src/pay/total.ts';
  w('.gitattributes', file + ' ident\n');
  w(file, 'export const total = 1; // $Id: old $\n');
  g('add', '.gitattributes', file);
  commitAll(g, 'configure clean filter');
  const pay = () => audit(dir, '-a', 'pay', '-m', 'fake', '--no-checks');
  assert.equal(pay().code, 0);
  w(file, 'export const total = 1; // $Id: new $\n');
  assert.equal(g('diff', 'HEAD', '--', file).toString(), '');
  const status = audit('status', dir, '--no-quota');
  assert.match(status.out, /pay\s+high.*lines? changed/);
  assert.equal(pay().code, 0);
  assert.ok(packs('pay').some(pack => pack.includes('$Id: new $')));
});

test('planning rechecks the exact configuration it parsed', () => {
  resetFakeQuota();
  for (const command of [[], ['commit']]) {
    const { dir } = makeApp();
    const loader = join(RUNS, 'edit-config.cjs');
    const appConfig = join(dir, 'auditor.json');
    writeFileSync(loader, `
      const fs = require('node:fs');
      const read = fs.readFileSync;
      fs.readFileSync = (path, ...args) => {
        const text = read(path, ...args);
        if (path === ${JSON.stringify(appConfig)} && !String(text).includes('Changed name')) {
          const cfg = JSON.parse(text);
          cfg.name = 'Changed name';
          fs.writeFileSync(path, JSON.stringify(cfg));
        }
        return text;
      };
      require('node:module').syncBuiltinESMExports();
    `);
    assert.throws(() => execFileSync('node', ['-r', loader, AUDIT, ...command, dir, '-m', 'fake', '--no-checks'],
      { env: env(), encoding: 'utf8', stdio: 'pipe' }), error => {
      assert.equal(error.status, 2, error.stdout + error.stderr);
      assert.match(error.stdout + error.stderr, /Source changed after planning/);
      return true;
    });
    assert.ok(!existsSync(join(dir, 'docs/audits/coverage.json')));
  }
});

test('commit scans show a staged deletion even when a local copy remains', () => {
  resetFakeQuota();
  const { dir, g, w } = makeApp();
  w('src/ui/button.tsx', 'export const Button = () => 1;\n');
  commitAll(g, 'modify button');
  g('rm', '--cached', '-q', 'src/pay/total.ts');
  assert.ok(existsSync(join(dir, 'src/pay/total.ts')));
  const result = audit('commit', dir, '-m', 'fake', '--no-checks');
  assert.equal(result.code, 0, result.out);
  const root = join(RUNS, 'test-app');
  const pack = readFileSync(join(root, readdirSync(root).find(name => name.includes('-commit-')), 'pack.md'), 'utf8');
  assert.match(pack, /src\/pay\/total\.ts \(removed/);
  assert.match(pack, /\+\+\+ \/dev\/null/);
  assert.doesNotMatch(pack, /^## src\/pay\/total\.ts$/m);
});

test('verification preserves the answer and withholds stale verdicts', async () => {
  resetFakeQuota();
  const { dir, w } = makeApp();
  w('docs/audits/issues/A-007.md', issueFile('A-007', 'Old high one', 'high', 'Check `src/pay/total.ts:1`.'));
  const { spawn } = await import('node:child_process');
  const child = spawn('node', [AUDIT, 'verify', dir, 'A-007', '-m', 'fake'],
    { env: { ...env(), AUDITOR_FAKE_DELAY_MS: '1500' } });
  let out = '', changed = false;
  child.stdout.on('data', data => {
    out += data;
    if (!changed && out.includes('Read (pretend)')) {
      changed = true;
      w('src/pay/total.ts', 'export function total(x: number) {\n  return 0;\n}\n');
    }
  });
  child.stderr.on('data', data => { out += data; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 2, out);
  assert.match(out, /Source or rules changed during verification/);
  assert.doesNotMatch(registerText(dir), /Checked .* by fake/);
  const root = join(RUNS, 'test-app');
  const work = readdirSync(root).find(name => name.includes('-verify-'));
  assert.equal(JSON.parse(readFileSync(join(root, work, 'answer.json'), 'utf8')).verdict, 'confirmed');
});

test('status excludes same-name repositories and unattributed history', () => {
  freshRuns();
  const { dir } = makeApp();
  const other = makeApp();
  const base = { app: 'Test app', kind: 'audit', ok: true, model: 'local-model', ids: ['A-007'] };
  const rows = [
    { ...base, repository: realpathSync(dir), cost: { fiveHour: 5 } },
    { ...base, repository: realpathSync(other.dir), cost: { fiveHour: 90 }, ids: ['A-999'] },
    { ...base, kind: 'verify', model: 'other-model', repository: realpathSync(other.dir), verdict: 'confirmed' },
    { ...base, model: 'legacy-model', cost: { fiveHour: 80 } },
  ];
  writeFileSync(join(RUNS, 'runs.jsonl'), rows.map(r => JSON.stringify(r)).join('\n'));
  const result = audit('status', dir, '--no-quota');
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /local-model\s+5% of 5-hour · 1 measurement/);
  assert.match(result.out, /local-model · 1 raised · 1 open/);
  assert.doesNotMatch(result.out, /other-model|legacy-model/);
});

test('interrupted lock acquisition and recovery can be retried', () => {
  freshRuns();
  const stalePid = Number(execFileSync('node', ['-p', 'process.pid'], { encoding: 'utf8' }));
  const active = join(RUNS, 'active.json');
  writeFileSync(active, JSON.stringify({ pid: stalePid }));
  writeFileSync(active + '.recover', JSON.stringify({ pid: stalePid }));
  const { dir } = makeApp();
  const result = audit('solve', dir, 'A-007', 'Reviewed.', '-m', 'fake');
  assert.equal(result.code, 0, result.out);
  assert.ok(!existsSync(active));
  mkdirSync(active);
  const next = audit('solve', dir, 'A-009', 'Reviewed.', '-m', 'fake');
  assert.equal(next.code, 0, next.out);
  assert.ok(!existsSync(active));
});

test('publication preserves coverage edited during staging or replacement', () => {
  for (const hook of ['report', 'replace']) {
    resetFakeQuota();
    const { dir, w } = makeApp();
    const coverage = join(dir, 'docs/audits/coverage.json');
    w('docs/audits/coverage.json', '{"areas":{}}');
    const newer = '{"areas":{},"manual":true}';
    const loader = join(RUNS, 'edit-coverage.cjs');
    writeFileSync(loader, `
      const fs = require('node:fs');
      const exists = fs.existsSync;
      const write = fs.writeFileSync;
      let changed = false;
      const edit = () => {
        if (!changed) write(${JSON.stringify(coverage)}, ${JSON.stringify(newer)});
        changed = true;
      };
      fs.existsSync = path => {
        if (${JSON.stringify(hook)} === 'report' && String(path).includes('-auditor-commit-')) edit();
        return exists(path);
      };
      fs.writeFileSync = (path, ...args) => {
        if (${JSON.stringify(hook)} === 'replace' && String(path).startsWith(${JSON.stringify(coverage + '.tmp-')})) edit();
        return write(path, ...args);
      };
      require('node:module').syncBuiltinESMExports();
    `);
    assert.throws(() => execFileSync('node', ['-r', loader, AUDIT, 'commit', dir, '-m', 'fake', '--no-checks'],
      { env: env(), stdio: 'pipe', encoding: 'utf8' }), error => {
      assert.equal(error.status, 2, error.stdout + error.stderr);
      assert.match(error.stdout + error.stderr, /Recovery stopped.*coverage\.json changed/);
      return true;
    });
    assert.equal(readFileSync(coverage, 'utf8'), newer);
  }
});

test('a second Ctrl+C during final commit validation prevents publication', () => {
  resetFakeQuota();
  const { dir, w, g } = makeApp();
  const base = g('rev-parse', 'HEAD').toString().trim();
  w('src/pay/total.ts', 'export const total = 2;\n');
  commitAll(g, 'update pay');
  const loader = join(RUNS, 'abort-commit.cjs');
  writeFileSync(loader, `
    const children = require('node:child_process');
    const spawn = children.spawn;
    let calls = 0;
    children.spawn = (exe, args, options) => {
      const child = spawn(exe, args, options);
      if (exe === 'git' && args.includes('--name-only') && args.at(-1) === ${JSON.stringify(base)} && ++calls === 3) {
        child.once('close', () => { process.emit('SIGINT'); process.emit('SIGINT'); });
      }
      return child;
    };
    require('node:module').syncBuiltinESMExports();
  `);
  assert.throws(() => execFileSync('node', ['-r', loader, AUDIT, 'commit', dir, base + '..', '-m', 'fake', '--no-checks'],
    { env: env(), stdio: 'pipe', encoding: 'utf8' }), error => {
    assert.equal(error.status, 130, error.stdout + error.stderr);
    assert.match(error.stdout, /Aborting/);
    return true;
  });
  assert.ok(!existsSync(join(dir, 'docs/audits/coverage.json')));
  assert.equal(logRows().at(-1).error, 'aborted');
});

test('triage rejects dry runs before editing the register', () => {
  freshRuns();
  const { dir } = makeApp();
  const path = join(dir, 'docs/audits/issues.md');
  const before = readFileSync(path, 'utf8');
  for (const command of ['solve', 'accept', 'reject']) {
    const result = audit(command, dir, 'A-007', 'Review line.', '-m', 'fake', '--dry-run');
    assert.equal(result.code, 2, result.out);
    assert.match(result.out, /does not support --dry-run/);
    assert.equal(readFileSync(path, 'utf8'), before);
  }
});

test('root commit scans use the repository object format', () => {
  resetFakeQuota();
  const { dir, g } = makeApp('sha256');
  assert.equal(g('rev-parse', '--show-object-format').toString().trim(), 'sha256');
  const result = audit('commit', dir, '-m', 'fake', '--no-checks');
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Change \(start\)\.\.[a-f0-9]{8}/);
  assert.match(result.out, /2 files in full/);
});

test('init produces a loadable map for root and singleton code', () => {
  resetFakeQuota();
  const dir = mkdtempSync(join(tmpdir(), 'auditor-init-small-'));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@test', ...args], { stdio: 'pipe' });
  git('init', '-q');
  writeFileSync(join(dir, 'server.ts'), 'export const port = 1;\n');
  mkdirSync(join(dir, 'client'));
  writeFileSync(join(dir, 'client', 'index.js'), 'export const id = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'small repo');
  const init = audit('init', dir, '-m', 'fake');
  assert.equal(init.code, 0, init.out);
  const status = audit('status', dir, '-m', 'fake', '--no-quota');
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /code file is in an area or excluded/);
});

test('commit reports distinguish diff-only coverage from a dry run', () => {
  resetFakeQuota();
  const app = makeApp();
  const { dir, w, g } = app;
  const first = audit(dir, '-a', 'pay', '-m', 'fake', '--no-checks');
  assert.equal(first.code, 0, first.out);
  w('src/pay/total.ts', 'export const total = 123;\n' + '// padding\n'.repeat(40));
  commitAll(g, 'long pay source');
  config(app, cfg => { cfg.context = { maxFileChars: 100 }; });
  const result = audit('commit', dir, '-m', 'fake', '--no-checks');
  assert.equal(result.code, 0, result.out);
  const docs = join(dir, 'docs/audits');
  const report = readFileSync(join(docs, readdirSync(docs).find(file => file.includes('-auditor-commit-'))), 'utf8');
  assert.match(report, /Touched pay.*file coverage was not updated/);
  assert.match(report, /Diff-only files stay due/);
  const dry = audit('commit', dir, '-m', 'fake', '--dry-run');
  assert.equal(dry.code, 0, dry.out);
  const dryDocs = join(RUNS, 'test-app', 'dry-run');
  assert.match(readFileSync(join(dryDocs, readdirSync(dryDocs)[0]), 'utf8'), /Dry run: coverage was not updated/);
});

test('register commands: convert an old file, add, index --check, solve', () => {
  freshRuns();
  const { dir, w } = makeApp();
  rmSync(join(dir, 'docs/audits/issues'), { recursive: true });
  w('docs/audits/issues.md', '# Issues\n\nOpen: 1. Next id: **A-008**.\n\n## Open\n\n### A-007 · Old high one · high\n\nBody.\n\n## Solved\n\n- A-001 · Fixed.\n');
  assert.match(audit('solve', dir, 'A-007', 'x').out, /old single-file register[\s\S]*audit convert/);
  let r = audit('convert', dir);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /2 issues: 1 open, 0 accepted, 0 rejected, 1 solved/);
  r = audit('add', dir, 'medium', 'Found by hand', 'Where `src/pay/total.ts:2`.');
  assert.match(r.out, /A-008 added: docs\/audits\/issues\/A-008\.md/);
  assert.match(audit('add', dir, 'huge', 'x').out, /Severity must be one of/);
  assert.equal(audit('index', dir, '--check').code, 0);
  w('docs/audits/issues.md', 'stale\n');
  assert.equal(audit('index', dir, '--check').code, 1);
  assert.match(audit('index', dir).out, /Rebuilt docs\/audits\/issues\.md\. Open: 2/);
  assert.match(audit('solve', dir, 'A-008', 'Fixed in 1.0.').out, /A-008 → solved\. Open: 1 \(0 critical, 1 high, 0 medium, 0 low\)/);
  assert.match(readFileSync(join(dir, 'docs/audits/issues/A-008.md'), 'utf8'), /## Solved · \d{4}-\d\d-\d\d\n\nFixed in 1\.0\.\n$/);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { matches } from '../src/glob.mjs';
import { checkQuote, reviewFindings, auditSchema, validAnswer } from '../src/findings.mjs';
import { costBetween, decide, estimate } from '../src/quota.mjs';
import { parseRegister } from '../src/register.mjs';
import { numbered, readRule } from '../src/pack.mjs';
import { runShell } from '../src/util.mjs';

test('glob: **, *, braces, plain folders', () => {
  assert.ok(matches('src/features/caja/a.ts', 'src/features/{caja,sales}/**'));
  assert.ok(matches('src/features/sales/x/y.tsx', 'src/features/{caja,sales}/**'));
  assert.ok(!matches('src/features/team/a.ts', 'src/features/{caja,sales}/**'));
  assert.ok(matches('supabase/migrations/2026_visit_seal.sql', 'supabase/migrations/*{visit,stamp}*'));
  assert.ok(!matches('supabase/migrations/old/2026_visit.sql', 'supabase/migrations/*visit*'));
  assert.ok(matches('a/b/c.md', '**/*.md'));
  assert.ok(matches('c.md', '**/*.md'));
  assert.ok(matches('src/lib/seal.ts', 'src/lib/seal.ts'));
  assert.ok(matches('src/lib/x/y.ts', 'src/lib'));
  assert.ok(!matches('src/library.ts', 'src/lib'));
  assert.ok(matches('src/lib/useAppActive.ts', 'src/lib/use*.ts'));
  assert.ok(matches('src/lib/monitoring.web.ts', 'src/lib/{monitoring,monitoring.web}.ts'));
});

test('quote check: finds, corrects the line, rejects inventions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'auditor-'));
  writeFileSync(join(dir, 'a.ts'), 'const a = 1;\nfunction total(x) {\n  return x * 1.12;\n}\n');
  assert.deepEqual(checkQuote(dir, 'a.ts', 3, 'return x * 1.12;'), { ok: true, file: 'a.ts', line: 3, note: null });
  assert.equal(checkQuote(dir, join(dir, 'a.ts'), 3, 'return x * 1.12;').file, 'a.ts', 'absolute paths become repo paths');
  const moved = checkQuote(dir, 'a.ts', 10, 'function total(x) {\n  return x * 1.12;');
  assert.equal(moved.ok, true);
  assert.equal(moved.line, 2);
  assert.match(moved.note, /corrected/);
  assert.equal(checkQuote(dir, 'a.ts', 3, '  3| return x * 1.12;').ok, true, 'line-number prefix is ignored');
  assert.equal(checkQuote(dir, 'a.ts', 3, 'return x * 1.15;').ok, false);
  assert.equal(checkQuote(dir, 'missing.ts', 1, 'x').ok, false);
  assert.equal(checkQuote(dir, '../outside.ts', 1, 'x').ok, false);
});

test('quote first, keep independent neighbours and flag exact repeats and closed ids', () => {
  const app = mkdtempSync(join(tmpdir(), 'auditor-'));
  writeFileSync(join(app, 'x.ts'), 'one();\r\ntwo();\r\none();\r\n');
  const f = { title: 'A', file: 'x.ts', line: 1, quote: 'one();', trace: 'path', impact: 'harm', fix: 'fix', known: null };
  const findings = [{ ...f, quote: 'one' }, f, { ...f, quote: 'two();', line: 2 }, f, { ...f, known: 'B1' }];
  const result = reviewFindings({ app }, findings, new Set(['x.ts']), [], [{ id: 'B1', text: 'B1 · old' }]);
  assert.deepEqual(result.fresh.map(x => x.line), [1, 2]);
  assert.equal(result.dropped.length, 3);
  assert.match(result.dropped.at(-1).dropNote, /closed/);
  assert.equal(checkQuote(app, 'x.ts', 7, 'one();').ok, false);
  assert.equal(checkQuote(app, 'x.ts', 1, 'one();', new Set()).ok, false);
  assert.equal(checkQuote(app, '.', 1, 'one();').ok, false);
  const schema = auditSchema(['low']);
  const a = { checked: [], notCovered: [], summary: 'done', findings: [] };
  assert.equal(validAnswer(a, schema), true);
  assert.equal(validAnswer({ ...a, findings: null }, schema), false);
  assert.equal(validAnswer({ ...a, findings: [f] }, schema), false);
});

test('quota: floor, estimate, reset windows', () => {
  const q = (five, week) => ({ fiveHour: { usedPct: five, resetsAt: 1 }, week: { usedPct: week, resetsAt: 2 } });
  const keep = { fiveHour: 30, week: 20 };
  assert.equal(decide(q(10, 10), { fiveHour: 20, week: 2 }, keep).go, true);
  const no = decide(q(55, 10), { fiveHour: 20, week: 2 }, keep);
  assert.equal(no.go, false);
  assert.match(no.reason, /5-hour quota: 45% left, an area takes about 20%/);
  assert.equal(decide(q(10, 79), null, keep).go, true);
  assert.equal(decide(q(10, 81), null, keep).go, false);
  assert.equal(decide(null, null, keep).go, false);
  assert.equal(decide({ ...q(0, 0), blocked: true }, null, keep).go, false);

  assert.deepEqual(costBetween(q(10, 5), q(16.5, 6)), { fiveHour: 6.5, week: 1 });
  const reset = { fiveHour: { usedPct: 3, resetsAt: 99 }, week: { usedPct: 6, resetsAt: 2 } };
  assert.equal(costBetween(q(10, 5), reset).fiveHour, null, 'a reset in between gives no measurement');

  const log = [
    { ok: true, kind: 'audit', provider: 'codex', model: 'm', effort: 'high', cost: { fiveHour: 10, week: 2 } },
    { ok: true, kind: 'audit', provider: 'codex', model: 'm', effort: 'medium', cost: { fiveHour: 4, week: 1 } },
    { ok: true, kind: 'audit', provider: 'codex', model: 'm', effort: 'medium', cost: { fiveHour: 6, week: 1 } },
    { ok: false, kind: 'audit', provider: 'codex', model: 'm', effort: 'medium', cost: { fiveHour: 50, week: 9 } },
  ];
  assert.equal(estimate(log, { provider: 'codex', model: 'm', effort: 'medium' }).fiveHour, 5);
  assert.equal(estimate(log, { provider: 'codex', model: 'm', effort: 'low' }).fiveHour, 6, 'falls back to any effort');
  assert.equal(estimate(log, { provider: 'claude', model: 'm', effort: 'low' }), null);
});

test('register parsing: entries, sections, highest id', () => {
  const text = [
    '# Audit issues', '', 'Intro mentioning A-200 in passing.', '', '## Open', '',
    '### A-076 · Hoy leaks revenue · high', '', 'Body one.', '',
    '### A-001 · FTP deploys · medium', '', 'Body two.', '',
    '## Solved', '', '- A-150 · old one', '',
  ].join('\n');
  const r = parseRegister(text, { idPrefix: 'A-' });
  assert.deepEqual(r.entries.map((e) => [e.id, e.severity, e.section]), [
    ['A-076', 'high', '## Open'],
    ['A-001', 'medium', '## Open'],
  ]);
  assert.equal(r.entries[0].body, 'Body one.');
  assert.equal(r.maxId, 200, 'any mention counts, so ids are never reused');
});

test('pack helpers: rule sections and line numbers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'auditor-'));
  writeFileSync(join(dir, 'AGENTS.md'), '# T\n\n## Start\n\nno\n\n## Non-negotiables (all)\n\n- one\n\n### Sub\n\nkept\n\n## How\n\nno\n');
  const rule = readRule({ app: dir }, 'AGENTS.md#Non-negotiables');
  assert.match(rule, /^## Non-negotiables/);
  assert.match(rule, /kept/);
  assert.doesNotMatch(rule, /## How/);
  assert.equal(numbered('a\nb'), '1| a\n2| b');
});

test('register: new entries land after their severity peers, in an empty section too', async () => {
  const { addEntries } = await import('../src/register.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'auditor-'));
  const cfg = { app: dir, name: 'T', register: { path: 'issues.md', idPrefix: 'A-', idDigits: 3, openHeading: '## Open', severities: ['critical', 'high', 'medium', 'low'] } };
  writeFileSync(join(dir, 'issues.md'), '# I\n\n## Open\n\n## Solved\n\n- A-004 · gone\n');
  assert.deepEqual(addEntries(cfg, [{ title: 'Low one', severity: 'low', body: 'b' }, { title: 'High one', severity: 'high', body: 'b' }]), ['A-006', 'A-005']);
  addEntries(cfg, [{ title: 'Medium one', severity: 'medium', body: 'b' }]);
  const text = (await import('node:fs')).readFileSync(join(dir, 'issues.md'), 'utf8');
  assert.deepEqual([...text.matchAll(/### (A-\d+) · (\w+)/g)].map((m) => `${m[1]} ${m[2]}`), ['A-005 High', 'A-007 Medium', 'A-006 Low']);
  assert.ok(text.indexOf('A-006') < text.indexOf('## Solved'));
  assert.doesNotMatch(text, /\n\n\n/, 'no double blank lines');
});

test('register: keeps CRLF line endings', async () => {
  const { addEntries } = await import('../src/register.mjs');
  const fs = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'auditor-'));
  const cfg = { app: dir, name: 'T', register: { path: 'issues.md', idPrefix: 'A-', idDigits: 3, openHeading: '## Open', severities: ['high', 'low'] } };
  fs.writeFileSync(join(dir, 'issues.md'), '# I\r\n\r\n## Open\r\n\r\n### A-001 · One · high\r\n\r\nB.\r\n');
  addEntries(cfg, [{ title: 'Two', severity: 'low', body: 'b' }]);
  const text = fs.readFileSync(join(dir, 'issues.md'), 'utf8');
  assert.doesNotMatch(text.replace(/\r\n/g, ''), /\n/, 'no bare LF');
  assert.match(text, /### A-002 · Two · low/);
});

test('register: older ids, accepted list, summary line, next id not counted as used', async () => {
  const fs = await import('node:fs');
  const { addEntries, acceptedEntries } = await import('../src/register.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'auditor-'));
  const reg = { path: 'issues.md', idPrefix: 'PT-A', idDigits: 2, openHeading: '## Open', acceptedHeading: '## Accepted', severities: ['critical', 'high', 'medium', 'low'] };
  const cfg = { app: dir, name: 'T', register: reg };
  fs.writeFileSync(join(dir, 'issues.md'), [
    '# Audit issues', '', 'Rules in `README.md`. Open: 9 (stale). Next id: **PT-A41**.', '', '## Open', '',
    '### PT-A40 · Newest · low', '', 'Body.', '',
    '### K-sync5 · One recovery copy · low', '', 'Waiting on a decision.', '',
    '## Accepted', '', '- **K-sync1 · Combining lists can bring back a show · accepted.** Nothing is lost.', '- **S1 · Key in the bundle · accepted.** Public key.', 'Loose text, not an entry.', '',
    '## Solved', '', '- PT-A22–PT-A35 · fixed', '',
  ].join('\n'));
  const r = parseRegister(fs.readFileSync(join(dir, 'issues.md'), 'utf8'), reg);
  assert.deepEqual(r.entries.filter((e) => e.section === '## Open').map((e) => e.id), ['PT-A40', 'K-sync5']);
  assert.equal(r.maxId, 40, 'the summary\'s "Next id" is not an id in use');
  assert.deepEqual(acceptedEntries(cfg).map((e) => e.id), ['K-sync1', 'S1']);
  assert.deepEqual(addEntries(cfg, [{ title: 'New', severity: 'medium', body: 'B.' }]), ['PT-A41']);
  const text = fs.readFileSync(join(dir, 'issues.md'), 'utf8');
  assert.match(text, /Open: 3 \(0 critical, 0 high, 1 medium, 2 low\)\. Next id: \*\*PT-A42\*\*\./);
  assert.ok(text.indexOf('PT-A41 · New') < text.indexOf('PT-A40 · Newest'), 'medium goes before low');
});

test('coverage: code files in no area are reported, excluded and non-code ones are not', async () => {
  const { uncoveredFiles } = await import('../src/coverage.mjs');
  const cfg = { exclude: ['scripts/**'], areas: [{ paths: ['src/a/**'], exclude: ['src/a/gen.ts'] }] };
  const tracked = ['src/a/x.ts', 'src/a/gen.ts', 'src/b/y.tsx', 'scripts/dev.mjs', 'README.md', 'app.json'];
  assert.deepEqual(uncoveredFiles(cfg, tracked), ['src/a/gen.ts', 'src/b/y.tsx']);
});

test('map health: gaps with a likely area, empty areas, dead globs, oversized areas', async () => {
  const { mapHealth } = await import('../src/coverage.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'auditor-'));
  for (const [f, n] of [['src/a/x.ts', 10], ['src/a/new.ts', 10], ['src/big/y.ts', 500], ['src/c/z.ts', 10]]) {
    (await import('node:fs')).mkdirSync(join(dir, f, '..'), { recursive: true });
    writeFileSync(join(dir, f), 'x'.repeat(n));
  }
  const tracked = ['src/a/x.ts', 'src/a/new.ts', 'src/big/y.ts', 'src/c/z.ts'];
  const cfg = {
    app: dir, exclude: [], context: { maxInlineChars: 100 },
    areas: [
      { id: 'a', paths: ['src/a/x.ts', 'src/a/old.ts'] },
      { id: 'big', paths: ['src/big/**'] },
      { id: 'gone', paths: ['src/gone/**'] },
    ],
  };
  const h = mapHealth(cfg, tracked);
  assert.deepEqual(h.uncovered, [{ file: 'src/a/new.ts', suggest: 'a' }, { file: 'src/c/z.ts', suggest: null }]);
  assert.deepEqual(h.empty, ['gone']);
  assert.deepEqual(h.deadGlobs, [['a', 'src/a/old.ts']]);
  assert.deepEqual(h.oversized.map((o) => o.id), ['big']);
});

test('register: rejected section and where each id sits', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { idSections, rejectedEntries } = await import('../src/register.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'auditor-reg-'));
  mkdirSync(join(dir, 'docs/audits'), { recursive: true });
  writeFileSync(join(dir, 'docs/audits/issues.md'), '# I\n\nOpen: 1. Next id: **A-005**.\n\n## Open\n\n### A-004 · Still here · low\n\nBody A-001.\n\n## Accepted\n\n- **A-002 · Trade-off.** Why.\n\n## Rejected\n\n- **A-003 · Not a bug · rejected 2026-12-12.** The server checks it.\n\n## Solved\n\n- A-001 · Fixed in 1.2.\n');
  const cfg = { app: dir, register: { path: 'docs/audits/issues.md', idPrefix: 'A-', idDigits: 3, openHeading: '## Open', acceptedHeading: '## Accepted', rejectedHeading: '## Rejected', severities: ['critical', 'high', 'medium', 'low'] } };
  assert.deepEqual(rejectedEntries(cfg).map((e) => e.id), ['A-003']);
  const w = idSections(cfg);
  assert.equal(w.get('A-004'), 'open');
  assert.equal(w.get('A-002'), 'accepted');
  assert.equal(w.get('A-003'), 'rejected');
  assert.equal(w.get('A-001'), 'solved');
});

test('quota uses independent window samples and ignores dry runs, resets and drops', () => {
  const opts = { provider: 'fake', model: 'fake', effort: null };
  const run = (fiveHour, week) => ({ ...opts, kind: 'audit', ok: true, cost: { fiveHour, week } });
  const est = estimate([run(3, null), run(5, -1), run(null, 2), { ...run(90, 90), dryRun: true }], opts);
  assert.equal(est.fiveHour, 4);
  assert.equal(est.week, 2);
  const q = (five, week) => ({ fiveHour: { usedPct: five }, week: { usedPct: week } });
  assert.deepEqual(costBetween(q(10, 10), q(9, null)), { fiveHour: null, week: null });
  const keep = { fiveHour: 30, week: 20 };
  assert.equal(decide(q(66, 78), est, keep).go, true);
  assert.equal(decide(q(66, 80), null, keep).go, false);
  assert.equal(decide(q(10, null), null, keep).go, false);
  assert.equal(decide(null, null, { fiveHour: 0, week: 0 }).go, true);
});

test('new entries and notes preserve CRLF, reserved ids and section boundaries', async () => {
  const { prepareRegister } = await import('../src/register.mjs');
  const app = mkdtempSync(join(tmpdir(), 'auditor-'));
  const cfg = { app, register: { path: 'issues.md', openHeading: '## Open', severities: ['low'], idPrefix: 'A-', idDigits: 3 } };
  writeFileSync(join(app, 'issues.md'), 'Open: 1 (1 low). Next id: **A-020**.\r\n## Open\r\n### A-005 · Old · low\r\nBody\r\n## Solved\r\n');
  const reg = prepareRegister(cfg, [{ title: 'A\n## Open', severity: 'low', body: 'details' }], [{ id: 'A-005', note: 'info\n## Solved' }]);
  assert.deepEqual(reg.ids, ['A-020']);
  assert.doesNotMatch(reg.text.replaceAll('\r\n', ''), /\n/);
  assert.deepEqual(parseRegister(reg.text, cfg.register).entries.map(e => e.section), ['## Open', '## Open']);
});

test('known evidence attaches to an open id. Invalid targets remain visible', () => {
  const app = mkdtempSync(join(tmpdir(), 'auditor-'));
  writeFileSync(join(app, 'a.ts'), 'work();');
  const f = { file: 'a.ts', line: 1, quote: 'work();', trace: 'path', title: 'new evidence', impact: 'harm', fix: 'fix' };
  const out = reviewFindings({ app }, [{ ...f, known: 'B2' }, { ...f, known: 'b1' }], new Set(['a.ts']), [{ id: 'B1', title: 'old', body: '' }], []);
  assert.equal(out.fresh.length, 0);
  assert.equal(out.addsToKnown[0].known, 'B1');
  assert.match(out.dropped[0].dropNote, /unknown open id/);
});

test('register: solve, accept and reject move an open entry and recount the summary', async () => {
  const { mkdirSync, readFileSync } = await import('node:fs');
  const { moveEntry } = await import('../src/register.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'auditor-move-'));
  mkdirSync(join(dir, 'docs/audits'), { recursive: true });
  const file = join(dir, 'docs/audits/issues.md');
  writeFileSync(file, '# I\r\n\r\nOpen: 3 (0 critical, 1 high, 1 medium, 1 low). Next id: **A-004**.\r\n\r\n## Open\r\n\r\n### A-001 · Bad · high\r\n\r\nBody.\r\n\r\n### A-002 · Meh · medium\r\n\r\nBody.\r\n\r\n### A-003 · Odd · low\r\n\r\nBody.\r\n\r\n## Accepted\r\n\r\n## Rejected\r\n\r\n## Solved\r\n\r\n- A-000 · Old.\r\n');
  const cfg = { app: dir, register: { path: 'docs/audits/issues.md', idPrefix: 'A-', idDigits: 3, openHeading: '## Open', acceptedHeading: '## Accepted', rejectedHeading: '## Rejected', solvedHeading: '## Solved', severities: ['critical', 'high', 'medium', 'low'] } };
  assert.equal(moveEntry(cfg, 'A-001', 'solved', 'Fixed in 1.1. Checked: tests.'), 'Open: 2 (0 critical, 0 high, 1 medium, 1 low)');
  moveEntry(cfg, 'A-002', 'accepted', 'Owner, 2026-12-13: by design.');
  moveEntry(cfg, 'A-003', 'rejected', 'The server checks it.');
  const out = readFileSync(file, 'utf8');
  assert.ok(!/[^\r]\n/.test(out), 'keeps CRLF');
  assert.match(out, /Open: 0 \(0 critical, 0 high, 0 medium, 0 low\)\. Next id: \*\*A-004\*\*/);
  assert.match(out, /## Solved\r\n\r\n- A-001 · Fixed in 1\.1\. Checked: tests\.\r\n\r\n- A-000 · Old\./);
  assert.match(out, /- \*\*A-002 · Meh\.\*\* Owner/);
  assert.match(out, /- \*\*A-003 · Odd\.\*\* The server/);
  assert.ok(!out.includes('### A-00'));
  assert.throws(() => moveEntry(cfg, 'A-001', 'solved', 'again'), /under solved, not open/);
  assert.throws(() => moveEntry(cfg, 'A-009', 'solved', 'x'), /isn't an entry/);
});

test('an area audit keeps the commit-scan mark on files it did not show again', async () => {
  const { fileRecord } = await import('../src/coverage.mjs');
  const row = {
    status: 'changed',
    files: ['a.ts', 'b.ts'],
    blobs: new Map([['a.ts', 'A2'], ['b.ts', 'B1']]),
    sourceBlobs: new Map([['a.ts', 'A2'], ['b.ts', 'B1']]),
    record: { 'a.ts': { blob: 'A1', shown: true }, 'b.ts': { blob: 'B1', source: 'B1', shown: true, via: 'commit' } },
  };
  assert.deepEqual(fileRecord(row, ['a.ts']), {
    'a.ts': { blob: 'A2', source: 'A2', shown: true },
    'b.ts': { blob: 'B1', source: 'B1', shown: true, via: 'commit' },
  });
  assert.deepEqual(fileRecord(row, ['a.ts', 'b.ts'])['b.ts'], { blob: 'B1', source: 'B1', shown: true });
});

test('timed out and aborted processes release inherited output pipes', async () => {
  const command = process.platform === 'win32' ? 'ping -n 5 127.0.0.1' : 'sleep 4 & echo started; wait';
  for (const mode of ['timeout', 'abort']) {
    const abort = new AbortController();
    const start = Date.now();
    const result = await runShell(command, {
      signal: abort.signal,
      timeoutMs: mode === 'timeout' ? 1200 : 6000,
      onLine: (line) => {
        if (mode === 'abort' && line.trim()) abort.abort();
      },
    });
    assert.match(result.stdout, /127\.0\.0\.1|started/);
    assert.equal(result.timedOut, mode === 'timeout');
    assert.ok(Date.now() - start < 3000, mode + ' waited for inherited pipes');
  }
});

test('Claude checks subscription login with the scrubbed request environment', async () => {
  const { subscriptionEnv } = await import('../src/providers/claude.mjs');
  const inherited = {
    Path: 'test-directory', CLAUDE_CONFIG_DIR: 'test-config',
    anthropic_api_key: 'test-key', ANTHROPIC_BASE_URL: 'test-url',
    ANTHROPIC_PROFILE: 'test-profile', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_OAUTH_TOKEN: 'test-token',
  };
  const login = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' };
  const status = (account) => async (_bin, args, opts) => {
    assert.deepEqual(args.slice(0, 2), ['auth', 'status']);
    assert.deepEqual(opts.env, { Path: 'test-directory', CLAUDE_CONFIG_DIR: 'test-config' });
    assert.equal(opts.cwd, 'test-cwd');
    return { code: 0, stdout: JSON.stringify(account) };
  };
  assert.deepEqual(await subscriptionEnv({ cwd: 'test-cwd' }, status(login), inherited), {
    Path: 'test-directory', CLAUDE_CONFIG_DIR: 'test-config',
  });
  for (const account of [
    { ...login, authMethod: 'api_key' }, { ...login, apiProvider: 'bedrock' },
    { ...login, subscriptionType: null }, { ...login, loggedIn: false },
  ]) {
    await assert.rejects(subscriptionEnv({ cwd: 'test-cwd' }, status(account), inherited), /subscription/);
  }
});

test('Codex discovery skips Windows npm shims', { skip: process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'auditor-codex-'));
  const native = join(dir, 'native');
  mkdirSync(native);
  const shim = join(dir, 'codex.cmd');
  const exe = join(native, 'codex.exe');
  writeFileSync(shim, '');
  writeFileSync(exe, '');
  assert.equal(discoverCodex(dir, [dir, native], shim), exe);
});

test('Codex quota windows are classified by duration', async () => {
  const { quotaFromResponse } = await import('../src/providers/codex.mjs');
  const weekly = { usedPercent: 43, resetsAt: 42, windowDurationMins: 10080 };
  const short = { usedPercent: 12, resetsAt: 2, windowDurationMins: 300 };
  const read = (primary, secondary) => quotaFromResponse({ rateLimits: { primary, secondary, planType: 'pro' } });
  const onlyWeekly = read(weekly, null);
  assert.equal(onlyWeekly.fiveHour, null);
  assert.deepEqual(onlyWeekly.week, { usedPct: 43, resetsAt: 42 });
  assert.deepEqual(read(weekly, short).fiveHour, { usedPct: 12, resetsAt: 2 });
  assert.equal(read({ ...short, windowDurationMins: 60 }, null).fiveHour, null);
  assert.equal(read(short, null).week, null);
});

test('Codex accepts a completed turn after a reconnect notice', async () => {
  const { taskResult } = await import('../src/providers/codex.mjs');
  const work = mkdtempSync(join(tmpdir(), 'auditor-codex-result-'));
  const answer = join(work, 'last.json');
  writeFileSync(answer, '{"summary":"Finished"}');
  const notice = JSON.stringify({ type: 'error', message: 'Reconnecting' });
  const complete = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 3 } });
  const failed = JSON.stringify({ type: 'turn.failed', error: { message: 'Failed' } });
  const succeeded = { code: 0, stdout: notice + '\n' + complete, stderr: '' };
  assert.deepEqual(taskResult(succeeded, answer).output, { summary: 'Finished' });
  assert.equal(taskResult(succeeded, answer).usage.input, 3);
  assert.equal(taskResult({ ...succeeded, code: 1 }, answer).ok, false);
  assert.equal(taskResult({ ...succeeded, stdout: succeeded.stdout + '\n' + failed }, answer).error, 'Failed');
  assert.equal(taskResult({ ...succeeded, stdout: notice }, answer).error, 'Reconnecting');
});

test('closed issue titles match independently of the closing rationale', async () => {
  const { acceptedEntries, rejectedEntries } = await import('../src/register.mjs');
  const app = mkdtempSync(join(tmpdir(), 'auditor-closed-'));
  writeFileSync(join(app, 'a.ts'), 'run();');
  writeFileSync(join(app, 'issues.md'), [
    '## Accepted', '- **A-01 · A false start.** Intentional.',
    '## Rejected', '- **A-02 · No further work.** Reviewed.', '',
  ].join('\n'));
  const cfg = { app, register: { path: 'issues.md', idPrefix: 'A-', acceptedHeading: '## Accepted', rejectedHeading: '## Rejected' } };
  const finding = { file: 'a.ts', line: 1, quote: 'run();', trace: 'path', impact: 'harm', fix: 'fix', known: null };
  const { fresh, dropped } = reviewFindings(cfg,
    [{ ...finding, title: 'A false start' }, { ...finding, title: 'No further work.' }],
    new Set(['a.ts']), [], [...acceptedEntries(cfg), ...rejectedEntries(cfg)]);
  assert.equal(fresh.length, 0);
  assert.match(dropped[0].dropNote, /A-01/);
  assert.match(dropped[1].dropNote, /A-02/);
});

test('rule section boundaries ignore Markdown code fences', () => {
  const app = mkdtempSync(join(tmpdir(), 'auditor-rules-'));
  const lines = [
    '~~~md', '## Rules', 'wrong section', '~~~',
    '## Rules', '   ````sh', '# install', '```', '## also an example', '````',
    'Rule after the example.', '## Other', 'Outside.',
  ];
  writeFileSync(join(app, 'rules.md'), lines.join('\r\n'));
  assert.equal(readRule({ app }, 'rules.md#Rules'), lines.slice(4, 11).join('\n'));
});

test('parent lookup refuses a shallow boundary', async () => {
  const { head, parentOf } = await import('../src/git.mjs');
  const repo = mkdtempSync(join(tmpdir(), 'auditor-history-'));
  const shallow = mkdtempSync(join(tmpdir(), 'auditor-shallow-'));
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@test', ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('commit', '-qm', 'root', '--allow-empty');
  git('commit', '-qm', 'child', '--allow-empty');
  git('clone', '-q', '--depth', '1', pathToFileURL(repo).href, shallow);
  await assert.rejects(parentOf(shallow, await head(shallow)), /shallow.*deepen/i);
});

test('closing an issue keeps fenced register examples together', async () => {
  const { moveEntry, openEntries } = await import('../src/register.mjs');
  const app = mkdtempSync(join(tmpdir(), 'auditor-register-'));
  const cfg = { app, register: { path: 'issues.md', idPrefix: 'A-', idDigits: 2,
    openHeading: '## Open', solvedHeading: '## Solved', severities: ['low'] } };
  const lines = [
    '# Issues', '', 'Open: 2 (2 low). Next id: **A-03**.', '', '## Open', '',
    '### A-01 · Example · low', '', '~~~md', '## Solved', '### A-02 · Example text · low',
    'example body', '~~~', '', '### A-02 · Real issue · low', '', 'Still open.', '', '## Solved', '',
  ];
  const path = join(app, 'issues.md');
  writeFileSync(path, lines.join('\r\n'));
  moveEntry(cfg, 'A-01', 'solved', 'Reviewed the example.');
  const out = readFileSync(path, 'utf8');
  assert.doesNotMatch(out, /~~~|example body|Example text/);
  assert.match(out, /Open: 1 \(1 low\)/);
  assert.deepEqual(openEntries(cfg).map(e => e.title), ['Real issue']);
  assert.match(out, /## Solved\r\n\r\n- A-01/);
});

test('closed register entries recognize configured numeric prefixes', async () => {
  const { acceptedEntries, rejectedEntries, idSections } = await import('../src/register.mjs');
  const app = mkdtempSync(join(tmpdir(), 'auditor-prefix-'));
  const cfg = { app, register: { path: 'issues.md', idPrefix: '2026-', idDigits: 3,
    openHeading: '## Open', acceptedHeading: '## Accepted', rejectedHeading: '## Rejected' } };
  const lines = [
    '## Open', '### 2026-003 · Still open · low', 'Body.',
    '## Accepted', '- **2026-001 · Intentional.** Why.', '- **K-sync1 · Legacy.** Why.',
    '## Rejected', '- **2026-002 · Inaccurate.** Why.',
  ];
  writeFileSync(join(app, 'issues.md'), lines.join('\n'));
  assert.deepEqual(acceptedEntries(cfg).map(e => e.id), ['2026-001', 'K-sync1']);
  assert.deepEqual(rejectedEntries(cfg).map(e => e.id), ['2026-002']);
  assert.deepEqual([...idSections(cfg)], [
    ['2026-003', 'open'], ['2026-001', 'accepted'], ['K-sync1', 'accepted'], ['2026-002', 'rejected'],
  ]);
});

test('Windows Codex discovery excludes the launch directory and relative PATH', { skip: process.platform !== 'win32' }, () => {
  const launch = mkdtempSync(join(tmpdir(), 'auditor-launch-'));
  const installed = mkdtempSync(join(tmpdir(), 'auditor-native-'));
  mkdirSync(join(launch, 'relative'));
  writeFileSync(join(launch, 'codex.exe'), '');
  writeFileSync(join(launch, 'relative', 'codex.exe'), '');
  const exe = join(installed, 'codex.exe');
  writeFileSync(exe, '');
  assert.equal(discoverCodex(launch, [launch, 'relative', installed], 'codex.exe'), exe);
});

function discoverCodex(cwd, entries, override) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (['PATH', 'AUDITOR_CODEX', 'AUDITOR_RUNS'].includes(name.toUpperCase())) delete env[name];
  }
  env.Path = entries.join(';');
  env.AUDITOR_CODEX = override;
  env.AUDITOR_RUNS = cwd;
  const provider = new URL('../src/providers/codex.mjs', import.meta.url).href;
  const source = 'const provider = await import(' + JSON.stringify(provider) + '); console.log(await provider.bin());';
  return execFileSync(process.execPath, ['--input-type=module', '-e', source], { cwd, env, encoding: 'utf8' }).trim();
}

test('closing one issue preserves blank lines elsewhere', async () => {
  const { moveEntry } = await import('../src/register.mjs');
  const app = mkdtempSync(join(tmpdir(), 'auditor-spacing-'));
  const path = join(app, 'issues.md');
  const cfg = { app, register: { path: 'issues.md', idPrefix: 'A-', idDigits: 2,
    openHeading: '## Open', solvedHeading: '## Solved', severities: ['low'] } };
  const unchanged = '### A-02 · Another · low\r\n\r\n~~~\r\none\r\n\r\n\r\ntwo\r\n~~~\r\n\r\n';
  writeFileSync(path, '# Issues\r\n\r\n## Open\r\n\r\n### A-01 · Done · low\r\n\r\nReview.\r\n\r\n' +
    unchanged + '## Solved\r\n\r\n- A-03 · Earlier.\r\n');
  moveEntry(cfg, 'A-01', 'solved', 'Fixed.');
  assert.ok(readFileSync(path, 'utf8').includes(unchanged));
});

test('quote checking prefers literal source with a number and pipe', () => {
  const app = mkdtempSync(join(tmpdir(), 'auditor-quotes-'));
  writeFileSync(join(app, 'a.ts'), '1| x\nx\n');
  assert.deepEqual(checkQuote(app, 'a.ts', 1, '1| x'),
    { ok: true, file: 'a.ts', line: 1, note: null });
  assert.equal(checkQuote(app, 'a.ts', 2, '2| x').line, 2);
});

test('wildcards work inside glob brace alternatives', () => {
  assert.equal(matches('src/a.js', 'src/{*.js,*.ts}'), true);
  assert.equal(matches('src/a.ts', 'src/{*.js,*.ts}'), true);
  assert.equal(matches('src/sub/a.js', 'src/{*.js,*.ts}'), false);
  assert.equal(matches('src/ver2.ts', 'src/{ver?.ts,stable.ts}'), true);
  assert.equal(matches('src/ver22.ts', 'src/{ver?.ts,stable.ts}'), false);
});

test('numstat counts files with Git-quoted paths', async () => {
  const { changedLines } = await import('../src/git.mjs');
  const app = mkdtempSync(join(tmpdir(), 'auditor-numstat-'));
  const git = (args, input) => execFileSync('git', ['-C', app, ...args], { input, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(['init', '-q']);
  const path = 'odd\tname.ts';
  const blob = git(['hash-object', '-w', '--stdin'], 'first\nsecond\n');
  const tree = git(['mktree', '-z'], '100644 blob ' + blob + '\t' + path + '\0');
  const lines = await changedLines(app, tree, [path]);
  assert.equal(lines.get(path), 2);
});

test('custom solved headings count as solved', async () => {
  const { idSections } = await import('../src/register.mjs');
  const app = mkdtempSync(join(tmpdir(), 'auditor-solved-'));
  writeFileSync(join(app, 'issues.md'), '## Completed\n\n- A-001 · Fixed.\n');
  const cfg = { app, register: { path: 'issues.md', idPrefix: 'A-', solvedHeading: '## Completed' } };
  assert.equal(idSections(cfg).get('A-001'), 'solved');
});

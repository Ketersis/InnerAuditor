// The smaller commands: status, verify, init, stop, and the register's: solve/accept/reject, add, index, convert.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { Activity } from './activity.mjs';
import { CONFIG_PLACES, appPath, loadApp, resolveModel } from './config.mjs';
import { pendingPath } from './save.mjs';
import { createControl, lock, requestStop } from './control.mjs';
import { CODE, describeHealth, loadCoverage, mapHealth, plan, reviewedSource } from './coverage.mjs';
import { checkQuote, validAnswer, verifySchema } from './findings.mjs';
import * as git from './git.mjs';
import { matchAny } from './glob.mjs';
import { buildVerifyPack, planSources, prompt } from './pack.mjs';
import { providers, provider, initialQuota } from './providers/index.mjs';
import { costBetween, decide, describeQuota, estimate, logRun, measured, median, readLog } from './quota.mjs';
import { convert as convertRegister } from './convert.mjs';
import { addEntries, appendNote, idSections, indexState, moveEntry, openEntries, readRegister, registerDir, writeIndex } from './register.mjs';
import { ROOT, RUNS, UserError, c, duration, plural, readText, say, slug, today, tokens, warn, writeAtomic, writeJson } from './util.mjs';
import { sevColor } from './audit.mjs';

// ---- status ----------------------------------------------------------------

export async function status(appArg, opts) {
  const cfg = loadApp(appArg);
  const interrupted = existsSync(pendingPath(cfg));
  if (interrupted) warn('Interrupted save. Resume a normal audit before trusting these counts.');
  const tracked = await git.trackedFiles(cfg.app);
  const rows = await plan(cfg, loadCoverage(cfg), tracked);
  say(c.bold(`Auditor · ${cfg.name}`) + c.dim(`  ${cfg.app}`));
  say('');
  const w = Math.max(...rows.map((r) => r.area.id.length), 4);
  say(c.dim(`  ${'area'.padEnd(w)}  risk    files   size   status          last audit`));
  let nextId;
  let gaps = 0;
  for (const r of rows) {
    const preview = r.legacy && r.status === 'current';
    const { actionable, blocked, deferred } = planSources(cfg, preview ? { ...r, status: 'full' } : r);
    if (!nextId && actionable && r.status !== 'current') nextId = r.area.id;
    if (r.legacy) gaps++;
    const st =
      r.status === 'never'
        ? c.yellow('never audited'.padEnd(13))
        : r.status === 'changed'
          ? c.yellow((r.changed.size ? `${plural(r.changedTotal, 'line')} changed` : 'pending').padEnd(13))
          : r.legacy ? c.yellow('legacy'.padEnd(13)) : c.green('current'.padEnd(13));
    const last = r.last ? `${r.last.date} · ${r.last.model}${r.last.effort ? ` ${r.last.effort}` : ''} · ${r.last.findings} found` : '';
    const next = r.area.id === nextId ? c.cyan(' ← next') : '';
    const lost =
      (r.removed.length ? c.yellow(` (${r.removed.length} removed)`) : '') +
      (r.legacy ? c.yellow(` (${r.legacy} files with unknown coverage)`) : '') +
      (deferred.length ? c.yellow(` (${deferred.length} would need another pass)`) : '') +
      (r.lostCommit ? c.yellow(' (no record and its commit is gone: full re-audit)') : '') +
      (r.fresh?.size ? c.yellow(` (${r.fresh.size} new to the area)`) : '') +
      (r.unseen?.length ? c.dim(` (${r.unseen.length} only listed so far)`) : '') +
      (viaScan(r) ? c.dim(` (${viaScan(r)} by commit scan)`) : '');
    const kb = r.files.reduce((s, f) => s + sizeOf(join(cfg.app, f)), 0) / 1024;
    const size = kb >= 1024 ? `${(kb / 1024).toFixed(1)}M` : `${Math.round(kb)}k`;
    say(`  ${r.area.id.padEnd(w)}  ${r.area.risk.padEnd(6)}  ${String(r.files.length).padStart(5)}  ${size.padStart(5)}   ${st.padEnd(15 + (st.length - stripLen(st)))} ${c.dim(last)}${lost}${next}`);
    for (const b of blocked) warn((preview ? '  Full review would block ' : '  Blocked ') + b.file + ' · ' + b.reason + '. Adjust context or exclude deliberately.');
  }
  const pending = rows.filter((r) => r.status !== 'current').length;
  say('');
  const health = describeHealth(mapHealth(cfg, tracked, await git.untrackedFiles(cfg.app)), cfg);
  say(pending ? `${pending} of ${rows.length} areas to audit.` : gaps || health.length || interrupted ? 'No queued changes. Review coverage below.' : c.green(`All ${rows.length} areas are current.`));
  if (gaps) warn('Legacy records compare commits only. Check the original reports and map. Use -a <id> --full to establish coverage.');
  say('');
  if (health.length) {
    say(c.yellow('Map:'));
    for (const l of health) say(l.startsWith('  ') ? c.dim(l) : `  ${l}`);
  } else {
    say(c.dim('Map: every code file is in an area or excluded; every area and path matches files.'));
  }

  if (health.length) say('Next, review the map in auditor.json before auditing.');
  if (nextId) say(`Next runnable area is ${nextId}. Run audit "${cfg.app}" -m sol -e medium to continue.`);
  else if (pending) warn('No runnable area. Resolve the file or map warnings above.');
  const open = openEntries(cfg);
  const urgent = open.filter(e => ['critical','high'].includes(e.severity));
  say(`Register: ${open.length} open.` + (urgent.length ? ' Review critical/high first: ' + urgent.map(e => e.id).join(', ') : ''));
  if (!pending && !gaps && !health.length && !interrupted) say('Next, triage held findings and commit the audit files.');
  if (opts.quota !== false) {
    say('');
    for (const name of ['codex', 'claude']) {
      const p = providers[name];
      try {
        const q = await p.readQuota({ cacheOnly: true });
        say(`  ${name.padEnd(7)} ${describeQuota(q)}${name === 'claude' ? ' (recent cache only)' : ''}`);
      } catch (e) {
        say(`  ${name.padEnd(7)} ${e instanceof UserError ? e.message : describeQuota(null)}`);
      }
    }
  }
  const history = readLog().filter(r => r.repository === cfg.repository && r.ok && !r.dryRun && r.provider !== 'fake' && r.model !== 'fake');
  const audits = history.filter(r => r.kind === 'audit');
  const groups = new Map();
  for (const r of audits) {
    const k = r.model + (r.effort ? ' · ' + r.effort : '');
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const scans = history.filter(r => r.kind === 'commit');
  for (const [title, set] of [['one area', groups], ['one commit scan', groupBy(scans)]]) {
  if (set.size) say(c.dim(`\n  Measured cost of ${title} (median of past runs):`));
  for (const [k, rs] of set) {
    const xs = rs.map(r => r.cost?.fiveHour).filter(measured);
    const steps = rs.map(r => r.steps).filter(Number.isFinite);
    say(c.dim(`    ${k.padEnd(26)} ${median(xs) ?? '?'}% of 5-hour · ${plural(xs.length, 'measurement')}` +
      (steps.length ? ` · ${median(steps)} steps (${steps.length} measured)` : ' · steps unrecorded') + (xs.length > 1 ? ` · observed ${Math.min(...xs)}–${Math.max(...xs)}%` : '')));
  }
  }
  const where = idSections(cfg);
  for (const model of new Set(history.map(r => r.model))) {
    const runs = [...audits, ...scans].filter(r => r.model === model);
    const ids = new Set(runs.flatMap(r => r.ids ?? []));
    const missing = runs.filter(r => !r.ids).reduce((n, r) => n + (r.findings ?? 0), 0);
    if (missing) say(`  ${model} · ${missing} historical findings without logged ids. Outcomes unknown.`);
    if (ids.size) {
      const counts = { open: 0, solved: 0, accepted: 0, rejected: 0, unknown: 0 };
      for (const id of ids) {
        const section = where.get(id);
        counts[Object.hasOwn(counts, section) ? section : 'unknown']++;
      }
      say(`  ${model} · ${ids.size} raised · ` + Object.entries(counts).map(([k, v]) => v + ' ' + k).join(' · '));
    }
    const checks = history.filter(r => r.kind === 'verify' && r.model === model);
    if (checks.length) say('  ' + model + ' verification opinions · ' +
      ['confirmed', 'rejected', 'unclear'].map(v => checks.filter(r => r.verdict === v).length + ' ' + v).join(' · '));
  }
  return 0;
}

const viaScan = (r) => r.files.filter(f => r.record?.[f]?.via === 'commit' && reviewedSource(r.record[f]) === r.sourceBlobs.get(f)).length;
const groupBy = (runs) => {
  const out = new Map();
  for (const r of runs) {
    const k = r.model + (r.effort ? ' · ' + r.effort : '');
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(r);
  }
  return out;
};
const stripLen = (s) => s.replace(/\x1b\[[0-9;]*m/g, '').length;
const sizeOf = (p) => {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};

// ---- verify ----------------------------------------------------------------

/** audit solve|accept|reject <app> <id> "<line>": close an open entry in the register. */
export function move(to, appArg, id, line) {
  if (!id || !line) throw new UserError(`Usage: audit ${to === 'solved' ? 'solve' : to === 'accepted' ? 'accept' : 'reject'} <app> <id> "<one line>"`);
  const cfg = loadApp(appArg);
  const unlock = lock(cfg.app);
  try {
    if (existsSync(pendingPath(cfg))) throw new UserError('Interrupted save. Resume an audit before editing the register.');
    const summary = moveEntry(cfg, id, to, line);
    say(`${id} → ${to}${summary ? `. ${summary}` : ''}`);
    return 0;
  } finally {
    unlock();
  }
}

/** audit add <app> <severity> "<title>" ["<details>"]: a new open issue from a manual audit, with the next id. */
export function add(appArg, severity, title, body) {
  if (!severity || !title) throw new UserError('Usage: audit add <app> <severity> "<title>" ["<where, the risk, the fix, the report>"]');
  const cfg = loadApp(appArg);
  if (!cfg.register.severities.includes(severity)) throw new UserError(`Severity must be one of ${cfg.register.severities.join(', ')}.`);
  const unlock = lock(cfg.app);
  try {
    if (existsSync(pendingPath(cfg))) throw new UserError('Interrupted save. Resume an audit before editing the register.');
    const [id] = addEntries(cfg, [{ title, severity, body: body?.trim() || 'Where, the risk, the fix, and the report it was found in.' }]);
    say(`${id} added: ${registerDir(cfg)}/${id}.md${body ? '' : '. Write its details there.'}`);
    return 0;
  } finally {
    unlock();
  }
}

/** audit index <app> [--check]: rebuild the index from the issue files, or (--check) fail if it is stale. */
export function index(appArg, { check = false } = {}) {
  const cfg = loadApp(appArg);
  if (check) {
    const { current } = indexState(cfg);
    say(current ? `${cfg.register.path} is current.` : c.red(`${cfg.register.path} is stale. Run: audit index ${appArg ?? '.'}`));
    return current ? 0 : 1;
  }
  const unlock = lock(cfg.app);
  try {
    const { changed, summary } = writeIndex(cfg);
    say(`${changed ? 'Rebuilt' : 'Already current:'} ${cfg.register.path}. ${summary}`);
    return 0;
  } finally {
    unlock();
  }
}

/** audit convert <app> [--no-history] [--dry-run]: split the old single-file register into one file per issue. */
export function convert(appArg, { history = true, dryRun = false } = {}) {
  const cfg = loadApp(appArg);
  const unlock = lock(cfg.app);
  try {
    if (existsSync(pendingPath(cfg))) throw new UserError('Interrupted save. Resume an audit before converting the register.');
    convertRegister(cfg, { history, dryRun });
    if (!dryRun) say('Next: update the register README and the app\'s agent instructions (see the Auditor\'s docs/register.md), then commit.');
    return 0;
  } finally {
    unlock();
  }
}

export async function verify(appArg, id, opts) {
  if (!id) throw new UserError('Which issue? e.g.  audit verify . A-147 --model sol');
  const cfg = loadApp(appArg);
  const model = resolveModel(opts.model);
  const unlock = lock(cfg.app);
  const control = createControl();
  try {
    if (existsSync(pendingPath(cfg))) throw new UserError('Interrupted save. Resume an audit before verifying.');
    return await verifyOpen(cfg, id, opts, model, control);
  } finally {
    control.close();
    unlock();
  }
}

async function verifyOpen(cfg, id, opts, model, control) {
  const prov = provider(model.provider);
  const reg = readRegister(cfg);
  const entry = reg.issues.find((e) => e.id.toLowerCase() === id.toLowerCase());
  if (entry && entry.status !== 'open') throw new UserError(`Only open issues can be verified: ${entry.id} is ${entry.status}.`);
  if (!entry) throw new UserError(`${id} isn't in ${registerDir(cfg)}.`);

  const tracked = new Set(await git.trackedFiles(cfg.app));
  const named = [...`${entry.title}\n${entry.body}`.matchAll(/`([^`\n]+?)(?::\d+)?`|([\w@./()[\]-]+\.[a-z]{1,6})(?::\d+)?/gi)].map(m => m[1] ?? m[2]);
  const files = [...new Set(named)].filter(f => tracked.has(f) && !f.endsWith('.md') && !matchAny(f, cfg.exclude));
  const pack = buildVerifyPack(cfg, entry, files);

  say(c.bold(`Verify ${entry.id}`) + ` · ${entry.title} · ${sevColor(entry.severity)(entry.severity)}`);
  say(c.dim(`  with ${model.name}${opts.effort ? ` · ${opts.effort}` : ''}; given ${pack.shown.length} file(s): ${pack.shown.join(', ') || 'none named, it will search'}`));
  const before = await initialQuota(prov);
  const est = estimate(readLog(), { provider: model.provider, model: model.id, effort: opts.effort ?? null, kind: 'verify' });
  const d = decide(before, est, { fiveHour: opts.keep, week: opts.keepWeek });
  if (!d.go) throw new UserError('Verification stopped. ' + d.reason);
  if (control.stopRequested) return 0;
  const workDir = join(RUNS, slug(cfg.name), `${today()}-verify-${entry.id}-${randomUUID()}`);
  writeAtomic(join(workDir, 'pack.md'), pack.text);

  const activity = new Activity();
  const t0 = Date.now();
  activity.start(`${model.name} is checking`);
  const schema = verifySchema(cfg.register.severities);
  const steps = [];
  const res = await prov.runTask({
    model: model.id,
    effort: opts.effort,
    system: prompt('system'),
    prompt: pack.text,
    cwd: cfg.app,
    schema, signal: control.signal,
    timeoutMs: cfg.timeoutMin * 60000,
    onActivity: a => { steps.push(a); activity.update(a); },
    workDir,
  }).catch(e => ({ ok: false, error: e.message }));
  writeAtomic(join(workDir, 'steps.txt'), steps.join('\n'));
  if (res.ok) writeJson(join(workDir, 'answer.json'), res.output ?? null);
  activity.stop();
  const ms = Date.now() - t0;
  const after = res.quota ?? (model.provider === 'claude' || control.aborted ? null : await prov.readQuota().catch(() => null));
  const cost = costBetween(before, after);
  const base = { kind: 'verify', dryRun: opts.dryRun, steps: steps.length, app: cfg.name, repository: cfg.repository, issue: entry.id, provider: model.provider, model: model.id, effort: opts.effort ?? null, ms, usage: res.usage, cost };
  if (!res.ok || !validAnswer(res.output, schema) || !res.output.reason.trim() || control.aborted) {
    const error = res.error ?? (control.aborted ? 'aborted' : 'invalid verification answer');
    logRun({ ...base, ok: false, error });
    throw new UserError(`${model.name} couldn't finish: ${error}`);
  }
  let unchanged = false;
  try {
    unchanged = cfg.configText === readText(cfg.configPath) && pack.text === buildVerifyPack(cfg, entry, files).text;
  } catch { /* a source or rule file used in the pack is no longer readable */ }
  if (!unchanged) {
    logRun({ ...base, ok: false, error: 'source or rules changed' });
    throw new UserError('Source or rules changed during verification. Review the saved answer in ' + workDir + '.');
  }
  const v = { ...res.output };
  const q = checkQuote(cfg.app, v.file, v.line, v.quote, tracked);
  const evidence = q.ok ? ` \`${q.file}:${q.line}\`` : '';
  if (!q.ok && v.verdict !== 'unclear') {
    v.reason = 'No verified source quote. Review the saved answer before deciding.';
    v.verdict = 'unclear';
    v.severity = null;
  }
  const color = { confirmed: c.green, rejected: c.red, unclear: c.yellow }[v.verdict];
  say('');
  say(`  ${color(c.bold(v.verdict))}${v.severity && v.severity !== entry.severity ? ` · would rate it ${sevColor(v.severity)(v.severity)}` : ''}${evidence ? c.dim(evidence) : ''}`);
  say(`  ${v.reason}`);
  say(c.dim(`  ${duration(ms)} · tokens in ${tokens(res.usage?.input)}, out ${tokens(res.usage?.output)}${cost?.fiveHour != null ? ` · ${cost.fiveHour}% of 5-hour quota` : ''}`));

  if (!opts.dryRun) {
    const sev = v.severity && v.severity !== entry.severity ? ` Would rate it ${v.severity}.` : '';
    const current = openEntries(cfg).find(e => e.id === entry.id);
    if (!current || current.title !== entry.title || current.body !== entry.body) {
      logRun({ ...base, ok: false, error: 'entry changed' });
      throw new UserError('The issue changed during verification. Review the saved answer.');
    }
    appendNote(cfg, entry.id, `Checked ${today()} by ${model.name}${opts.effort ? ` (${opts.effort})` : ''}: **${v.verdict}**.${evidence} ${v.reason}${sev}`);
    say(c.dim(`  noted in ${registerDir(cfg)}/${entry.id}.md`));
  }
  logRun({ ...base, ok: true, verdict: v.verdict });
  return 0;
}

// ---- init ------------------------------------------------------------------

export async function init(appArg) {
  const app = appArg ?? '.';
  const { resolve } = await import('node:path');
  const dir = resolve(app);
  const existing = CONFIG_PLACES.find((p) => existsSync(join(dir, p)));
  if (existing) throw new UserError(`${join(dir, existing)} already exists. Edit it instead.`);
  await git.head(dir);
  const tracked = await git.trackedFiles(dir);

  // Areas: folders holding code, split until each has a manageable number of files.
  const code = tracked.filter(f => CODE.test(f));
  if (!code.length) throw new UserError('No tracked code for a starter map. Stage the source or write an auditor.json map.');
  const groups = new Map();
  for (const f of code) {
    const parts = f.split('/');
    const key = parts.length > 2 ? parts.slice(0, 2).join('/') : parts.length === 2 ? parts[0] : '(root)';
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const areas = [...groups.entries()]
    .filter(([k, n]) => k !== '(root)' && n >= 2)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, n]) => ({
      id: slug(k.replace(/^src\//, '')) || slug(k),
      name: k,
      risk: /auth|security|payment|billing|migration|supabase|api|server|functions/i.test(k) ? 'high' : 'medium',
      paths: [`${k}/**`],
      notes: `${n} code files. Split or merge areas so each is one feature, about 20 to 60 files.`,
    }));

  if (!areas.length) {
    const paths = [...new Set(code.map(file => '**/*' + file.slice(file.lastIndexOf('.'))))];
    areas.push({ id: 'code', name: 'Code', risk: 'medium', paths });
  }

  let name = basename(dir);
  const checks = [];
  const pkgPath = join(dir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    name = pkg.displayName ?? pkg.name ?? name;
    if (existsSync(join(dir, 'tsconfig.json'))) checks.push({ name: 'TypeScript', run: 'npx tsc --noEmit', timeoutSec: 300 });
    if (pkg.scripts?.lint) checks.push({ name: 'Lint', run: 'npm run lint --silent', timeoutSec: 300 });
    if (pkg.scripts?.test && !/no test specified/.test(pkg.scripts.test)) checks.push({ name: 'Tests', run: 'npm test --silent', timeoutSec: 600 });
  }
  const rules = ['AGENTS.md', 'CLAUDE.md'].filter((f) => existsSync(join(dir, f)));
  const cfg = {
    name,
    auditsDir: 'docs/audits',
    register: { path: 'docs/audits/issues.md', dir: 'docs/audits/issues', idPrefix: 'A-', idDigits: 3, severities: ['critical', 'high', 'medium', 'low'] },
    rules,
    checks,
    exclude: ['**/*.lock', '**/package-lock.json', '**/*.min.js', '**/generated/**'],
    areas,
  };
  const used = new Set();
  for (const area of areas) {
    const base = area.id || 'area';
    area.id = base;
    for (let n = 2; used.has(area.id); n++) area.id = base + '-' + n;
    used.add(area.id);
  }
  const out = appPath({ app: dir }, 'docs/audits/auditor.json');
  writeJson(out, cfg);
  say(c.green(`Wrote ${out}`) + ` with ${areas.length} areas and ${checks.length} checks.`);
  // The unified register layout: README with the rules, and an empty register, unless the app has them.
  const fill = (s) => s.replaceAll('{{name}}', name).replaceAll('{{prefix}}', 'A-').replaceAll('{{first}}', 'A-001').replaceAll('{{second}}', 'A-002');
  const readme = join(dir, 'docs', 'audits', 'README.md');
  if (!existsSync(readme)) {
    writeAtomic(readme, fill(readFileSync(join(ROOT, 'templates', 'audits-README.md'), 'utf8')));
    say(c.green(`Wrote ${readme}`));
  }
  const loaded = loadApp(dir);
  const legacy = readText(appPath(loaded, loaded.register.path));
  if (legacy === undefined) {
    writeIndex(loaded);
    say(c.green(`Wrote ${join(dir, loaded.register.path)}`) + ' (the index; issues go in ' + registerDir(loaded) + '/)');
  } else if (!existsSync(appPath(loaded, registerDir(loaded)))) {
    say(`${loaded.register.path} already exists. If it is the old single-file register, split it: audit convert ${app}`);
  }
  say('If the app tracks issues elsewhere (known-issues.md, an older audit file), add each as a file in');
  say(registerDir(loaded) + '/ (see the Auditor\'s docs/register.md), keeping its id, then run audit index.');
  say('Before the first audit, go through it:');
  say('  - areas: one per feature, with the right risk (high = money, permissions, private data)');
  say('  - rules: point to the sections of your docs a reviewer must respect, e.g. "AGENTS.md#Security"');
  say('  - checks: commands that must pass, run once before each audit');
  return 0;
}

// ---- stop ------------------------------------------------------------------

export function stop() {
  if (!requestStop()) { say('No audit is running.'); return 0; }
  say('Asked the running audit to stop. It finishes the area it is on, saves it, and exits.');
  return 0;
}

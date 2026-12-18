// `audit commit <app> [<rev> | <from>..]`: review one change (a commit and what came after it, or a
// range up to the checkout) in a single model call, instead of one call per area it touches.
// The diff is the subject; the changed files come in full around it. Files shown in full are
// recorded in their areas' coverage as reviewed by a commit scan, so the area sweep skips them.
import { existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { appPath, loadApp, resolveModel } from './config.mjs';
import { createControl, lock } from './control.mjs';
import { pendingPath, publish, recover } from './save.mjs';
import { CODE, areaFiles, coveragePaths, coverageSnapshot, scanRecords } from './coverage.mjs';
import { auditSchema, reviewFindings, validAnswer } from './findings.mjs';
import * as git from './git.mjs';
import { matchAny } from './glob.mjs';
import { buildCommitPack, prompt } from './pack.mjs';
import { provider, initialQuota } from './providers/index.mjs';
import { costBetween, decide, describeQuota, estimate, logRun, readLog } from './quota.mjs';
import { acceptedEntries, openEntries, prepareRegister, registerStamp, rejectedEntries, relevantTo } from './register.mjs';
import { linkFromIssues, linkFromRegister, registerBody, renderCommitReport, reportPath } from './report.mjs';
import { runChecks } from './checks.mjs';
import { RUNS, UserError, c, duration, plural, readText, say, slug, today, tokens, warn, writeAtomic } from './util.mjs';
import { Activity } from './activity.mjs';
import { sevColor } from './audit.mjs';

export async function commitScan(appArg, rev, opts) {
  const cfg = loadApp(appArg);
  const model = resolveModel(opts.model);
  const unlock = lock(cfg.app);
  const activity = new Activity();
  const control = createControl({
    onFirst: () => activity.note(c.yellow('Stop requested: the scan finishes and is saved. Ctrl+C again aborts now.')),
    onSecond: () => activity.note(c.red('Aborting. Nothing from this scan is saved.')),
  });
  try {
    if (opts.dryRun && existsSync(pendingPath(cfg))) throw new UserError('Interrupted save. Run a normal audit to recover first.');
    const recovered = recover(cfg);
    if (recovered) say('Recovered the interrupted save (' + recovered.area + ') without another model call.');
    return await runScan(cfg, model, rev, opts, activity, control, recovered);
  } finally {
    activity.stop();
    control.close();
    unlock();
  }
}

/** `<rev>`: that commit and everything after it. `<from>..` or `<from>..HEAD`: after `from`. Nothing: the last commit. */
export async function resolveRange(app, rev, head) {
  const spec = (rev ?? 'HEAD').trim();
  if (spec.includes('...')) throw new UserError('Use <from>.. or <from>..HEAD, not "...".');
  if (spec.includes('..')) {
    const [a, b] = spec.split('..');
    const from = await git.resolveCommit(app, a || 'HEAD');
    if (!from) throw new UserError(`No commit "${a}" in ${app}.`);
    if (b) {
      const to = await git.resolveCommit(app, b);
      if (!to) throw new UserError(`No commit "${b}" in ${app}.`);
      if (to !== head) throw new UserError(`A commit scan reviews up to the current checkout. Check out ${b} first, or use ${a}..`);
    }
    if (!(await git.isAncestor(app, from, head))) throw new UserError(`${a} is not an ancestor of HEAD.`);
    return from;
  }
  const sha = await git.resolveCommit(app, spec);
  if (!sha) throw new UserError(`No commit "${spec}" in ${app}.`);
  if (!(await git.isAncestor(app, sha, head))) throw new UserError(`${spec} is not in the current checkout's history.`);
  return git.parentOf(app, sha);
}

/** Which changed files the scan covers, and in which areas. Docs and excluded files outside every area are skipped. */
export async function planScan(cfg, from, tracked, changed) {
  changed ??= await git.changedPaths(cfg.app, from);
  const trackedSet = new Set(tracked);
  const areaLists = new Map(cfg.areas.map(a => [a.id, new Set(areaFiles(cfg, a, tracked))]));
  const inArea = (area, path) => matchAny(path, area.paths) && !matchAny(path, [...cfg.exclude, ...(area.exclude ?? [])]);
  const lines = await git.changedLines(cfg.app, from, changed);
  const files = [];
  for (const path of changed) {
    const removed = !trackedSet.has(path);
    const areas = cfg.areas.filter(a => (removed ? inArea(a, path) : areaLists.get(a.id).has(path))).map(a => a.id);
    if (!areas.length && !(CODE.test(path) && !matchAny(path, cfg.exclude))) continue;
    files.push({ path, areas, removed, changed: lines.get(path) ?? 0 });
  }
  const touched = new Set(files.flatMap(f => f.areas));
  const rank = { high: 0, medium: 1, low: 2 };
  const areas = cfg.areas.filter(a => touched.has(a.id)).sort((a, b) => rank[a.risk] - rank[b.risk] || cfg.areas.indexOf(a) - cfg.areas.indexOf(b));
  return { files, areas };
}

async function runScan(cfg, model, rev, opts, activity, control, recovered) {
  const prov = provider(model.provider);
  const effort = opts.effort ?? null;
  const keep = { fiveHour: opts.keep, week: opts.keepWeek };
  const dry = opts.dryRun;

  const head = await git.head(cfg.app);
  const from = await resolveRange(cfg.app, rev, head);
  const tracked = await git.trackedFiles(cfg.app);
  const coverageBaseline = coverageSnapshot(cfg);
  const coverage = coverageBaseline.state;
  const { configText } = cfg;
  const coveragePath = coveragePaths(cfg).json;
  const changed = await git.changedPaths(cfg.app, from);
  const { files, areas } = await planScan(cfg, from, tracked, changed);
  const scanned = files.filter(f => !f.removed).map(f => f.path);
  const scanIdentity = blobs => createHash('sha256').update(JSON.stringify([
    from, head, configText, model.provider, model.id, effort, opts.focus?.trim() || null, Boolean(opts.noChecks),
    files.map(f => [f.path, f.removed, blobs.get(f.path)]),
  ])).digest('hex');
  if (recovered?.scanIdentity && recovered.scanIdentity === scanIdentity(git.sourceBlobs(cfg.app, scanned, head))) return 0;
  const subjects = await git.subjects(cfg.app, from);
  const dirtyAll = new Set(await git.dirtyFiles(cfg.app));
  const scan = { from, head, subjects, focus: opts.focus?.trim() || null, files, areas, dirty: files.map(f => f.path).filter(f => dirtyAll.has(f)) };

  say(c.bold(`Auditor · ${cfg.name} · commit scan`) + c.dim(`  ${cfg.app}`));
  say(`Model ${c.bold(model.name)}${model.id !== model.name ? c.dim(` (${model.id})`) : ''}${effort ? ` · effort ${effort}` : ''}${dry ? c.yellow('  · dry run: nothing is written to the app') : ''}`);
  say(`Change ${c.bold(`${from.slice(0, 8)}..${head.slice(0, 8)}`)}` +
    c.dim(` · ${plural(subjects.length, 'commit')}${scan.dirty.length ? ` · uncommitted edits in ${plural(scan.dirty.length, 'file')}` : ''}`));
  if (subjects.length > 1) for (const s of subjects.slice(0, 8)) say(c.dim('  ' + s));
  if (subjects.length > 8) say(c.dim(`  … and ${subjects.length - 8} more`));
  if (!files.length) {
    say('');
    say('Nothing to review: the change touches no area and no code. ' + c.dim('Docs and excluded files are skipped.'));
    return 0;
  }
  const loose = files.filter(f => !f.areas.length);
  say(`Areas ${areas.map(a => `${a.id}${c.dim('·' + a.risk)}`).join(', ') || 'none'}` + c.dim(` · ${plural(files.length, 'file')}`) +
    (loose.length ? c.yellow(` · ${plural(loose.length, 'code file')} in no area`) : ''));
  if (model.tier === 'light' && areas.some(a => a.risk === 'high')) warn(`${model.name} is a light model and this change touches a high-risk area: a clean result is weak evidence.`);

  prepareRegister(cfg, []); // catch an incompatible register before spending quota
  const log = readLog();
  // No commit scans measured yet: an area audit's cost is a safe upper guess.
  const est = estimate(log, { provider: model.provider, model: model.id, effort, kind: 'commit' }) ??
    estimate(log, { provider: model.provider, model: model.id, effort });
  let quota = await initialQuota(prov);
  say(`Quota ${describeQuota(quota)}${quota ? c.dim(`  · keeping ${keep.fiveHour}% (5-hour) and ${keep.week}% (week)`) : ''}`);
  const first = decide(quota, est, keep);
  if (!first.go) {
    say(`Not started: ${first.reason}.`);
    return 0;
  }
  if (est) say(c.dim(`  estimated cost: ${est.fiveHour ?? '?'}% of 5-hour · ${est.week ?? '?'}% of week`));
  if (control.stopRequested) return 0;

  let checks = [];
  if (cfg.checks.length && !opts.noChecks && !dry) {
    say('');
    checks = await runChecks(cfg, {
      control,
      onStart: (ch) => activity.start(`check · ${ch.name}`),
      onDone: (r) => activity.stop(`${r.ok ? c.green('✓') : c.red('✗')} ${r.name} ${c.dim(duration(r.ms))}`),
    });
  }
  if (control.stopRequested) return 0;

  const blobs = await git.blobs(cfg.app, scanned);
  const sourceBlobs = git.sourceBlobs(cfg.app, scanned, head);
  const registerText = registerStamp(cfg);
  const known = openEntries(cfg);
  const acceptedRisks = relevantTo(cfg, acceptedEntries(cfg), areas.map(a => a.id));
  const rejected = relevantTo(cfg, rejectedEntries(cfg), areas.map(a => a.id));
  const pack = await buildCommitPack(cfg, scan, { checks, known, accepted: acceptedRisks, rejected });
  const same = async () => readText(cfg.configPath) === configText && readText(coveragePath) === coverageBaseline.json &&
    await git.head(cfg.app) === head &&
    samePaths(await git.trackedFiles(cfg.app), tracked) &&
    samePaths(await git.changedPaths(cfg.app, from), changed) &&
    sameBlobs(git.sourceBlobs(cfg.app, scanned, head), sourceBlobs);
  if (!(await same())) throw new UserError('Source changed after planning. Run again.');

  const workDir = join(RUNS, slug(cfg.name), `${today()}-commit-${head.slice(0, 8)}-${randomUUID()}`);
  writeAtomic(join(workDir, 'pack.md'), pack.text);
  say('');
  say(c.dim(`  given the diff${pack.cut ? ' (cut to fit)' : ''} and ${plural(pack.inlined.length, 'file')} in full (~${tokens(Math.round(pack.chars / 4))} tokens)` +
    (pack.diffOnly.length ? `, ${pack.diffOnly.length} as diff only` : '')));
  if (pack.cut) warn('The diff is larger than half the source budget and was cut. Scan a smaller range for the rest.');

  const t0 = Date.now();
  activity.start(`${model.name} is reviewing the change`);
  const steps = [];
  const schema = auditSchema(cfg.register.severities);
  let res = await prov.runTask({
    model: model.id, effort, system: prompt('system'), prompt: pack.text, cwd: cfg.app, schema,
    timeoutMs: cfg.timeoutMin * 60000,
    onActivity: (a) => { steps.push(a); activity.update(a); },
    signal: control.signal, workDir,
  }).catch(e => ({ ok: false, error: e.message }));
  const ms = Date.now() - t0;
  activity.stop();
  writeAtomic(join(workDir, 'steps.txt'), steps.join('\n') + '\n');

  const after = res.quota ?? (model.provider === 'claude' || control.aborted ? null : await prov.readQuota().catch(() => null));
  const cost = costBetween(quota, after);
  quota = after;
  const base = {
    kind: 'commit', dryRun: dry, app: cfg.name, repository: cfg.repository, area: 'commit ' + head.slice(0, 8), areas: areas.map(a => a.id),
    from, commit: head, scanIdentity: scanIdentity(sourceBlobs), provider: model.provider, model: model.id, effort, ms, usage: res.usage, cost,
    steps: steps.length, packChars: pack.chars, shown: pack.inlined.length, listed: pack.diffOnly.length, scope: 'commit',
  };
  if (res.ok && !control.aborted) {
    writeAtomic(join(workDir, 'answer.json'), JSON.stringify(res.output ?? null, null, 2));
    if (!validAnswer(res.output, schema) || !res.output.summary.trim()) res = { ok: false, error: 'invalid audit answer' };
    else if (registerStamp(cfg) !== registerText || !(await same())) {
      res = { ok: false, error: 'Audit state or source changed during the scan. Review the saved answer in ' + workDir + ' and retry' };
    }
  }
  if (control.aborted) {
    logRun({ ...base, ok: false, error: 'aborted' });
    return 130;
  }
  if (!res.ok) {
    logRun({ ...base, ok: false, error: res.error });
    say(c.red(`  ✗ ${res.error}`) + c.dim(` after ${duration(ms)}`));
    return 1;
  }

  const { fresh, addsToKnown, dropped } = reviewFindings(cfg, res.output.findings, new Set(tracked), known, [...acceptedRisks, ...rejected]);
  const date = today();
  const report = reportPath(cfg, 'commit-' + head.slice(0, 8), date, dry ? join(RUNS, slug(cfg.name), 'dry-run') : undefined);
  const link = linkFromRegister(cfg, report);
  const issueLink = linkFromIssues(cfg, report);
  let register;
  if (!dry && (fresh.length || addsToKnown.length)) {
    register = prepareRegister(cfg,
      fresh.map(f => ({ title: f.title, severity: f.severity, body: registerBody(f, { link: issueLink, date, model: model.name }) })),
      addsToKnown.map(f => ({ id: f.known, note: `Auditor ${date} · ${model.name}: ${f.title}. \`${f.file}:${f.line}\`. ${f.trace} [report](${issueLink})` })),
      date,
    );
    fresh.forEach((f, i) => (f.id = register.ids[i]));
  }
  const records = dry
    ? { updates: {}, recorded: [], never: [] }
    : scanRecords(cfg, coverage, scan, {
      inlined: pack.inlined, cut: pack.cut, blobs, sourceBlobs,
      scanEntry: { commit: head, from, date, model: model.name, effort, findings: fresh.length, report: link },
    });
  const text = renderCommitReport({
    cfg, scan, date, model: model.name, effort, subject: subjects[0]?.replace(/^\S+\s/, '') ?? '',
    output: res.output, accepted: fresh, dropped, addsToKnown, checks, pack, coverage: records, dryRun: dry,
    run: { ms, usage: res.usage, cost, steps: steps.length },
  });
  const result = { ...base, ok: true, findings: fresh.length, dropped: dropped.length, ids: dry ? [] : fresh.map(f => f.id) };
  if (dry) {
    writeAtomic(report, text);
    logRun(result);
  } else {
    publish(cfg, coverage, records.updates, report, text, register, result, coverageBaseline);
  }

  say(
    `  ${c.green('✓')} ${duration(ms)} · ${fresh.length ? c.bold(plural(fresh.length, 'finding')) : 'no findings'}` +
      (addsToKnown.length ? `, ${addsToKnown.length} added to known issues` : '') +
      (dropped.length ? c.yellow(`, ${dropped.length} held for review (see report)`) : '') +
      c.dim(` · ${cost?.fiveHour != null ? `${cost.fiveHour}% of 5-hour quota · ` : ''}${plural(steps.length, 'step')} · tokens in ${tokens(res.usage?.input)}, out ${tokens(res.usage?.output)}`),
  );
  for (const f of fresh) say(`    ${sevColor(f.severity)(f.severity.padEnd(8))} ${f.id ? c.bold(f.id) + ' ' : ''}${f.title} ${c.dim(`${f.file}:${f.line}`)}`);
  say(c.dim(`    report: ${report}`));
  if (records.recorded.length) say(c.dim(`  Recorded as reviewed in: ${records.recorded.join(', ')}.`));
  if (records.never.length) warn(`Never audited as a whole, so not recorded: ${records.never.join(', ')}. They still need their first full audit.`);
  if (pack.diffOnly.length) say(c.dim(`  ${plural(pack.diffOnly.length, 'file')} seen as diff only stay due in their areas.`));
  if (fresh.some(f => ['critical', 'high'].includes(f.severity))) say(c.yellow('Critical or high findings: review them first, and prove each with a failing test before fixing.'));
  say(`Quota ${describeQuota(quota)}`);
  return 0;
}

const sameBlobs = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

const samePaths = (a, b) => a.length === b.length && a.every((path, i) => path === b[i]);

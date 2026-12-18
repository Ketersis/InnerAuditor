// `audit <app>`: audit the next areas in order, one at a time, until the queue is done,
// the quota floor is reached, or the user asks to stop. Each area is saved whole or not at all.
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { appPath, loadApp, resolveModel } from './config.mjs';
import { createControl, lock } from './control.mjs';
import { pendingPath, publish, recover } from './save.mjs';
import { areaFiles, coveragePaths, coverageSnapshot, describeHealth, fileRecord, mapHealth, plan } from './coverage.mjs';
import { auditSchema, reviewFindings, validAnswer } from './findings.mjs';
import * as git from './git.mjs';
import { buildAuditPack, planSources, prompt } from './pack.mjs';
import { provider, initialQuota } from './providers/index.mjs';
import { costBetween, decide, describeQuota, estimate, logRun, readLog } from './quota.mjs';
import { acceptedEntries, openEntries, prepareRegister, registerStamp, rejectedEntries, relevantTo } from './register.mjs';
import { linkFromIssues, linkFromRegister, registerBody, renderReport, reportPath } from './report.mjs';
import { runChecks } from './checks.mjs';
import { RUNS, UserError, c, duration, plural, readText, say, slug, today, tokens, warn, writeAtomic } from './util.mjs';
import { Activity } from './activity.mjs';

export async function audit(appArg, opts) {
  const cfg = loadApp(appArg);
  const model = resolveModel(opts.model);
  const unlock = lock(cfg.app);
  const activity = new Activity();
  const control = createControl({
    onFirst: () => activity.note(c.yellow('Stop requested: finishing this area, then stopping. Ctrl+C again aborts now.')),
    onSecond: () => activity.note(c.red('Aborting. This area is dropped and runs again next time.')),
  });
  try {
    if (opts.dryRun && existsSync(pendingPath(cfg))) throw new UserError('Interrupted save. Run a normal audit to recover first.');
    const recovered = recover(cfg);
    if (recovered) say('Recovered the interrupted save for ' + recovered.area + ' without another model call.');
    return await runAudit(cfg, model, opts, activity, control, recovered?.area);
  } finally {
    activity.stop();
    control.close();
    unlock();
  }
}

async function runAudit(cfg, model, opts, activity, control, recovered) {
  const prov = provider(model.provider);
  const effort = opts.effort ?? null;
  const keep = { fiveHour: opts.keep, week: opts.keepWeek };
  const dry = opts.dryRun;

  const tracked = await git.trackedFiles(cfg.app);
  let coverageBaseline = coverageSnapshot(cfg);
  const coverage = coverageBaseline.state;
  const { configText } = cfg;
  const coveragePath = coveragePaths(cfg).json;
  const rows = await plan(cfg, coverage, tracked);
  const selected = pickQueue(rows, opts)
    .filter(r => r.area.id !== recovered || r.status !== 'current')
    .map(r => {
      if (r.area.id === recovered || (!opts.full && r.status !== 'current')) return r;
      return {
        ...r, status: 'full', changed: new Map(), fresh: new Set(), unseen: [],
        diffFiles: r.diffFiles.filter(f => r.removed.includes(f)),
      };
    });

  say(c.bold(`Auditor · ${cfg.name}`) + c.dim(`  ${cfg.app}`));
  say(`Model ${c.bold(model.name)}${model.id !== model.name ? c.dim(` (${model.id})`) : ''}${effort ? ` · effort ${effort}` : ''}${dry ? c.yellow('  · dry run: nothing is written to the app') : ''}`);

  // The map is checked before every run: a gap here means code no audit will ever read.
  const health = describeHealth(mapHealth(cfg, tracked, await git.untrackedFiles(cfg.app)), cfg);
  if (health.length) {
    say('');
    for (const l of health) l.startsWith('  ') ? say(c.dim(l)) : warn(l);
  }

  const legacy = rows.filter(r => r.legacy).map(r => r.area.id);
  if (legacy.length) warn('Legacy coverage unknown for ' + legacy.join(', ') + '. Review reports before choosing -a <id> --full.');
  const runnable = selected.filter(r => {
    const { blocked, actionable } = planSources(cfg, r);
    for (const b of blocked) warn(b.file + ' · ' + b.reason + '. Adjust context or exclude deliberately.');
    return actionable;
  });
  const queue = runnable.slice(0, opts.areas && opts.areas !== 'all' ? Number(opts.areas) : undefined);
  if (!queue.length) {
    if (health.length || legacy.length || selected.length) {
      warn('No runnable work. Review coverage and map warnings with audit status.');
      return selected.length ? 2 : 0;
    }
    say('');
    say(c.green('Every area is audited at its latest code.') + ' Nothing to do.');
    say(c.dim('Audit one again anyway with --area <id>.'));
    return 0;
  }
  say('');
  say(`Queue (${queue.length}): ` + queue.map((r) => `${r.area.id}${c.dim(`·${r.area.risk}`)}`).join(', '));

  const log = readLog();
  const estimateNext = () => estimate(log, { provider: model.provider, model: model.id, effort });
  prepareRegister(cfg, []); // catch an incompatible register before spending quota
  if (control.stopRequested) return 0;
  let quota = await initialQuota(prov);
  say(`Quota ${describeQuota(quota)}${quota ? c.dim(`  · keeping ${keep.fiveHour}% (5-hour) and ${keep.week}% (week)`) : ''}`);
  const first = decide(quota, estimateNext(), keep);
  if (!first.go) {
    say(`Done. 0 of ${queue.length} areas audited; stopped because ${first.reason}. Checks skipped.`);
    say('Next time: ' + queue[0].area.id + ' is first in line.');
    return 0;
  }
  if (!estimateNext()?.fiveHour) warn('No positive 5-hour estimate. The first call can cross the floor.');
  const head = await git.head(cfg.app);
  const headSubject = await git.subject(cfg.app, head);
  const dirty = new Set(await git.dirtyFiles(cfg.app));

  // Deterministic checks once, before any model reads code.
  let checks = [];
  if (cfg.checks.length && !opts.noChecks && !dry) {
    say('');
    checks = await runChecks(cfg, {
      control,
      onStart: (ch) => activity.start(`check · ${ch.name}`),
      onDone: (r) => activity.stop(`${r.ok ? c.green('✓') : c.red('✗')} ${r.name} ${c.dim(duration(r.ms))}`),
    });
  }

  if (checks.length && !control.stopRequested && model.provider !== 'claude') quota = await prov.readQuota().catch(() => null);
  const summary = { done: [], findings: [], partial: [], stoppedBecause: null };
  let failures = 0;
  let failed = 0;

  for (const row of queue) {
    if (control.stopRequested) {
      summary.stoppedBecause = 'you asked to stop';
      break;
    }
    const est = estimateNext();
    const d = decide(quota, est, keep);
    if (!d.go) {
      summary.stoppedBecause = d.reason;
      break;
    }

    say('');
    const label =
      row.status === 'changed' && !row.changed.size ? plural(row.unseen.length, 'previously deferred file')
      : row.status === 'changed' ? `${plural(row.changed.size, 'changed file')}, ${plural(row.changedTotal, 'line')} since ${row.last.date}`
      : row.status === 'full' ? `${plural(row.files.length, 'file')}, in full`
      : `${plural(row.files.length, 'file')}, never audited`;
    say(c.bold(`▸ ${row.area.name}`) + c.dim(` · ${row.area.risk} risk · ${label}`));
    if (model.tier === 'light' && row.area.risk === 'high') {
      warn(`${model.name} is a light model and this area is high risk: a clean result here is weak evidence.`);
    }
    if (est) say(c.dim(`  estimated cost: ${est.fiveHour ?? '?'}% of 5-hour · ${est.week ?? '?'}% of week`));
    const dirtyHere = [...row.files, ...row.removed].filter((f) => dirty.has(f));
    if (dirtyHere.length) warn(`${dirtyHere.length} file(s) here have uncommitted changes; the model sees them, and the coverage records exactly that content.`);
    const registerText = registerStamp(cfg);
    const known = openEntries(cfg);
    const acceptedRisks = relevantTo(cfg, acceptedEntries(cfg), [row.area.id]);
    const rejected = relevantTo(cfg, rejectedEntries(cfg), [row.area.id]);
    const pack = await buildAuditPack(cfg, row, { checks, known, accepted: acceptedRisks, rejected });
    if (readText(cfg.configPath) !== configText || readText(coveragePath) !== coverageBaseline.json || !(await unchanged(cfg, row, head))) throw new UserError('Source changed after planning. Run again.');
    if (control.stopRequested) { summary.stoppedBecause = 'you asked to stop'; break; }
    const workDir = join(RUNS, slug(cfg.name), `${today()}-${row.area.id}-${randomUUID()}`);
    writeAtomic(join(workDir, 'pack.md'), pack.text);
    say(c.dim(`  given ${plural(pack.inlined.length, 'file')} in full (~${tokens(Math.round(pack.chars / 4))} tokens), ${pack.listed.length} deferred`));

    const t0 = Date.now();
    activity.start(`${model.name} is auditing`);
    const steps = []; // every tool call the model makes: the main driver of cost
    const schema = auditSchema(cfg.register.severities);
    let res = await prov.runTask({
      model: model.id,
      effort,
      system: prompt('system'),
      prompt: pack.text,
      cwd: cfg.app,
      schema,
      timeoutMs: cfg.timeoutMin * 60000,
      onActivity: (a) => {
        steps.push(a);
        activity.update(a);
      },
      signal: control.signal,
      workDir,
    }).catch(e => ({ ok: false, error: e.message }));
    const ms = Date.now() - t0;
    activity.stop();
    writeAtomic(join(workDir, 'steps.txt'), steps.join('\n') + '\n');

    const after = res.quota ?? (model.provider === 'claude' || control.aborted ? null : await prov.readQuota().catch(() => null));
    const cost = costBetween(quota, after);
    quota = after;
    const base = {
      kind: 'audit', dryRun: dry, app: cfg.name, repository: cfg.repository, area: row.area.id, provider: model.provider, model: model.id, effort, ms, usage: res.usage, cost,
      steps: steps.length, packChars: pack.chars, shown: pack.inlined.length, listed: pack.listed.length, scope: row.status,
    };

    if (control.aborted) {
      logRun({ ...base, ok: false, error: 'aborted' });
      summary.stoppedBecause = 'aborted';
      break;
    }
    if (res.ok) {
      writeAtomic(join(workDir, 'answer.json'), JSON.stringify(res.output ?? null, null, 2));
      if (!validAnswer(res.output, schema) || !res.output.summary.trim()) res = { ok: false, error: 'invalid audit answer' };
      else if (readText(cfg.configPath) !== configText || readText(coveragePath) !== coverageBaseline.json ||
               registerStamp(cfg) !== registerText || !(await unchanged(cfg, row, head))) {
        res = { ok: false, error: 'Audit state or source changed during audit. Review saved answer in ' + workDir + ' and retry', stale: true };
      }
      if (control.aborted) res = { ok: false, error: 'aborted', stale: true };
    }
    if (!res.ok) {
      failed++;
      logRun({ ...base, ok: false, error: res.error });
      say(c.red(`  ✗ ${res.error}`) + c.dim(` after ${duration(ms)}`));
      if (res.stale) {
        summary.stoppedBecause = res.error;
        break;
      }
      if (res.limitHit) {
        summary.stoppedBecause = 'the provider\'s usage limit was reached; this area runs again next time';
        break;
      }
      if (++failures >= 2) {
        summary.stoppedBecause = 'two areas failed in a row';
        break;
      }
      continue;
    }
    failures = 0;
    const { fresh, addsToKnown, dropped } = reviewFindings(cfg, res.output.findings, new Set(tracked), known, [...acceptedRisks, ...rejected]);
    const date = today();
    const report = reportPath(cfg, row.area.id, date, dry ? join(RUNS, slug(cfg.name), 'dry-run') : undefined);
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
    const text = renderReport({
      cfg, row, date, commit: head, commitSubject: headSubject, model: model.name, effort,
      output: res.output, accepted: fresh, dropped, addsToKnown, checks,
      run: { ms, usage: res.usage, cost, inlined: pack.inlined.length, listed: pack.listed.length,
        pending: pack.listed, reviewedRemovals: pack.reviewedRemovals, dirty: dirtyHere, steps: steps.length },
    });
    const result = { ...base, ok: true, findings: fresh.length, dropped: dropped.length, ids: dry ? [] : fresh.map(f => f.id) };
    if (dry) {
      writeAtomic(report, text);
      logRun(result);
    } else {
      coverageBaseline = publish(cfg, coverage, { [row.area.id]: {
        commit: head, date, model: model.name, effort, findings: fresh.length, report: link,
        files: fileRecord(row, pack.inlined, pack.reviewedRemovals),
        ...(row.last?.scans ? { scans: row.last.scans } : {}),
      } }, report, text, register, result, coverageBaseline);
    }
    log.push(result);
    if (pack.listed.length) {
      summary.partial.push(row.area.id);
      warn(`${row.area.id} incomplete. ${plural(pack.listed.length, 'file')} still due. See audit status.`);
    }
    summary.done.push(row.area);
    summary.findings.push(...fresh);
    say(
      `  ${c.green('✓')} ${duration(ms)} · ${fresh.length ? c.bold(`${fresh.length} finding${fresh.length > 1 ? 's' : ''}`) : 'no findings'}` +
        (addsToKnown.length ? `, ${addsToKnown.length} added to known issues` : '') +
        (dropped.length ? c.yellow(`, ${dropped.length} held for review (see report)`) : '') +
        c.dim(` · ${cost?.fiveHour != null ? `${cost.fiveHour}% of 5-hour quota · ` : ''}${plural(steps.length, 'step')} · tokens in ${tokens(res.usage?.input)}, out ${tokens(res.usage?.output)}`),
    );
    for (const f of fresh) say(`    ${sevColor(f.severity)(f.severity.padEnd(8))} ${f.id ? c.bold(f.id) + ' ' : ''}${f.title} ${c.dim(`${f.file}:${f.line}`)}`);
    say(c.dim(`    report: ${report}`));
  }

  // The end of the run, in a few lines.
  say('');
  say(c.bold('Done.') + ` ${summary.done.length} of ${plural(queue.length, 'area')} audited` + (summary.stoppedBecause ? `; stopped because ${summary.stoppedBecause}.` : '.'));
  if (summary.partial.length) warn('Partial areas: ' + summary.partial.join(', ') + '. Use audit status before resuming without --full.');
  if (summary.findings.length) {
    const by = {};
    for (const f of summary.findings) by[f.severity] = (by[f.severity] ?? 0) + 1;
    say('Findings: ' + cfg.register.severities.filter((s) => by[s]).map((s) => sevColor(s)(`${by[s]} ${s}`)).join(', '));
    if (by.critical || by.high) say(c.yellow('Critical or high findings: review them first, and prove each with a failing test before fixing.'));
  }
  say(`Quota ${describeQuota(quota)}`);
  const left = queue.find(row => !summary.done.includes(row.area));
  if (left && !dry) say(c.dim(`Next time: ${left.area.id} is first in line for this queue. Check audit status before resuming.`));
  return control.aborted ? 130 : failed ? 1 : 0;
}

async function unchanged(cfg, row, head) {
  if (await git.head(cfg.app) !== head) return false;
  const files = areaFiles(cfg, row.area, await git.trackedFiles(cfg.app));
  if (files.length !== row.files.length || files.some(f => !row.blobs.has(f))) return false;
  const source = git.sourceBlobs(cfg.app, files, head);
  return files.every(f => source.get(f) === row.sourceBlobs.get(f));
}

function pickQueue(rows, opts) {
  if (opts.areas != null && opts.areas !== 'all' && !/^[1-9]\d*$/.test(opts.areas)) throw new UserError('--areas takes a positive integer or "all".');
  if (opts.area != null) {
    const ids = opts.area.split(',').map((s) => s.trim());
    const out = [...new Set(ids)].map((id) => {
      const r = rows.find((x) => x.area.id === id);
      if (!r) throw new UserError(`No area "${id}". Areas: ${rows.map((x) => x.area.id).join(', ')}`);
      return r;
    });
    return out;
  }
  return rows.filter(r => r.status !== 'current');
}

export function sevColor(s) {
  return { critical: c.red, high: c.red, medium: c.yellow }[s] ?? ((x) => x);
}

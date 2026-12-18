// The per-area report (written once, never edited) and the register entry text.
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { appPath } from './config.mjs';
import { issueDir } from './register.mjs';
import { duration, tokens } from './util.mjs';

export function reportPath(cfg, areaId, date, dir) {
  const base = dir ?? appPath(cfg, cfg.auditsDir);
  let p = join(base, `${date}-auditor-${areaId}.md`);
  for (let n = 2; existsSync(p); n++) p = join(base, `${date}-auditor-${areaId}-${n}.md`);
  return p;
}

/** Link from the register file to the report, as the register sees it. */
export function linkFromRegister(cfg, report) {
  return relative(dirname(appPath(cfg, cfg.register.path)), report).replace(/\\/g, '/');
}

/** Link from an issue file to the report. */
export function linkFromIssues(cfg, report) {
  return relative(issueDir(cfg), report).replace(/\\/g, '/');
}

/** Short, like the register's other entries: where, the harm, the fix. The trace lives in the report. */
export function registerBody(f, { link, date, model }) {
  const where = `\`${f.file}:${f.line}\``;
  const likely = f.confidence === 'likely' ? ' Likely, not yet proven: reproduce it with a failing test first.' : '';
  return `${where}. ${sentence(f.impact)} Fix: ${sentence(f.fix)}${likely} [${date} Auditor · ${model}](${link})`;
}

const sentence = (s) => {
  const t = String(s ?? '').trim();
  return t && !/[.!?)]$/.test(t) ? t + '.' : t;
};

/** The report of a commit scan: same sections as an area report, with the range and the areas instead of one area. */
export function renderCommitReport({ cfg, scan, date, model, effort, subject, output, accepted, dropped, addsToKnown, checks, pack, coverage, dryRun, run }) {
  const area = Object.fromEntries(cfg.areas.map(a => [a.id, a]));
  const range = `\`${scan.from.slice(0, 8)}..${scan.head.slice(0, 8)}\``;
  const L = [`# Commit scan · ${scan.head.slice(0, 8)}${subject ? ` · ${subject}` : ''} · ${date}`, ''];
  L.push(
    `Reviewed by the Auditor with **${model}${effort ? ` · ${effort}` : ''}**: the change ${range}` +
      `${scan.subjects.length ? ` (${scan.subjects.length === 1 ? '1 commit' : scan.subjects.length + ' commits'})` : ''}` +
      `${scan.dirty.length ? ', plus uncommitted edits' : ''}. ` +
      `Areas: ${scan.areas.map(a => `${a.id} (${a.risk})`).join(', ') || 'none'}` +
      `${scan.files.some(f => !f.areas.length) ? ', and code in no area' : ''}.` +
      (scan.focus ? ` Focus: ${scan.focus}.` : ''),
    '',
  );
  if (scan.subjects.length > 1) L.push('Commits:', ...scan.subjects.slice(0, 40).map(s => `- ${s}`), '');
  L.push(
    `Files: ${pack.inlined.length} shown in full with the diff` +
      (pack.diffOnly.length ? `; ${pack.diffOnly.length} as diff only (${pack.diffOnly.map(f => '`' + f + '`').join(', ')})` : '') +
      (scan.files.some(f => f.removed) ? `; removed: ${scan.files.filter(f => f.removed).map(f => '`' + f.path + '`').join(', ')}` : '') +
      '.' + (pack.cut ? ' **The diff was cut to fit:** scan a smaller range for the rest.' : ''),
    '',
  );
  if (scan.dirty.length) L.push('Working tree differs from the commit: ' + scan.dirty.join(', '), '');
  L.push(output.summary.trim(), '');

  L.push('## Findings', '');
  if (!accepted.length) L.push('None that passed the evidence check.', '');
  for (const f of accepted) {
    L.push(`### ${f.id ?? '(dry run)'} · ${f.title} · ${f.severity}`, '');
    L.push(`\`${f.file}:${f.line}\`${f.confidence === 'likely' ? ' · likely, not yet proven' : ''}`, '');
    const fence = '`'.repeat(Math.max(3, ...(f.quote.match(/`+/g) ?? []).map(s => s.length + 1)));
    L.push(fence, f.quote.trim(), fence, '');
    L.push(`${sentence(f.trace)}`, '', `**Impact.** ${sentence(f.impact)}`, '', `**Fix.** ${sentence(f.fix)}`, '');
  }
  if (addsToKnown.length) {
    L.push('## Adds to known issues', '');
    for (const f of addsToKnown) L.push(`- **${f.known}** · ${f.title}. \`${f.file}:${f.line}\` · ${f.confidence}. ${sentence(f.trace)}`, '');
  }
  L.push('## What checked out', '');
  L.push(...(output.checked.length ? output.checked.map((s) => `- ${s}`) : ['- (nothing listed)']), '');
  L.push('## Not covered', '');
  L.push(...(output.notCovered.length ? output.notCovered.map((s) => `- ${s}`) : ['- (nothing listed)']), '');
  L.push('- A commit scan reviews the change and the code it reaches, not the rest of each area. Old code that the change makes wrong elsewhere is caught by the next full area audit.', '');
  if (dropped.length) {
    L.push('## Held for review', '', 'These did not enter the register. Check the trace before dismissing them.', '');
    for (const f of dropped) L.push(`- ${f.title} (${f.severity}) · \`${f.file}:${f.line}\` · ${f.dropNote}. ${f.trace}`);
    L.push('');
  }
  L.push('## Coverage', '');
  if (coverage.recorded.length) L.push(`Recorded as reviewed by a commit scan in: ${coverage.recorded.map(id => `${id} (${area[id].risk})`).join(', ')}. A \`--full\` audit of an area reviews these files with the rest of it again.`);
  if (coverage.never.length) L.push(`Not recorded in ${coverage.never.join(', ')}: never audited as a whole, so they still need their first full audit.`);
  const unchanged = Object.keys(coverage.updates).filter(id => !coverage.recorded.includes(id));
  if (dryRun) L.push('Dry run: coverage was not updated.');
  else if (!scan.areas.length) L.push('The scan touched no mapped areas.');
  else if (unchanged.length) {
    L.push('Touched ' + unchanged.join(', ') + ', but file coverage was not updated.' +
      (pack.diffOnly.length ? ' Diff-only files stay due.' : ''));
  }
  L.push('');
  if (checks?.length) {
    L.push('## Automatic checks', '');
    for (const ch of checks) L.push(`- ${ch.name}: ${ch.ok ? 'passed' : `failed (exit ${ch.code ?? 'timeout'})`}`);
    L.push('');
  }
  L.push('## Run', '');
  L.push(`- Model: ${model}${effort ? ` · effort ${effort}` : ''} · ${duration(run.ms)} · tokens in ${tokens(run.usage?.input)} (cached ${tokens(run.usage?.cached)}), out ${tokens(run.usage?.output)}${run.steps != null ? ` · ${run.steps} tool steps` : ''}`);
  if (run.cost) L.push(`- Quota used: ${run.cost.fiveHour ?? '?'}% of the 5-hour window, ${run.cost.week ?? '?'}% of the week`);
  L.push('');
  return L.join('\n');
}

export function renderReport({ cfg, row, date, commit, commitSubject, model, effort, output, accepted, dropped, addsToKnown, checks, run }) {
  const L = [];
  const scope =
    run.pending.length
      ? `partial pass, ${run.inlined} shown and ${run.pending.length} still due`
      : row.status === 'changed' && !row.changed.size
      ? `previously deferred files (${row.unseen.length})`
      : row.status === 'changed'
      ? `changes from recorded files, last HEAD \`${row.last.commit.slice(0, 8)}\` (${row.last.date}): ${row.changed.size} file(s), ${row.changedTotal} line(s)`
      : `the whole area: ${row.files.length} file(s)`;
  L.push(`# ${row.area.name} · audit · ${date}`, '');
  L.push(
    `Audited by the Auditor with **${model}${effort ? ` · ${effort}` : ''}** at \`${commit.slice(0, 8)}\`${commitSubject ? ` (${commitSubject})` : ''}. Scope: ${scope}. Risk: ${row.area.risk}.`,
    '',
  );
  if (run.pending.length) L.push('**Partial coverage.** Still due on a later pass:', ...run.pending.map(f => '- `' + f + '`'), '');
  if (run.reviewedRemovals.length) L.push('Removed paths reviewed: ' + run.reviewedRemovals.join(', '), '');
  if (run.dirty.length) L.push('Working tree differs from the commit: ' + run.dirty.join(', '), '');
  L.push(output.summary.trim(), '');

  L.push('## Findings', '');
  if (!accepted.length) L.push('None that passed the evidence check.', '');
  for (const f of accepted) {
    L.push(`### ${f.id ?? '(dry run)'} · ${f.title} · ${f.severity}`, '');
    L.push(`\`${f.file}:${f.line}\`${f.confidence === 'likely' ? ' · likely, not yet proven' : ''}`, '');
    const fence = '`'.repeat(Math.max(3, ...(f.quote.match(/`+/g) ?? []).map(s => s.length + 1)));
    L.push(fence, f.quote.trim(), fence, '');
    L.push(`${sentence(f.trace)}`, '', `**Impact.** ${sentence(f.impact)}`, '', `**Fix.** ${sentence(f.fix)}`, '');
  }

  if (addsToKnown.length) {
    L.push('## Adds to known issues', '');
    for (const f of addsToKnown) L.push(`- **${f.known}** · ${f.title}. \`${f.file}:${f.line}\` · ${f.confidence}. ${sentence(f.trace)}`, '',
      ...f.quote.trim().split(/\r?\n/).map(line => '      ' + line), '');
    L.push('');
  }

  L.push('## What checked out', '');
  L.push(...(output.checked.length ? output.checked.map((s) => `- ${s}`) : ['- (nothing listed)']), '');

  L.push('## Not covered', '');
  L.push(...(output.notCovered.length ? output.notCovered.map((s) => `- ${s}`) : ['- (nothing listed)']), '');

  if (dropped.length) {
    L.push('## Held for review', '', 'These did not enter the register. Check the trace before dismissing them.', '');
    for (const f of dropped) L.push(`- ${f.title} (${f.severity}) · \`${f.file}:${f.line}\` · ${f.dropNote}. ${f.trace}`);
    L.push('');
  }

  if (checks?.length) {
    L.push('## Automatic checks', '');
    for (const ch of checks) L.push(`- ${ch.name}: ${ch.ok ? 'passed' : `failed (exit ${ch.code ?? 'timeout'})`}`);
    L.push('');
  }

  L.push('## Run', '');
  L.push(
    `- Model: ${model}${effort ? ` · effort ${effort}` : ''} · ${duration(run.ms)} · tokens in ${tokens(run.usage?.input)} (cached ${tokens(run.usage?.cached)}), out ${tokens(run.usage?.output)}${run.steps != null ? ` · ${run.steps} tool steps` : ''}`,
    `- Given in full: ${run.inlined} files; deferred: ${run.listed}`,
  );
  if (run.cost) L.push(`- Quota used: ${run.cost.fiveHour ?? '?'}% of the 5-hour window, ${run.cost.week ?? '?'}% of the week`);
  L.push('');
  return L.join('\n');
}

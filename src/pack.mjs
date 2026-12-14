// Builds the one message a model gets for an area: the task, the app's rules, the area's
// source (with line numbers), what changed since the last audit, check results and known issues.
// Everything the script can gather without a model is gathered here, so the model spends its
// quota reading code, not finding it.
import { readFileSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { join } from 'node:path';
import { appPath } from './config.mjs';
import * as git from './git.mjs';
import { matchAny } from './glob.mjs';
import { ROOT, UserError, outsideFences, readText } from './util.mjs';

export function prompt(name, vars = {}) {
  const text = readFileSync(join(ROOT, 'prompts', `${name}.md`), 'utf8');
  return text.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');
}

/** "AGENTS.md#Non-negotiables" → that section; "README.md" → the whole file. */
export function readRule(cfg, spec) {
  const [file, heading] = spec.split('#');
  const text = readText(appPath(cfg, file));
  if (text === undefined) throw new UserError(`Rule file ${file} (from auditor.json "rules") doesn't exist.`);
  if (!heading) return text.trim();
  const lines = text.split(/\r?\n/);
  const headings = outsideFences(lines).map(l => l.match(/^(#{1,6})\s+(.+)/));
  const start = headings.findIndex(
    m => m?.[2].toLowerCase().startsWith(heading.toLowerCase()),
  );
  if (start < 0) throw new UserError(`No heading "${heading}" in ${file} (from auditor.json "rules").`);
  const level = headings[start][1].length;
  let end = start + 1;
  while (end < lines.length && !(headings[end]?.[1].length <= level)) end++;
  return lines.slice(start, end).join('\n').trim();
}

export function numbered(text) {
  const lines = text.split('\n');
  const w = String(lines.length).length;
  return lines.map((l, i) => `${String(i + 1).padStart(w)}| ${l}`).join('\n');
}

const fence = (text) => {
  let f = '```';
  while (text.includes(f)) f += '`';
  return f;
};

// Budget complete removal diffs and numbered source before optional diff context.
export function sourceBlock(cfg, f) {
  const bytes = readFileSync(appPath(cfg, f));
  if (bytes.includes(0)) return { reason: 'binary' };
  if (!isUtf8(bytes)) return { reason: 'not UTF-8' };
  const text = bytes.toString('utf8').replace(/\r\n/g, '\n');
  if (text.length > cfg.context.maxFileChars) return { reason: text.length + ' chars exceeds maxFileChars' };
  const body = numbered(text);
  const fn = fence(body);
  const block = `## ${f}\n\n${fn}\n${body}\n${fn}`;
  if (block.length > cfg.context.maxInlineChars) return { reason: 'numbered source exceeds maxInlineChars' };
  return { block };
}

export function planSources(cfg, row) {
  const due = row.files.filter(f => row.status === 'never' || row.status === 'full' || row.changed.has(f) || row.unseen.includes(f));
  const blocks = new Map(due.map(f => [f, sourceBlock(cfg, f)]));
  const history = f => matchAny(f, cfg.history);
  due.sort((a, b) => Number(row.changed.has(b)) - Number(row.changed.has(a)) ||
    Number(history(a)) - Number(history(b)) ||
    (history(a) ? b.localeCompare(a) : (blocks.get(a).block?.length ?? 0) - (blocks.get(b).block?.length ?? 0)));
  let budget = cfg.context.maxInlineChars;
  const removalDiffs = [], reviewedRemovals = [], deferredRemovals = [];
  for (const file of row.removed) {
    const diff = row.removalDiffs?.get(file);
    if (diff && diff.length <= budget) {
      removalDiffs.push(diff);
      reviewedRemovals.push(file);
      budget -= diff.length;
    } else deferredRemovals.push(file);
  }
  const sources = [], inlined = [], deferred = [], blocked = [];
  for (const file of due) {
    const { block, reason } = blocks.get(file);
    if (reason) blocked.push({ file, reason });
    else if (block.length + (sources.length ? 2 : 0) > budget) deferred.push(file);
    else {
      budget -= block.length + (sources.length ? 2 : 0);
      inlined.push(file);
      sources.push(block);
    }
  }
  return { sources, inlined, deferred, blocked, budget, removalDiffs, reviewedRemovals, deferredRemovals,
    actionable: !!(inlined.length || reviewedRemovals.length) };
}

/**
 * Build the audit message for one planned area.
 * Returns { text, inlined, listed, chars } so the caller can report what the model was given.
 */
export async function buildAuditPack(cfg, row, { checks, known, accepted, rejected }) {
  const { area, status, changed, last } = row;
  const { inlined, sources, deferred, blocked, budget, removalDiffs, reviewedRemovals, deferredRemovals } = planSources(cfg, row);
  const listed = [...deferred, ...blocked.map(b => b.file), ...deferredRemovals];
  const parts = [];

  parts.push(prompt('audit'));

  if (cfg.rules.length) {
    parts.push('# The app\'s rules\n\nFindings that break these rules matter most.\n\n' +
      cfg.rules.map((r) => readRule(cfg, r)).join('\n\n'));
  }

  const scope =
    listed.length
      ? 'Only review the supplied files and the effects of removed paths. The rest of this area needs another pass.'
      : status === 'changed'
      ? `Changes since ${last.date}. Review the supplied files and the effects of removed paths. Unchanged files and legacy gaps outside this list are not part of this pass.\n` +
        (row.fresh.size ? `${row.fresh.size} file(s) joined the area. Review new files in full.\n` : '') +
        (row.unseen.length ? 'Review previously deferred files in full.\n' : '')
      : status === 'never'
        ? 'The whole area. It has not been audited before (or its record is gone).'
        : `The whole area, again: a full re-audit${last ? ` (last audited ${last.date})` : ''}. Earlier audits mostly saw changes, not how old code reads around them now. Audit it as if for the first time.`;
  parts.push(
    [
      `# The area: ${area.name}`,
      '',
      `- App: ${cfg.name}`,
      `- Risk: ${area.risk}`,
      `- Scope: ${scope}`,
      area.notes ? `- Notes: ${area.notes}` : null,
      area.focus?.length ? `- Look especially for: ${area.focus.join('; ')}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
  );

  const diffFiles = row.diffFiles.filter(f => inlined.includes(f));
  let diffText = budget && diffFiles.length ? await git.diff(cfg.app, last.commit, diffFiles) : '';
  const cut = diffText.length > budget;
  if (cut) diffText = diffText.slice(0, budget);
  const labels = inlined.map(f => '- ' + f + (row.fresh.has(f) ? ' (new to this area)' :
    row.unseen.includes(f) ? ' (never shown)' : changed.has(f) ? ' (changed)' : ''));
  parts.push([
    '# Files in this area',
    inlined.length ? 'Shown in full below with line numbers. Use these copies directly.' : 'This pass covers removals. Check the affected callers.',
    ...labels,
    ...reviewedRemovals.map(f => '- ' + f + ' (removed, check remaining callers)'),
    ...(listed.length ? [listed.length + ' other files deferred. Do not fetch them to finish this pass.'] : []),
    'For supplied source, the diff is optional context. For removals, review the complete deletion diffs.',
    cut ? 'The diff was cut to fit.' : '',
  ].filter(Boolean).join('\n'));

  if (removalDiffs.length) {
    const removals = removalDiffs.join('');
    const fn = fence(removals);
    parts.push('# Deletion diffs\n\n' + fn + 'diff\n' + removals + fn);
  }
  if (diffText) {
    const fn = fence(diffText);
    parts.push(`# What changed since the last audit\n\n${fn}diff\n${diffText}\n${fn}`);
  }

  parts.push(...contextParts({ checks, known, accepted, rejected }));

  if (sources.length) parts.push('# Source\n\n' + sources.join('\n\n'));

  const text = parts.join('\n\n---\n\n') + '\n';
  return { text, inlined, listed, deferred, blocked, reviewedRemovals, chars: text.length };
}

const RISK_RANK = { high: 0, medium: 1, low: 2 };

/**
 * The message for a commit scan: the change itself (its diff) comes first, then the changed files
 * in full as far as they fit, ordered by the risk of their areas and the size of their change.
 * `scan` comes from commit.mjs: { from, head, subjects, dirty, focus, files, areas }.
 * Returns { text, inlined, diffOnly, cut, chars }.
 */
export async function buildCommitPack(cfg, scan, { checks, known, accepted, rejected }) {
  const parts = [prompt('commit')];
  if (cfg.rules.length) {
    parts.push('# The app\'s rules\n\nFindings that break these rules matter most.\n\n' +
      cfg.rules.map((r) => readRule(cfg, r)).join('\n\n'));
  }

  const shown = scan.subjects.slice(0, 40);
  parts.push([
    '# The change',
    '',
    `- App: ${cfg.name}`,
    `- Range: \`${scan.from.slice(0, 8)}..${scan.head.slice(0, 8)}\`${scan.dirty.length ? ', plus uncommitted edits in ' + scan.dirty.join(', ') : ''}`,
    scan.focus ? `- Look especially for: ${scan.focus}` : null,
    shown.length ? `- Commits (newest first):\n${shown.map(s => '  - ' + s).join('\n')}${scan.subjects.length > shown.length ? `\n  - … and ${scan.subjects.length - shown.length} older` : ''}` : null,
  ].filter(s => s !== null).join('\n'));

  const areaLines = scan.areas.map(a => [
    `## ${a.name} · ${a.risk} risk`,
    a.notes ? a.notes : null,
    a.focus?.length ? `Look especially for: ${a.focus.join('; ')}` : null,
    'Changed here: ' + scan.files.filter(f => f.areas.includes(a.id)).map(f => '`' + f.path + '`').join(', '),
  ].filter(Boolean).join('\n\n'));
  const loose = scan.files.filter(f => !f.areas.length);
  if (loose.length) areaLines.push('## Code in no area\n\n' + loose.map(f => '`' + f.path + '`').join(', '));
  parts.push('# Areas it touches\n\n' + areaLines.join('\n\n'));

  // The diff is the subject: it gets up to half the budget, the files in full get the rest.
  const max = cfg.context.maxInlineChars;
  let diffText = await git.diff(cfg.app, scan.from, scan.files.map(f => f.path));
  const cut = diffText.length > Math.floor(max / 2);
  if (cut) diffText = diffText.slice(0, Math.floor(max / 2));
  let budget = max - diffText.length;
  const rank = f => Math.min(...f.areas.map(id => RISK_RANK[cfg.areas.find(a => a.id === id).risk]), 1);
  const present = scan.files.filter(f => !f.removed).sort((a, b) => rank(a) - rank(b) || b.changed - a.changed || a.path.localeCompare(b.path));
  const sources = [], inlined = [], diffOnly = [];
  for (const f of present) {
    const { block } = sourceBlock(cfg, f.path);
    if (!block || block.length + 2 > budget) { diffOnly.push(f.path); continue; } // too big, binary, or no room left
    budget -= block.length + 2;
    inlined.push(f.path);
    sources.push(block);
  }

  parts.push([
    '# Files changed',
    ...inlined.map(f => '- ' + f + ' (in full below)'),
    ...diffOnly.map(f => '- ' + f + ' (diff only: no room to show it in full; read it with your tools if a lead needs it)'),
    ...scan.files.filter(f => f.removed).map(f => '- ' + f.path + ' (removed, check remaining callers)'),
    cut ? 'The diff was cut to fit. Changes past the cut are not part of this pass: say so in `notCovered`.' : '',
  ].filter(Boolean).join('\n'));
  const fn = fence(diffText);
  parts.push(`# The diff\n\n${fn}diff\n${diffText}\n${fn}`);
  parts.push(...contextParts({ checks, known, accepted, rejected }));
  if (sources.length) parts.push('# Source, as it is now\n\n' + sources.join('\n\n'));

  const text = parts.join('\n\n---\n\n') + '\n';
  return { text, inlined, diffOnly, cut, chars: text.length };
}

/** What the model is told after the area or change:checks already run and the register (open, accepted, rejected). */
function contextParts({ checks, known, accepted, rejected }) {
  const out = [];
  if (checks?.length) {
    out.push(
      '# Automatic checks, already run\n\nDon\'t report what these already report unless you add a cause or a consequence they miss.\n\n' +
        checks
          .map((ch) =>
            ch.ok
              ? `- ${ch.name}: passed`
              : `- ${ch.name}: FAILED (exit ${ch.code ?? 'timeout'})\n\n${fence(ch.tail)}\n${ch.tail}\n${fence(ch.tail)}`,
          )
          .join('\n'),
    );
  }

  if (known?.length) {
    out.push(
      '# Already known, open issues\n\nDon\'t report these again. If you find something new about one, say so in its finding\'s `known` field.\n\n' +
        known.map(e => `- ${e.id} · ${e.title} · ${e.severity} ${e.body.match(/`[^`\n]+:\d+`/)?.[0] ?? ''}`).join('\n'),
    );
  }

  if (accepted?.length) {
    out.push(
      '# Accepted risks and by-design behaviour\n\nThe owner decided to live with these. Don\'t report them, or a variant that is the same trade-off. Report it only if the code now does something worse than the entry says.\n\n' +
        accepted.map((e) => `- ${e.text}`).join('\n'),
    );
  }

  if (rejected?.length) {
    out.push(
      '# Rejected: reported before, not bugs\n\nAn earlier audit reported these and the owner showed they are not defects (the reason follows each). Don\'t report them again.\n\n' +
        rejected.map((e) => `- ${e.text}`).join('\n'),
    );
  }

  return out;
}

/** The message for re-checking one register entry. */
export function buildVerifyPack(cfg, entry, files) {
  const parts = [prompt('verify')];
  if (cfg.rules.length) parts.push('# The app\'s rules\n\n' + cfg.rules.map((r) => readRule(cfg, r)).join('\n\n'));
  parts.push(`# The finding to check\n\n### ${entry.id} · ${entry.title} · ${entry.severity}\n\n${entry.body}`);
  const shown = [];
  let budget = cfg.context.maxInlineChars;
  const sources = [];
  for (const f of files) {
    const { block } = sourceBlock(cfg, f);
    if (!block || block.length > budget) continue;
    sources.push(block);
    budget -= block.length + 2;
    shown.push(f);
  }
  if (sources.length) parts.push('# Source the finding names\n\n' + sources.join('\n\n'));
  return { text: parts.join('\n\n---\n\n') + '\n', shown };
}

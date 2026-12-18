// What has been audited, at which commit, and what to audit next.
// coverage.json is the record; coverage.md is a view of it for people, rewritten on each save.
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { appPath } from './config.mjs';
import * as git from './git.mjs';
import { matchAny } from './glob.mjs';
import { UserError, parseJson, readText } from './util.mjs';

const RISK_WEIGHT = { high: 3, medium: 2, low: 1 };
const RISK_ORDER = { high: 0, medium: 1, low: 2 };

export function coveragePaths(cfg) {
  const dir = appPath(cfg, cfg.auditsDir);
  return { json: join(dir, 'coverage.json'), md: join(dir, 'coverage.md') };
}

export function loadCoverage(cfg) {
  const path = coveragePaths(cfg).json;
  return parseCoverage(readText(path), path);
}

export function coverageSnapshot(cfg) {
  const paths = coveragePaths(cfg);
  const json = readText(paths.json);
  return { json, md: readText(paths.md), state: parseCoverage(json, paths.json) };
}

function parseCoverage(text, path) {
  if (text === undefined) return { areas: {} };
  const state = parseJson(text, path);
  if (!state?.areas || typeof state.areas !== 'object' || Array.isArray(state.areas)) throw new UserError('Invalid coverage.json. Restore it from git.');
  return state;
}

/** The files of each area: tracked files matching its paths, minus exclusions. */
export function areaFiles(cfg, area, tracked) {
  const exclude = [...cfg.exclude, ...(area.exclude ?? [])];
  if (cfg.auditsDir) exclude.push(cfg.auditsDir.replace(/\/$/, '') + '/coverage.json',
    cfg.auditsDir + '/coverage.md', cfg.auditsDir + '/*-auditor-*.md');
  if (cfg.register?.path) exclude.push(cfg.register.path, cfg.register.dir ?? cfg.register.path.replace(/\.md$/i, ''));
  return tracked.filter((f) => matchAny(f, area.paths) && !matchAny(f, exclude));
}

// Files that count as code for the "belongs to no area" check.
export const CODE = /\.([mc]?[jt]sx?|py|go|rs|rb|java|kts?|gradle|swift|cs|php|sql|vue|svelte|dart|c|cc|cpp|hpp|h|mm?|html?|s[ac]ss|css|less|sh|bash|ps1|bat|cmd|lua|exs?|scala|graphql|gql|astro|pl|r)$/i;

/** Tracked code files that no area covers and that aren't excluded: gaps in a full sweep. */
export function uncoveredFiles(cfg, tracked) {
  return tracked.filter(
    (f) => CODE.test(f) && !matchAny(f, cfg.exclude) && !cfg.areas.some((a) => matchAny(f, a.paths) && !matchAny(f, a.exclude ?? [])),
  );
}

/**
 * Does the map still fit the code? Run before every audit and in status. Returns:
 *  uncovered  code files in no area, each with the area that holds most of its folder (or null)
 *  empty      areas whose globs match no file (the feature moved or was removed)
 *  deadGlobs  [area id, glob] pairs that match nothing while the area still has files
 *  oversized  areas bigger than the message budget: some files are only listed by name, split them
 *  overlaps   files in two or more areas: audited (and paid for) more than once
 */
export function mapHealth(cfg, tracked, untracked = []) {
  const unstaged = untracked.filter(f => CODE.test(f) && !matchAny(f, cfg.exclude));
  const files = new Map(cfg.areas.map((a) => [a.id, areaFiles(cfg, a, tracked)]));
  const uncovered = uncoveredFiles(cfg, tracked).map((f) => {
    const dir = dirname(f);
    let best = null;
    let most = 0;
    for (const [id, fs] of files) {
      const n = fs.filter((x) => dirname(x) === dir).length;
      if (n > most) [best, most] = [id, n];
    }
    return { file: f, suggest: best };
  });
  const empty = cfg.areas.filter((a) => !files.get(a.id).length).map((a) => a.id);
  const deadGlobs = [];
  for (const a of cfg.areas) {
    if (!files.get(a.id).length) continue;
    for (const g of a.paths) if (!tracked.some((f) => matchAny(f, [g]))) deadGlobs.push([a.id, g]);
  }
  const size = (f) => {
    try {
      return statSync(join(cfg.app, f)).size;
    } catch {
      return 0;
    }
  };
  const oversized = cfg.areas
    .map((a) => ({ id: a.id, chars: files.get(a.id).reduce((s, f) => s + size(f), 0) }))
    .filter((a) => a.chars > cfg.context.maxInlineChars);
  const owners = new Map();
  for (const [id, fs] of files) for (const f of fs) owners.set(f, [...(owners.get(f) ?? []), id]);
  const overlaps = [...owners].filter(([, ids]) => ids.length > 1).map(([file, ids]) => ({ file, areas: ids }));
  return { uncovered, empty, deadGlobs, oversized, overlaps, unstaged,
    ok: ![uncovered, empty, deadGlobs, oversized, overlaps, unstaged].some(a => a.length) };
}

/** Lines describing map problems, for status and the start of a run. Empty when all is well. */
export function describeHealth(h, cfg) {
  const out = [];
  if (h.unstaged.length) {
    out.push('Untracked code is outside the audit. Stage shipped files or exclude them:');
    for (const f of h.unstaged) out.push('  ' + f);
  }
  if (h.uncovered.length) {
    out.push(`${h.uncovered.length} code file${h.uncovered.length > 1 ? 's are' : ' is'} in no area. Add to an area in auditor.json, or to "exclude" if not shipped:`);
    for (const u of h.uncovered.slice(0, 15)) out.push(`  ${u.file}${u.suggest ? `  → likely ${u.suggest}` : '  → new folder: a new area?'}`);
    if (h.uncovered.length > 15) out.push(`  … and ${h.uncovered.length - 15} more`);
  }
  for (const id of h.empty) out.push(`Area ${id} matches no file: the feature moved or was removed. Fix its paths or delete it.`);
  for (const [id, g] of h.deadGlobs) out.push(`Area ${id}: "${g}" matches nothing (renamed?).`);
  if (h.overlaps.length) {
    out.push(`${h.overlaps.length} file${h.overlaps.length > 1 ? 's are' : ' is'} in more than one area (audited each time; keep only if deliberate):`);
    for (const o of h.overlaps.slice(0, 8)) out.push(`  ${o.file}  → ${o.areas.join(', ')}`);
    if (h.overlaps.length > 8) out.push(`  … and ${h.overlaps.length - 8} more`);
  }
  for (const o of h.oversized) out.push(`Area ${o.id} is ${Math.round(o.chars / 1000)}k, over the ${Math.round(cfg.context.maxInlineChars / 1000)}k source budget by raw size. Check the numbered source fit or split it.`);
  return out;
}

/**
 * Status of every area: never audited, changed since its audit, or current.
 * Sorted in the order they should be audited.
 */
export async function plan(cfg, coverage, tracked) {
  // Tracking is per file: the blob each file had when it was audited, and whether the model was
  // shown it in full. A file is due when its content differs from the audited one, or when it
  // joined the area after the area's audit (map edits), whatever the commits say.
  const areaLists = cfg.areas.map((area) => areaFiles(cfg, area, tracked));
  for (const f of new Set(areaLists.flat())) {
    if (!lstatSync(appPath(cfg, f)).isFile()) throw new UserError('Unsupported link or submodule. Exclude or audit separately: ' + f);
  }
  const trackedSet = new Set(tracked);
  const trees = new Map();
  const commits = new Map();
  const paths = [...new Set(areaLists.flat())];
  const current = await git.blobs(cfg.app, paths);
  const source = git.sourceBlobs(cfg.app, paths, current.values().next().value);
  const rows = [];
  for (const [i, area] of cfg.areas.entries()) {
    const files = areaLists[i];
    const last = Object.hasOwn(coverage.areas, area.id) ? coverage.areas[area.id] : null;
    let removed = [];
    let diffFiles = [];
    const removalDiffs = new Map();
    let status = 'never';
    const changed = new Map();
    let fresh = new Set(); // in the area now, never audited as part of it
    let unseen = []; // deferred in an earlier pass
    let lostCommit = false;
    let record = null;
    if (last && (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(last.commit) ||
        (last.files && (typeof last.files !== 'object' || Array.isArray(last.files) ||
          Object.values(last.files).some(record => !record?.blob || ![true, false, null].includes(record.shown)))))) {
      throw new UserError('Invalid coverage record for ' + area.id + '. Restore coverage.json from git.');
    }
    if (last && !commits.has(last.commit)) commits.set(last.commit, await git.commitExists(cfg.app, last.commit));
    const hasCommit = last && commits.get(last.commit);
    if (last) {
      record = last.files ?? null;
      if (!record && hasCommit) {
        // Today's globs alone cannot tell whether an old file belonged to this area.
        if (!trees.has(last.commit)) {
          const tree = await git.treeBlobs(cfg.app, last.commit);
          const path = relative(cfg.app, cfg.configPath ?? join(cfg.app, 'auditor.json')).replace(/\\/g, '/');
          const map = tree.has(path) ? await git.mapAt(cfg.app, last.commit, path) : null;
          trees.set(last.commit, { tree, map });
        }
        const { tree, map } = trees.get(last.commit);
        const former = map?.areas.find(a => a.id === area.id);
        const oldArea = former ?? area;
        const oldCfg = former ? { ...cfg, exclude: map.exclude ?? [] } : cfg;
        const paths = map && !former ? [] : areaFiles(oldCfg, oldArea, [...tree.keys()]);
        record = Object.fromEntries(paths.map(f => [f, { blob: tree.get(f), shown: null }]));
      }
      if (!record) {
        lostCommit = true; // no record and its commit is gone: audit it again in full
      } else {
        // Legacy records stored only Git's filtered id. Reuse one only when it also matches the source.
        const due = files.filter((f) => reviewedSource(record[f]) !== source.get(f));
        fresh = new Set(due.filter((f) => !record[f]));
        const edited = due.filter((f) => record[f]);
        // A path transferred to another area is not a deletion. Its new owner decides scope.
        removed = Object.keys(record).filter(f => !trackedSet.has(f) && !matchAny(f, cfg.exclude));
        const candidates = [...edited, ...removed];
        if (hasCommit && candidates.length) {
          const old = await git.treeBlobs(cfg.app, last.commit, candidates);
          diffFiles = candidates.filter(f => old.has(f) && old.get(f) === record[f].blob);
        }
        const lines = await git.changedLines(cfg.app, last.commit, diffFiles);
        for (const f of edited) changed.set(f, lines.get(f) ?? lineCount(cfg, f));
        for (const f of fresh) changed.set(f, lineCount(cfg, f));
        for (const f of removed) {
          changed.set(f, lines.get(f) ?? 0);
          const delta = diffFiles.includes(f) ? await git.diff(cfg.app, last.commit, [f]) : '';
          const text = delta || await git.deletedBlobDiff(cfg.app, f, record[f].blob);
          if (text && !/^Binary files .* differ$/m.test(text)) removalDiffs.set(f, text);
        }
        unseen = files.filter(f => !changed.has(f) && record[f]?.shown === false);
        status = changed.size || unseen.length ? 'changed' : 'current';
      }
    }
    const changedTotal = [...changed.values()].reduce((a, b) => a + b, 0);
    rows.push({
      area,
      files,
      last,
      record,
      blobs: new Map(files.map((f) => [f, current.get(f)])),
      sourceBlobs: new Map(files.map(f => [f, source.get(f)])),
      removed, diffFiles, removalDiffs,
      legacy: files.filter(f => record?.[f]?.shown == null && reviewedSource(record?.[f]) === source.get(f)).length,
      status,
      changed,
      fresh,
      unseen,
      changedTotal,
      lostCommit,
      score: status === 'changed' ? changedTotal * RISK_WEIGHT[area.risk] : 0,
    });
  }
  const order = (r) => (r.status === 'never' ? 0 : r.status === 'changed' ? 1 : 2);
  return rows.sort(
    (a, b) =>
      order(a) - order(b) ||
      (a.status === 'never' ? RISK_ORDER[a.area.risk] - RISK_ORDER[b.area.risk] : b.score - a.score) ||
      cfg.areas.indexOf(a.area) - cfg.areas.indexOf(b.area),
  );
}

export const reviewedSource = record => record?.source ?? record?.blob;

/** What to record for an audited area's files: the blob the model read, and whether it was shown in full. */
export function fileRecord(row, inlined, reviewedRemovals = []) {
  const shownNow = new Set(inlined);
  const files = Object.fromEntries(
    row.files.map((f) => {
      const blob = row.blobs.get(f);
      const before = row.record?.[f];
      const source = row.sourceBlobs.get(f);
      const carry = row.status === 'changed' && reviewedSource(before) === source;
      const shown = shownNow.has(f) ? true : carry ? before.shown ?? null : false;
      // A file last reviewed by a commit scan stays marked as such until an area audit shows it in full.
      return [f, !shownNow.has(f) && carry && before.via ? { blob, source, shown, via: before.via } : { blob, source, shown }];
    }),
  );
  const reviewed = new Set(reviewedRemovals);
  for (const file of row.removed ?? []) {
    if (!reviewed.has(file)) Object.defineProperty(files, file, { value: row.record[file], enumerable: true });
  }
  return files;
}

/**
 * What a commit scan records. In each area that has a per-file record already, the files shown in
 * full get their current blob, marked `via: 'commit'`; removals the scan reviewed leave the record.
 * Areas never audited (or with only a legacy record) are left alone: they still need a full audit.
 * Returns { updates: { areaId: entry }, recorded: [ids], never: [ids] }.
 */
export function scanRecords(cfg, coverage, scan, { inlined, cut, blobs, sourceBlobs, scanEntry }) {
  const shown = new Set(inlined);
  const updates = {}, recorded = [], never = [];
  for (const area of scan.areas) {
    const last = Object.hasOwn(coverage.areas, area.id) ? coverage.areas[area.id] : null;
    if (!last?.files) { never.push(area.id); continue; }
    const files = { ...last.files };
    let touched = false;
    for (const f of scan.files.filter(x => x.areas.includes(area.id))) {
      if (f.removed) {
        if (!cut && Object.hasOwn(files, f.path)) { delete files[f.path]; touched = true; }
      } else if (shown.has(f.path)) {
        files[f.path] = { blob: blobs.get(f.path), source: sourceBlobs.get(f.path), shown: true, via: 'commit' };
        touched = true;
      }
    }
    updates[area.id] = { ...last, files, scans: [...(last.scans ?? []), scanEntry].slice(-10) };
    if (touched) recorded.push(area.id);
  }
  return { updates, recorded, never };
}

function lineCount(cfg, f) {
  try {
    return readFileSync(join(cfg.app, f), 'utf8').split('\n').length;
  } catch {
    return 0;
  }
}

export function renderMarkdown(cfg, coverage) {
  const lines = [
    `# Audit coverage · ${cfg.name}`,
    '',
    'Written by the Auditor after every audited area; edit `auditor.json`, not this file. `coverage.json` is the record.',
    '',
    '| Area | Risk | Last audited | Commit | Model | Findings | Files shown in full | Report |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const area of cfg.areas) {
    const e = coverage.areas[area.id];
    if (!e) {
      lines.push(`| ${area.name.replaceAll('|', '\\|')} | ${area.risk} | never | | | | | |`);
      continue;
    }
    const report = e.report ? `[${e.report.split('/').pop()}](${e.report.split('/').pop()})` : '';
    const recs = e.files ? Object.values(e.files) : null;
    const viaScan = recs ? recs.filter(x => x.via === 'commit').length : 0;
    const scan = e.scans?.length ? e.scans[e.scans.length - 1] : null;
    const shown = recs ? `${recs.filter(x => x.shown).length} of ${recs.length}` +
      (viaScan ? ` · ${viaScan} by commit scan${scan ? ` (last ${scan.date}, \`${scan.commit.slice(0, 8)}\`)` : ''}` : '') +
      (recs.some(x => x.shown === false) ? ' · pending' : '') +
      (recs.some(x => x.shown == null) ? ' · legacy unknown' : '') : 'legacy unknown';
    lines.push(
      `| ${area.name.replaceAll('|', '\\|')} | ${area.risk} | ${e.date} | \`${e.commit.slice(0, 8)}\` | ${e.model}${e.effort ? ` · ${e.effort}` : ''} | ${e.findings ?? 0} | ${shown} | ${report} |`,
    );
  }
  return lines.join('\n') + '\n';
}

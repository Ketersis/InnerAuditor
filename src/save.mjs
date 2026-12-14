// A completed answer can be published again after interruption without another call.
// Only replay unchanged destinations or a file already written by this transaction.
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { appPath } from './config.mjs';
import { coveragePaths, renderMarkdown } from './coverage.mjs';
import { logRun, readLog } from './quota.mjs';
import { RUNS, UserError, readJson, readText, writeAtomic, writeJson } from './util.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
export const pendingPath = cfg => join(RUNS, 'pending-' + digest(realpathSync(cfg.app)) + '.json');

/** `updates`: { areaId: entry } for every area record this run changes (one for an area audit, several for a commit scan). */
export function publish(cfg, coverage, updates, report, text, register, log, baseline) {
  const paths = coveragePaths(cfg);
  const state = { ...coverage, areas: { ...coverage.areas, ...updates } };
  const md = renderMarkdown(cfg, state);
  const json = JSON.stringify(state, null, 2) + '\n';
  const outputs = [[report, text, undefined]];
  if (register) outputs.push([register.path, register.text, baseline.registerText]);
  outputs.push([paths.md, md, baseline.md], [paths.json, json, baseline.json]);
  const files = outputs.map(([path, content, before]) => ({
    path: relative(cfg.app, path), before: digest(JSON.stringify(before ?? null)), content,
  }));
  if (new Set(files.map(f => f.path)).size !== files.length) throw new UserError('Audit output paths overlap.');
  writeJson(pendingPath(cfg), { files, log: { ...log, runId: randomUUID() } });
  recover(cfg);
  coverage.areas = state.areas;
  return { json, md };
}

export function recover(cfg) {
  const path = pendingPath(cfg);
  const pending = readJson(path);
  if (!pending) return false;
  const verify = (file, dest) => {
    const current = readText(dest);
    if (current === file.content) return false;
    if (digest(JSON.stringify(current ?? null)) !== file.before) {
      throw new UserError(`Recovery stopped. ${file.path} changed. Reconcile it with ${path} before retrying.`);
    }
    return true;
  };
  const changes = pending.files.map(file => [file, appPath(cfg, file.path)])
    .filter(([file, dest]) => verify(file, dest));
  for (const [file, dest] of changes) writeAtomic(dest, file.content, () => verify(file, dest));
  if (!readLog().some(r => r.runId === pending.log.runId)) logRun(pending.log);
  rmSync(path);
  return pending.log;
}

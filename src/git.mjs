// The few git questions the Auditor asks. Always read-only.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { appPath } from './config.mjs';
import { UserError, run } from './util.mjs';

async function git(app, args, { allowFail = false } = {}) {
  const r = await run('git', ['-C', app, '-c', 'core.quotepath=off', '--literal-pathspecs', ...args]);
  if (r.code !== 0 && !allowFail) {
    throw new UserError(`git ${args[0]} failed in ${app}:\n  ${r.stderr.trim() || r.stdout.trim()}`);
  }
  return r;
}

export async function head(app) {
  const r = await git(app, ['rev-parse', 'HEAD'], { allowFail: true });
  if (r.code !== 0) throw new UserError(`${app} is not a git repository with at least one commit.`);
  return r.stdout.trim();
}

export async function trackedFiles(app) {
  const r = await git(app, ['ls-files', '--cached', '-z']);
  const removed = await git(app, ['ls-files', '--deleted', '-z']);
  const missing = new Set(removed.stdout.split('\0'));
  const files = r.stdout.split('\0').filter(Boolean);
  if (new Set(files).size !== files.length) throw new UserError('Resolve git conflicts before auditing.');
  return files.filter((f) => !missing.has(f));
}

export async function untrackedFiles(app) {
  const r = await git(app, ['ls-files', '--others', '--exclude-standard', '-z']);
  return r.stdout.split('\0').filter(Boolean);
}

export async function commitExists(app, sha) {
  const r = await git(app, ['cat-file', '-e', `${sha}^{commit}`], { allowFail: true });
  return r.code === 0;
}

/** Changed lines per file between `from` and the working tree (what the model reads), limited to `files`. */
export async function changedLines(app, from, files) {
  const out = new Map();
  if (!files.length) return out;
  const base = await diffBase(app, from);
  // Pass paths through a pathspec file-less loop to stay under command-line limits.
  for (const chunk of chunks(files, 200)) {
    const r = await git(app, ['diff', '--numstat', '-z', '--no-renames', base, '--', ...chunk]);
    for (const record of r.stdout.split('\0')) {
      const m = record.match(/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/);
      if (!m) continue;
      const n = (m[1] === '-' ? 0 : +m[1]) + (m[2] === '-' ? 0 : +m[2]);
      out.set(m[3], n);
    }
  }
  return out;
}

export async function diff(app, from, files, context = 4) {
  const base = await diffBase(app, from);
  let text = '';
  for (const chunk of chunks(files, 200)) {
    const r = await git(app, ['diff', `-U${context}`, '--no-renames', base, '--', ...chunk]);
    text += r.stdout;
  }
  return text;
}

/** Build a deletion diff from the recorded blob when a commit diff is unavailable. */
export async function deletedBlobDiff(app, file, blob) {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(blob)) return '';
  const r = await git(app, ['cat-file', 'blob', blob], { allowFail: true });
  if (r.code !== 0 || /[\0\uFFFD]/.test(r.stdout)) return '';
  const lines = r.stdout.split('\n');
  const newline = r.stdout.endsWith('\n');
  if (newline || !r.stdout) lines.pop();
  const header = '--- a/' + file + '\n+++ /dev/null\n';
  if (!lines.length) return header;
  return header + '@@ -1,' + lines.length + ' +0,0 @@\n' + lines.map(l => '-' + l).join('\n') + '\n' +
    (newline ? '' : '\\ No newline at end of file\n');
}

/**
 * The Git blob id of each working tree file after Git's clean filters.
 * Used to match historical trees and retrieve deletion diffs.
 */
export async function blobs(app, files) {
  const out = new Map();
  if (files.some(f => /[\n\r]|^"/.test(f))) throw new UserError('Unsupported newline or initial quote in a file name.');
  for (const chunk of chunks(files, 500)) {
    const r = await run('git', ['-C', app, 'hash-object', '--stdin-paths'], { input: chunk.join('\n') + '\n' });
    const ids = r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    if (r.code !== 0 || ids.length !== chunk.length) throw new UserError(`git hash-object failed in ${app}:\n  ${r.stderr.trim()}`);
    chunk.forEach((f, i) => out.set(f, ids[i]));
  }
  return out;
}

/** Fingerprint the source as the model reads it, normalizing text line endings as the pack does. */
export function sourceBlobs(app, files, gitId) {
  const algorithm = gitId?.length === 64 ? 'sha256' : 'sha1';
  return new Map(files.map(file => {
    const raw = readFileSync(appPath({ app }, file));
    const bytes = isUtf8(raw) && !raw.includes(0)
      ? Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n')) : raw;
    const id = createHash(algorithm).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    return [file, id];
  }));
}

/** Blob ids of `files` as they were at `commit`; files absent there are missing from the map. */
export async function treeBlobs(app, commit, files) {
  const out = new Map();
  if (commit === ROOT_RANGE) return out;
  for (const chunk of files ? chunks(files, 200) : [[]]) {
    const r = await git(app, ['ls-tree', '-r', '-z', commit, '--', ...chunk]);
    for (const rec of r.stdout.split('\0').filter(Boolean)) {
      const m = rec.match(/^\d+ blob ([0-9a-f]+)\t(.+)$/);
      if (m) out.set(m[2], m[1]);
    }
  }
  return out;
}

// An old map is optional. Many first sweeps ran before the map was committed.
export async function mapAt(app, commit, path) {
  const r = await git(app, ['show', commit + ':' + path], { allowFail: true });
  if (r.code !== 0) return null;
  try {
    const map = JSON.parse(r.stdout.replace(/^\uFEFF/, ''));
    return Array.isArray(map?.areas) ? map : null;
  } catch {
    return null;
  }
}

/** The full id of a commit, or null if `rev` names none. */
export async function resolveCommit(app, rev) {
  const r = await git(app, ['rev-parse', '--verify', '--quiet', '--end-of-options', rev + '^{commit}'], { allowFail: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

// What a diff from "nothing" starts at: the scan of a repository's first commit.
export const ROOT_RANGE = '(start)';

async function diffBase(app, from) {
  if (from !== ROOT_RANGE) return from;
  const r = await run('git', ['-C', app, 'hash-object', '-t', 'tree', '--stdin'], { input: '' });
  if (r.code !== 0) throw new UserError('Cannot resolve the empty tree in ' + app + ': ' + r.stderr.trim());
  return r.stdout.trim();
}

/** The first parent of a commit, or the empty tree for a root commit. */
export async function parentOf(app, sha) {
  const parent = await resolveCommit(app, sha + '^');
  if (parent) return parent;
  const commit = await git(app, ['cat-file', 'commit', sha]);
  const header = commit.stdout.split('\n\n', 1)[0];
  if (/^parent [0-9a-f]+$/m.test(header)) {
    throw new UserError(`The parent of ${sha.slice(0, 8)} is unavailable at a shallow history boundary. Deepen the checkout and retry.`);
  }
  return ROOT_RANGE;
}

/** Is `ancestor` reachable from `sha`? */
export async function isAncestor(app, ancestor, sha) {
  if (ancestor === ROOT_RANGE) return true;
  const r = await git(app, ['merge-base', '--is-ancestor', ancestor, sha], { allowFail: true });
  return r.code === 0;
}

/** Files that differ between `from` and the working tree, uncommitted edits included. */
export async function changedPaths(app, from) {
  const r = await git(app, ['diff', '--name-only', '--no-renames', '-z', await diffBase(app, from)]);
  return r.stdout.split('\0').filter(Boolean);
}

/** "abc12345 subject" for each commit after `from` up to HEAD, newest first. */
export async function subjects(app, from) {
  const range = from === ROOT_RANGE ? ['HEAD'] : [from + '..HEAD'];
  const r = await git(app, ['log', '--format=%h %s', ...range], { allowFail: true });
  return r.stdout.split('\n').map(s => s.trim()).filter(Boolean);
}

export async function dirtyFiles(app) {
  const r = await git(app, ['diff', '--name-only', '--no-renames', '-z', 'HEAD']);
  return r.stdout.split('\0').filter(Boolean);
}

export async function subject(app, sha) {
  const r = await git(app, ['log', '-1', '--format=%s', sha], { allowFail: true });
  return r.stdout.trim();
}

function* chunks(list, size) {
  let chunk = [], chars = 0;
  for (const f of list) {
    if (chunk.length && (chunk.length >= size || chars + f.length > 24000)) {
      yield chunk;
      chunk = [];
      chars = 0;
    }
    chunk.push(f);
    chars += f.length + 3;
  }
  if (chunk.length) yield chunk;
}

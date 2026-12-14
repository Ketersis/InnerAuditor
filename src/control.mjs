// Stopping cleanly, with one writer per runs directory.
//
// - `audit stop` (from any terminal) or Ctrl+C once: finish the current area, save it, then exit.
// - Ctrl+C twice: abort now; the current area is dropped and runs again next time.
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { RUNS, UserError, writeAtomic } from './util.mjs';

export const STOP_FILE = join(RUNS, 'STOP');

const ACTIVE = join(RUNS, 'active.json');

export function requestStop() {
  if (!existsSync(ACTIVE)) return false;
  writeAtomic(STOP_FILE, new Date().toISOString());
  return true;
}

export function createControl({ onFirst, onSecond } = {}) {
  rmSync(STOP_FILE, { force: true }); // a stale request from an earlier run doesn't count
  const abort = new AbortController();
  let graceful = false;
  const onSigint = () => {
    if (!graceful) {
      graceful = true;
      onFirst?.();
    } else {
      onSecond?.();
      abort.abort();
    }
  };
  process.on('SIGINT', onSigint);
  // Notice `audit stop` from another terminal within a couple of seconds, even mid-area.
  const poll = setInterval(() => {
    if (!graceful && existsSync(STOP_FILE)) {
      graceful = true;
      onFirst?.();
    }
  }, 2000);
  poll.unref();
  return {
    signal: abort.signal,
    get stopRequested() {
      if (!graceful && existsSync(STOP_FILE)) onSigint();
      return graceful;
    },
    get aborted() {
      return abort.signal.aborted;
    },
    close() {
      clearInterval(poll);
      process.off('SIGINT', onSigint);
      rmSync(STOP_FILE, { force: true });
    },
  };
}

// The stop flag, quota and log are shared by all apps in RUNS.
export function lock(app) {
  mkdirSync(RUNS, { recursive: true });
  const owner = JSON.stringify({ pid: process.pid, since: new Date().toISOString(), app });
  return claim(ACTIVE, owner);
}

function dead(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); } catch (e) { return e.code === 'ESRCH'; }
  return false;
}

function removeEmpty(path) {
  try { rmdirSync(path); } catch (e) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) throw e;
  }
}

function claim(path, owner) {
  const busy = new UserError('An audit or verification is already running. See ' + path + '.');
  const stage = mkdtempSync(path + '.claim-');
  const name = process.pid + '-' + randomUUID() + '.json';
  const marker = join(stage, name);
  const acquire = () => {
    try {
      renameSync(stage, path);
      return true;
    } catch (e) {
      if (!['EEXIST', 'ENOTEMPTY', 'EISDIR', 'ENOTDIR', 'EPERM', 'EACCES'].includes(e.code)) throw e;
      return false;
    }
  };
  try {
    // Publish the owner and exclusive directory together.
    writeFileSync(marker, owner, { flag: 'wx', flush: true });
    if (!acquire()) {
      reclaim(path, owner, busy);
      if (!acquire()) throw busy;
    }
  } finally {
    rmSync(marker, { force: true });
    removeEmpty(stage);
  }
  return () => {
    rmSync(join(path, name), { force: true });
    removeEmpty(path);
  };
}

function reclaim(path, owner, busy) {
  let names;
  try {
    names = readdirSync(path);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    if (e.code !== 'ENOTDIR') throw e;

    // An older Auditor left an owner file. Its recovery path also excludes older cleaners.
    const unlock = claim(path + '.recover', owner);
    try {
      let prior;
      try { prior = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
        if (error.code === 'ENOENT') return;
        throw busy;
      }
      if (!dead(prior?.pid)) throw busy;
      rmSync(path);
    } finally { unlock(); }
    return;
  }
  if (names.length) {
    const id = names[0].match(/^(\d+)-[a-f0-9-]+\.json$/i);
    if (names.length !== 1 || !dead(Number(id?.[1]))) throw busy;
    // A new owner has a different marker. Removing this one cannot release its claim.
    rmSync(join(path, names[0]), { force: true });
  }
  removeEmpty(path);
}

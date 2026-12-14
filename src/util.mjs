// Small shared helpers: files, processes, terminal output. No dependencies.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const RUNS = resolve(process.env.AUDITOR_RUNS || join(ROOT, 'runs'));

/** Raised for problems the user can fix; printed without a stack trace. */
export class UserError extends Error {}

export function readJson(path) {
  try {
    return parseJson(readFileSync(path, 'utf8'), path);
  } catch (e) {
    if (e.code === 'ENOENT') return undefined;
    if (e instanceof UserError) throw e;
    throw new UserError(`Cannot read ${path}: ${e.message}`);
  }
}

export function parseJson(text, path) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new UserError(`${path} is not valid JSON: ${e.message}`);
  }
}

/** Write through a temp file and rename, so a crash never leaves half a file. */
export function writeAtomic(path, text, beforeRename) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(tmp, text, { flag: 'wx', flush: true });
    beforeRename?.();
    renameSync(tmp, path);
  } catch (e) {
    if (e.code !== 'EEXIST') rmSync(tmp, { force: true });
    throw e;
  }
}

export function writeJson(path, value) {
  writeAtomic(path, JSON.stringify(value, null, 2) + '\n');
}

export function readText(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
}

/**
 * Run a program without a shell. Resolves with { code, stdout, stderr, timedOut }.
 * `onLine` receives stdout line by line as it arrives.
 */
export function run(cmd, args, { cwd, input, timeoutMs = 0, onLine, env, signal, ownGroup = false } = {}) {
  return new Promise((resolve, reject) => {
    // ownGroup: the child doesn't get the terminal's Ctrl+C, so a first Ctrl+C can let it finish.
    const child = spawn(cmd, args, { cwd, env: env ?? process.env, windowsHide: true, detached: ownGroup });
    let stdout = '';
    let stderr = '';
    let pending = '';
    let timedOut = false;
    let stopping = false;
    let finished = false;
    let stopTimer;
    let treeKill;
    const onAbort = () => {
      if (stopping) return;
      stopping = true;
      if (child.pid && process.platform === 'win32' && child.exitCode === null && child.signalCode === null) {
        const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
        treeKill = spawn(taskkill, ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
        treeKill.on('error', () => child.kill());
        treeKill.on('exit', (code) => { if (code !== 0) child.kill(); });
        treeKill.unref();
      } else if (child.pid && ownGroup && process.platform !== 'win32') {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill(); }
      } else {
        child.kill();
      }
      // A process that escaped the tree may still own a pipe. Stop waiting for it.
      stopTimer = setTimeout(() => {
        child.kill();
        treeKill?.kill();
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        child.unref();
        finish(null);
      }, 1000);
    };
    const timer = timeoutMs ? setTimeout(() => {
      if (stopping) return;
      timedOut = true;
      onAbort();
    }, timeoutMs) : null;
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      stdout += d;
      if (!onLine) return;
      pending += d;
      let i;
      while ((i = pending.indexOf('\n')) >= 0) {
        onLine(pending.slice(0, i));
        pending = pending.slice(i + 1);
      }
    });
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new UserError(`Can't find the program "${cmd}".`) : e);
    });
    const finish = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(stopTimer);
      signal?.removeEventListener('abort', onAbort);
      if (onLine && pending) onLine(pending);
      resolve({ code, stdout, stderr, timedOut });
    };
    child.on('close', finish);
    child.stdin.on('error', (e) => {
      if (!['EPIPE', 'ECONNRESET', 'EOF'].includes(e.code)) reject(e);
    });
    if (signal?.aborted) onAbort();
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** Run a command line through the platform shell (for an app's own check commands). */
export function runShell(commandLine, opts) {
  const isWin = process.platform === 'win32';
  return run(isWin ? 'cmd.exe' : 'sh', isWin ? ['/d', '/s', '/c', commandLine] : ['-c', commandLine], { ownGroup: !isWin, ...opts });
}

// ---- terminal output -------------------------------------------------------

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const c = {
  bold: paint(1),
  dim: paint(2),
  red: paint(31),
  green: paint(32),
  yellow: paint(33),
  cyan: paint(36),
};

export const say = (s = '') => process.stdout.write(s + '\n');
export const warn = (s) => process.stdout.write(c.yellow('! ') + s + '\n');

export function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function duration(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

export function tokens(n) {
  if (n == null) return '?';
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
}

export function relTime(epochSec) {
  const mins = Math.round((epochSec * 1000 - Date.now()) / 60000);
  if (mins <= 0) return 'now';
  if (mins < 60) return `in ${mins}m`;
  const h = Math.floor(mins / 60);
  if (h < 48) return `in ${h}h ${String(mins % 60).padStart(2, '0')}m`;
  return `in ${Math.round(h / 24)}d`;
}

export function slug(s) {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Preserve line indices while hiding the contents and delimiters of Markdown code fences. */
export function outsideFences(lines) {
  let fence;
  return lines.map(line => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return '';
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      return '';
    }
    return line;
  });
}

// Codex, headless (`codex exec`), on the user's ChatGPT login.
// Stripped down: our own model instructions file, no user config, no AGENTS.md, extra features
// switched off, read-only sandbox, nothing saved. Quota comes from the app server's rate-limit call.
import { existsSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { RUNS, UserError, run, writeAtomic, writeJson } from '../util.mjs';

// Features that add tools or instructions an audit doesn't need. Only the ones this Codex knows are passed.
const NOT_NEEDED = [
  'apps', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation', 'goals',
  'multi_agent', 'plugins', 'hooks', 'model_catalog_in_context', 'in_app_browser', 'tool_suggest',
  'sleep_tool', 'view_image', 'memories', 'web_search', 'chronicle', 'artifact',
];

let binCache;
let featuresCache;
const isWin = process.platform === 'win32';
function windowsExecutable(candidate, launch) {
  if (!candidate || !isAbsolute(candidate) || !/^([a-z]:[\\/]|\\\\)/i.test(candidate) || !/\.exe$/i.test(candidate)) return null;
  try {
    const path = realpathSync(candidate);
    if (!relative(launch, dirname(path)) || !relative(launch, dirname(candidate))) return null;
    return /\.exe$/i.test(path) && statSync(path).isFile() ? path : null;
  } catch {
    return null;
  }
}

/** Find codex: $AUDITOR_CODEX, then PATH, then the Codex desktop app's bundled CLI. */
export async function bin() {
  if (binCache) return binCache;
  const tries = [];
  if (process.env.AUDITOR_CODEX) tries.push(process.env.AUDITOR_CODEX);
  const cacheFile = join(RUNS, 'codex-path.txt');
  if (existsSync(cacheFile)) tries.push(readFileSync(cacheFile, 'utf8').trim());
  const launch = isWin ? realpathSync(process.cwd()) : null;
  const validate = candidate => isWin ? windowsExecutable(candidate, launch) : candidate && existsSync(candidate) ? candidate : null;
  for (const candidate of tries) {
    const exe = validate(candidate);
    if (exe) return (binCache = exe);
  }

  if (!isWin) {
    const r = await run('which', ['codex'], { timeoutMs: 10000 }).catch(() => null);
    const exe = r?.code === 0 && validate(r.stdout.trim());
    if (exe) return (binCache = exe);
  } else {
    const path = (process.env.PATH ?? '').split(';').map(dir => dir.replace(/^"(.*)"$/, '$1'));
    for (const dir of path.filter(isAbsolute)) {
      const exe = validate(join(dir, 'codex.exe'));
      if (exe) return (binCache = exe);
    }
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const r = await run(powershell, ['-NoProfile', '-Command', '(Get-AppxPackage OpenAI.Codex).InstallLocation'], {
      timeoutMs: 20000,
    }).catch(() => null);
    const dir = r?.code === 0 && r.stdout.trim();
    const exe = dir && validate(join(dir, 'app', 'resources', 'codex.exe'));
    if (exe) {
      writeAtomic(cacheFile, exe);
      return (binCache = exe);
    }
  }
  throw new UserError('Can\'t find Codex. Install the Codex app or CLI, or set AUDITOR_CODEX to the path of codex.exe.');
}

async function knownFeatures() {
  if (featuresCache) return featuresCache;
  const r = await run(await bin(), ['features', 'list'], { timeoutMs: 30000 }).catch(() => null);
  featuresCache = new Set((r?.stdout ?? '').split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean));
  return featuresCache;
}

export async function runTask({ model, effort, system, prompt, cwd, schema, timeoutMs, onActivity, signal, workDir }) {
  const exe = await bin();
  const instructions = join(workDir, 'codex-instructions.md');
  const schemaFile = join(workDir, 'codex-schema.json');
  const lastFile = join(workDir, 'codex-last.json');
  writeAtomic(instructions, system);
  writeJson(schemaFile, schema);
  rmSync(lastFile, { force: true });

  const features = await knownFeatures();
  const disable = NOT_NEEDED.filter((f) => features.has(f)).flatMap((f) => ['--disable', f]);
  const toml = (s) => JSON.stringify(s.replace(/\\/g, '/')); // a TOML string
  const args = [
    'exec',
    '-m', model,
    '-s', 'read-only',
    '-C', cwd,
    '--ephemeral',
    '--json',
    '--ignore-user-config',
    '-c', `approval_policy="never"`,
    '-c', `model_instructions_file=${toml(instructions)}`,
    '-c', 'project_doc_max_bytes=0',
    '--output-schema', schemaFile,
    '-o', lastFile,
    ...disable,
  ];
  // --ignore-user-config also drops the Windows sandbox mode; without it every read is refused.
  if (process.platform === 'win32') args.push('-c', `windows.sandbox="${process.env.AUDITOR_CODEX_WINDOWS_SANDBOX || 'elevated'}"`);
  if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
  args.push('-'); // the prompt comes on stdin

  const r = await run(exe, args, {
    cwd,
    input: prompt,
    timeoutMs,
    signal,
    ownGroup: true,
    onLine: (line) => {
      const ev = parseEvent(line);
      if (ev?.type === 'item.started' && ev.item?.type === 'command_execution') {
        onActivity?.(shortCommand(ev.item.command));
      }
    },
  });
  return taskResult(r, lastFile, signal);
}

function parseEvent(line) {
  try { return JSON.parse(line); } catch { return null; }
}

export function taskResult(r, lastFile, signal) {
  let usage = null;
  let error = null;
  let completed = false;
  for (const line of r.stdout.split('\n')) {
    const ev = parseEvent(line);
    if (!ev) continue;
    if (ev.type === 'turn.completed') {
      completed = true;
      if (ev.usage) usage = {
        input: ev.usage.input_tokens ?? 0,
        cached: ev.usage.cached_input_tokens ?? 0,
        output: (ev.usage.output_tokens ?? 0) + (ev.usage.reasoning_output_tokens ?? 0),
      };
    } else if (ev.type === 'error' || ev.type === 'turn.failed') {
      if (ev.type === 'turn.failed') completed = false;
      error = ev.message ?? ev.error?.message ?? JSON.stringify(ev);
    }
  }
  const fail = (msg) => ({ ok: false, error: msg, usage, limitHit: isLimit(msg) });
  if (r.timedOut) return fail('timed out');
  if (signal?.aborted) return fail('stopped');
  if (r.code !== 0 || !completed || !existsSync(lastFile)) {
    if (error) return fail(error);
    const msg = (r.stderr || '').trim().split('\n').filter((l) => !/WARN|warning:/i.test(l)).slice(-4).join('\n');
    return fail(msg || `codex exited with code ${r.code} and no answer`);
  }
  try {
    return { ok: true, output: JSON.parse(readFileSync(lastFile, 'utf8')), usage };
  } catch {
    return fail('the answer was not in the expected JSON shape');
  }
}

/** Quota from `codex app-server`: account/rateLimits/read. Costs nothing. */
export async function readQuota() {
  const exe = await bin();
  const { spawn } = await import('node:child_process');
  return new Promise((resolve) => {
    const p = spawn(exe, ['app-server'], { windowsHide: true });
    let buf = '';
    const done = (v) => {
      clearTimeout(timer);
      p.kill();
      resolve(v);
    };
    const timer = setTimeout(() => done(null), 20000);
    const send = (o) => p.stdin.write(JSON.stringify(o) + '\n');
    p.on('error', () => done(null));
    p.stdin.on('error', () => done(null));
    p.stderr.resume();
    p.once('close', () => done(null));
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (m.id === 2) {
          done(quotaFromResponse(m.result));
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'inner-auditor', version: '0.1.0' } } });
  });
}

export function quotaFromResponse(result) {
  const rl = result?.rateLimits;
  if (!rl) return null;
  const w = x => x ? { usedPct: x.usedPercent, resetsAt: x.resetsAt } : null;
  const windows = [rl.primary, rl.secondary];
  return {
    fiveHour: w(windows.find(x => x?.windowDurationMins === 300)),
    week: w(windows.find(x => x?.windowDurationMins === 10080)),
    blocked: Boolean(rl.rateLimitReachedType) || result.ordinaryUsageAllowed === false,
    plan: rl.planType,
    at: Date.now(),
  };
}

function shortCommand(cmd) {
  const s = Array.isArray(cmd) ? cmd.join(' ') : String(cmd ?? '');
  return s.replace(/^.*?-(?:Command|c)\s+/i, '').replace(/\s+/g, ' ').slice(0, 90);
}

function isLimit(msg = '') {
  return /usage limit|rate limit|limit reached|hit your usage|try again at/i.test(msg);
}

export async function check() {
  try {
    const r = await run(await bin(), ['--version'], { timeoutMs: 20000 });
    return r.code === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

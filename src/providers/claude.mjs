// Claude Code, headless (`claude -p`), on the user's own login.
// Stripped down: --safe-mode (no CLAUDE.md, skills, plugins, hooks, MCP), our own system prompt,
// and only the read tools. Quota comes from the rate_limit_event Claude sends with each response.
import { join } from 'node:path';
import { RUNS, UserError, readJson, run, writeJson } from '../util.mjs';

const BIN = process.env.AUDITOR_CLAUDE || 'claude';
const QUOTA_CACHE = join(RUNS, 'quota-claude.json');

const LOGIN_ENV = new Set([
  'PATH', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'CLAUDE_CONFIG_DIR',
]);
const PLANS = new Set(['pro', 'max', 'ultra', 'team', 'enterprise']);

export async function subscriptionEnv({ cwd, signal }, runCli = run, inherited = process.env) {
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => LOGIN_ENV.has(name.toUpperCase())));
  const status = await runCli(BIN, ['auth', 'status', '--json'], { cwd, env, signal, timeoutMs: 20000 });
  let account;
  try { account = JSON.parse(status.stdout); } catch { /* treat unknown output as unverified */ }
  if (status.code !== 0 || account?.loggedIn !== true || account.authMethod !== 'claude.ai' ||
      account.apiProvider !== 'firstParty' || account.apiKeySource ||
      !PLANS.has(account.subscriptionType ?? account.planTier)) {
    throw new UserError('Claude subscription login could not be verified. Run "claude auth login" with your Claude subscription.');
  }
  return env;
}

function baseArgs({ model, effort, system }) {
  const a = [
    '-p',
    '--model', model,
    '--output-format', 'stream-json',
    '--verbose',
    '--safe-mode',
    '--restricted',
    '--disallowedTools', 'mcp__*',
    '--setting-sources', '',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--system-prompt', system,
  ];
  if (effort) a.push('--effort', effort);
  return a;
}

/** Claude reports utilization as a fraction (0.25 = 25 %). */
function readRateEvent(ev) {
  const w = ev?.rate_limit_info?.unifiedWindows;
  if (!w) return null;
  const pct = (x) => (x == null ? null : Math.round((x <= 1 ? x * 100 : x) * 10) / 10);
  return {
    fiveHour: w.five_hour ? { usedPct: pct(w.five_hour.utilization), resetsAt: w.five_hour.resetsAt } : null,
    week: w.seven_day ? { usedPct: pct(w.seven_day.utilization), resetsAt: w.seven_day.resetsAt } : null,
    blocked: ev.rate_limit_info.status === 'rejected',
    at: Date.now(),
  };
}

export async function runTask({ model, effort, system, prompt, cwd, schema, timeoutMs, onActivity, signal }) {
  const args = [
    ...baseArgs({ model, effort, system }),
    '--tools', 'Read,Grep,Glob',
    '--allowedTools', 'Read,Grep,Glob',
    '--permission-mode', 'dontAsk',
    '--json-schema', JSON.stringify(schema),
  ];
  let result = null;
  let quota = null;
  const env = await subscriptionEnv({ cwd, signal });
  const r = await run(BIN, args, {
    cwd,
    env,
    input: prompt,
    timeoutMs,
    signal,
    ownGroup: true,
    onLine: (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ev.type === 'assistant') {
        for (const part of ev.message?.content ?? []) {
          if (part.type === 'tool_use') onActivity?.(describeTool(part.name, part.input));
        }
      } else if (ev.type === 'rate_limit_event') {
        quota = readRateEvent(ev) ?? quota;
      } else if (ev.type === 'result') {
        result = ev;
      }
    },
  });
  if (quota) writeJson(QUOTA_CACHE, quota);

  const usage = result?.usage
    ? {
        input: (result.usage.input_tokens ?? 0) + (result.usage.cache_creation_input_tokens ?? 0) + (result.usage.cache_read_input_tokens ?? 0),
        cached: result.usage.cache_read_input_tokens ?? 0,
        output: result.usage.output_tokens ?? 0,
      }
    : null;
  const fail = (error, extra = {}) => ({ ok: false, error, usage, quota, ...extra });

  if (r.timedOut) return fail('timed out');
  if (signal?.aborted) return fail('stopped');
  if (!result || r.code !== 0) {
    const msg = (r.stderr || r.stdout).trim().split('\n').slice(-5).join('\n');
    return fail(msg || `claude exited with code ${r.code}`, { limitHit: isLimit(msg) });
  }
  if (result.is_error || result.subtype !== 'success') {
    const msg = String(result.result ?? result.subtype ?? 'error');
    return fail(msg, { limitHit: isLimit(msg) || quota?.blocked });
  }
  let output = result.structured_output;
  if (output == null) {
    try {
      output = JSON.parse(stripFence(result.result));
    } catch {
      return fail('the answer was not in the expected JSON shape');
    }
  }
  return { ok: true, output, usage, quota };
}

/** Current quota: from the last response if it's fresh, else a tiny Haiku call (about 1k tokens). */
export async function readQuota({ maxAgeMs = 120000, cacheOnly = false } = {}) {
  const cached = readJson(QUOTA_CACHE);
  if (cached && Date.now() - cached.at < maxAgeMs) return cached;
  if (cacheOnly) return null;
  const r = await run(BIN, [...baseArgs({ model: 'haiku', system: 'Reply with OK.' }), '--tools', ''], {
    input: 'OK',
    timeoutMs: 60000,
    cwd: RUNS,
    env: await subscriptionEnv({ cwd: RUNS }),
  });
  let quota = null;
  for (const line of r.stdout.split('\n')) {
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'rate_limit_event') quota = readRateEvent(ev) ?? quota;
    } catch {
      /* not JSON */
    }
  }
  if (!quota && r.code !== 0) {
    const msg = (r.stderr || r.stdout).trim().split('\n').pop();
    if (/login|auth/i.test(msg)) throw new UserError(`Claude isn't signed in: ${msg}\n  Run "claude" once and sign in.`);
  }
  if (quota) writeJson(QUOTA_CACHE, quota);
  return quota;
}

function describeTool(name, input = {}) {
  const p = input.file_path || input.path || input.pattern || '';
  return `${name} ${String(p).replace(/\\/g, '/').split('/').slice(-3).join('/')}`.trim();
}

function isLimit(msg = '') {
  return /usage limit|rate limit|limit reached|hit your limit|out of extra usage|5-hour limit|weekly limit/i.test(msg);
}

function stripFence(s = '') {
  const m = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  return (m ? m[1] : s).trim();
}

export function check() {
  return run(BIN, ['--version'], { timeoutMs: 20000 }).then(
    (r) => (r.code === 0 ? r.stdout.trim() : null),
    () => null,
  );
}

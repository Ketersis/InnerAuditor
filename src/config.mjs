// Loads an app's auditor.json and the model table, and checks them.
import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ROOT, UserError, parseJson, readJson, readText } from './util.mjs';

export const CONFIG_PLACES = ['auditor.json', 'docs/audits/auditor.json', '.auditor/auditor.json'];
export const RISKS = ['high', 'medium', 'low'];
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const DEFAULTS = {
  auditsDir: 'docs/audits',
  register: {
    path: 'docs/audits/issues.md', // the index, generated
    // dir: the folder of issue files; default: path without .md (docs/audits/issues)
    idPrefix: 'A-',
    idDigits: 3,
    openHeading: '## Open',
    acceptedHeading: '## Accepted',
    rejectedHeading: '## Rejected',
    solvedHeading: '## Solved',
    severities: ['critical', 'high', 'medium', 'low'],
  },
  rules: [],
  checks: [],
  exclude: [],
  history: [],
  context: { maxInlineChars: 120000, maxFileChars: 40000 },
  timeoutMin: 40,
};

/** Find and load the app's config. Returns { app, configPath, ...config }. */
export function loadApp(appArg) {
  const app = resolve(appArg ?? '.');
  if (!existsSync(app)) throw new UserError(`No folder at ${app}.`);
  const place = CONFIG_PLACES.find((p) => existsSync(join(app, p)));
  if (!place) {
    throw new UserError(
      `No auditor.json in ${app}.\n  Create one with:  audit init ${appArg ?? '.'}`,
    );
  }
  const configPath = join(app, place);
  const configText = readText(appPath({ app }, place));
  const raw = configText === undefined ? undefined : parseJson(configText, configPath);
  if (!raw || typeof raw !== 'object') throw new UserError(configPath + ' must contain an object.');
  const cfg = {
    ...DEFAULTS,
    ...raw,
    register: { ...DEFAULTS.register, ...raw.register },
    context: { ...DEFAULTS.context, ...raw.context },
  };
  validate(cfg, configPath);
  const result = { ...cfg, app, configPath, configText, repository: realpathSync(app) };
  appPath(result, cfg.auditsDir);
  appPath(result, cfg.register.path);
  appPath(result, cfg.register.dir ?? cfg.register.path.replace(/\.md$/i, ''));
  return result;
}

function validate(cfg, where) {
  const problems = [];
  const strings = a => Array.isArray(a) && a.every(s => typeof s === 'string' && s.trim());
  for (const key of ['rules', 'exclude', 'history']) {
    if (!strings(cfg[key])) problems.push(key + ' must be a list of strings');
  }
  if (![cfg.register.path, cfg.auditsDir].every(p => typeof p === 'string' && p.trim())) problems.push('Missing register path or auditsDir');
  if (cfg.register.dir !== undefined && (typeof cfg.register.dir !== 'string' || !cfg.register.dir.trim())) problems.push('register.dir must be a folder path');
  if (typeof cfg.name !== 'string' || !cfg.name.trim()) problems.push('"name" is missing');
  if (!Array.isArray(cfg.areas) || cfg.areas.length === 0) problems.push('"areas" needs at least one area');
  for (const k of ['maxInlineChars', 'maxFileChars']) {
    if (!Number.isSafeInteger(cfg.context[k]) || cfg.context[k] < 1) problems.push('context.' + k + ' must be a positive integer');
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(cfg.register.idPrefix)) problems.push('Invalid register.idPrefix');
  if (!Number.isInteger(cfg.register.idDigits) || cfg.register.idDigits < 1 || cfg.register.idDigits > 15) problems.push('Invalid register.idDigits');
  const ids = new Set();
  for (const [i, a] of (Array.isArray(cfg.areas) ? cfg.areas : []).entries()) {
    const at = `areas[${i}]${a?.id ? ` (${a.id})` : ''}`;
    if (!a) { problems.push(at + ' is empty'); continue; }
    if (typeof a.id !== 'string' || !a.id || !/^[a-z0-9-]+$/.test(a.id)) problems.push(`${at}: "id" must be lowercase letters, digits or dashes`);
    if (ids.has(a.id)) problems.push(`${at}: id "${a.id}" is used twice`);
    ids.add(a.id);
    if (!a.name) problems.push(`${at}: "name" is missing`);
    if (!RISKS.includes(a.risk)) problems.push(`${at}: "risk" must be one of ${RISKS.join(', ')}`);
    if (!strings(a.exclude ?? []) || !strings(a.focus ?? [])) problems.push(at + ': invalid exclude or focus');
    if (!strings(a.paths) || a.paths.length === 0) problems.push(`${at}: "paths" needs at least one glob`);
  }
  if (!Array.isArray(cfg.checks)) problems.push('checks must be a list');
  else for (const [i, ch] of cfg.checks.entries()) {
    if (!strings([ch?.name, ch?.run])) problems.push(`checks[${i}]: needs "name" and "run"`);
  }
  const sev = cfg.register.severities;
  if (!strings(sev) || !sev.length || sev.some(s => !/^[a-z][a-z-]*$/.test(s)) || new Set(sev).size !== sev.length) problems.push('register.severities must list severities, worst first');
  if (problems.length) throw new UserError(`${where} has problems:\n  - ${problems.join('\n  - ')}`);
}

export function appPath(cfg, p) {
  const path = resolve(cfg.app, p);
  const outside = (rel) => rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel);
  if (outside(relative(cfg.app, path))) throw new UserError('Path outside app: ' + p);
  let parent = path;
  while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
  if (outside(relative(realpathSync(cfg.app), realpathSync(parent)))) throw new UserError('Link outside app: ' + p);
  return path;
}

/** Resolve --model to { name, provider, id, tier }. */
export function resolveModel(name) {
  if (!name) {
    throw new UserError(
      `Choose a model with --model, e.g. --model sol or --model sonnet.\n  Short names: ${Object.keys(modelTable()).join(', ')}`,
    );
  }
  const table = modelTable();
  const hit = table[name.toLowerCase()];
  if (Object.hasOwn(table, name.toLowerCase())) return { name: name.toLowerCase(), ...hit };
  if (/^(gpt-|o\d|codex-)/i.test(name)) return { name, provider: 'codex', id: name, tier: 'standard' };
  if (/^claude-/i.test(name)) return { name, provider: 'claude', id: name, tier: 'standard' };
  if (name === 'fake') return { name, provider: 'fake', id: 'fake', tier: 'strong' };
  throw new UserError(
    `Don't know the model "${name}". Use a short name (${Object.keys(table).join(', ')}) or a full id starting with gpt- or claude-.`,
  );
}

function modelTable() {
  const t = readJson(join(ROOT, 'models.json')) ?? {};
  delete t._comment;
  return t;
}

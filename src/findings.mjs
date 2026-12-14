// The answer shape every model must give, and the check that its evidence is real.
import { lstatSync, readFileSync } from 'node:fs';
import { appPath } from './config.mjs';
import { isAbsolute, normalize, relative } from 'node:path';

const str = (description) => ({ type: 'string', description });

export function auditSchema(severities) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['summary', 'checked', 'notCovered', 'findings'],
    properties: {
      summary: str('Two to four sentences: what you audited in this area and how.'),
      checked: { type: 'array', items: str('One thing you checked that holds up.') },
      notCovered: { type: 'array', items: str('One thing you could not check, and why.') },
      findings: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'severity', 'file', 'line', 'quote', 'trace', 'impact', 'fix', 'confidence', 'known'],
          properties: {
            title: str('Short, plain statement of the defect: what goes wrong, for whom.'),
            severity: { type: 'string', enum: severities },
            file: str('Repo-relative path of the file where the defect is.'),
            line: { type: 'integer', description: 'Line number of the quote in that file.' },
            quote: str('One to three lines copied exactly from the file at that line. The script checks it.'),
            trace: str('Concrete path to the failure: the input or state, the steps, the wrong result.'),
            impact: str('Who is hurt and how, in one sentence.'),
            fix: str('The fix, in one or two sentences.'),
            confidence: { type: 'string', enum: ['confirmed', 'likely'] },
            known: { type: ['string', 'null'], description: 'Id of the known open issue this adds to, or null.' },
          },
        },
      },
    },
  };
}

export function verifySchema(severities) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['verdict', 'reason', 'severity', 'file', 'line', 'quote'],
    properties: {
      verdict: { type: 'string', enum: ['confirmed', 'rejected', 'unclear'] },
      reason: str('Why, in two to four sentences, citing the code.'),
      severity: { type: ['string', 'null'], enum: [...severities, null], description: 'The severity you would give it, or null if rejected.' },
      file: { type: ['string', 'null'], description: 'File holding the decisive code, or null.' },
      line: { type: ['integer', 'null'] },
      quote: { type: ['string', 'null'], description: 'The decisive line(s), copied exactly, or null.' },
    },
  };
}

// Both providers may fall back to ordinary JSON. Never interpret a malformed answer as clean.
export function validAnswer(value, schema) {
  if (schema.enum) return schema.enum.includes(value);
  if (value === null) return Array.isArray(schema.type) && schema.type.includes('null');
  switch (Array.isArray(schema.type) ? schema.type[0] : schema.type) {
    case 'integer': return Number.isSafeInteger(value);
    case 'string': return typeof value === 'string';
    case 'array': return Array.isArray(value) && value.every(x => validAnswer(x, schema.items));
    case 'object': return typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).every(k => Object.hasOwn(schema.properties, k)) &&
      schema.required.every(k => Object.hasOwn(value, k) && validAnswer(value[k], schema.properties[k]));
    default: return false;
  }
}

export function checkQuote(app, file, line, quote, tracked) {
  if (!file || !quote?.trim() || /[\0\r\n]/.test(file)) return { ok: false, note: 'invalid file or empty quote' };
  const rel = (isAbsolute(file) ? relative(app, file) : normalize(file)).replace(/\\/g, '/');
  if (tracked && !tracked.has(rel)) return { ok: false, note: 'file is not tracked in this app' };
  let lines;
  try {
    const path = appPath({ app }, rel);
    if (!lstatSync(path).isFile()) throw new Error();
    lines = readFileSync(path, 'utf8').split(/\r?\n/);
  } catch {
    return { ok: false, note: 'missing or unsafe file' };
  }
  const literal = quote.trim().split(/\r?\n/).map(l => l.trim());
  const meaningful = wanted => /[\p{L}\d_]/u.test(wanted.join(''));
  const unnumbered = literal.map(l => l.replace(/^\d+\|\s?/, '').trim());
  if (literal.length > 3 || !meaningful(literal)) return { ok: false, note: 'need one to three meaningful source lines' };
  const find = wanted => {
    const hits = [];
    for (let i = 0; i < lines.length; i++) {
      if (wanted.every((w, k) => lines[i + k]?.trim() === w)) hits.push(i + 1);
    }
    return hits;
  };
  let hits = find(literal);
  if (!hits.length && literal.some((l, i) => l !== unnumbered[i]) && meaningful(unnumbered)) hits = find(unnumbered);
  if (!hits.length) return { ok: false, note: 'no matching complete lines' };
  if (hits.length > 1 && !hits.includes(line)) return { ok: false, note: 'ambiguous quote and wrong line' };
  const best = hits.includes(line) ? line : hits[0];
  return { ok: true, file: rel, line: best, note: best === line ? null : `line corrected from ${line} to ${best}` };
}

const key = s => s.trim().replace(/\s+/g, ' ').toLowerCase();

// Validate before comparing locations. Nearby failures may be independent.
export function reviewFindings(cfg, findings, tracked, known, closed) {
  const fresh = [], addsToKnown = [], dropped = [];
  const seen = new Set();
  for (const raw of findings) {
    const reject = dropNote => dropped.push({ ...raw, dropNote });
    const q = checkQuote(cfg.app, raw.file, raw.line, raw.quote, tracked);
    if (!q.ok) { reject(q.note); continue; }
    if (![raw.title, raw.trace, raw.impact, raw.fix].every(s => s.trim())) {
      reject('incomplete finding');
      continue;
    }
    const f = { ...raw, file: q.file, line: q.line };
    for (const k of ['title', 'trace', 'impact', 'fix']) f[k] = f[k].trim().replace(/[\r\n]+/g, ' ');
    const identity = JSON.stringify([f.file, f.line, key(f.title), key(f.trace)]);
    const same = known.find(e => key(e.title) === key(f.title) && e.body.includes('`' + f.file + ':' + f.line + '`'));
    const target = known.find(e => f.known && key(e.id) === key(f.known));
    const prior = closed.find(e => key(e.id) === key(f.known ?? '') ||
      key(e.title ?? '') === key(f.title.replace(/\.$/, '')));
    if (prior) reject('matches closed issue ' + prior.id + ', review for a distinct failure');
    else if (f.known && !target) reject('unknown open id ' + f.known);
    else if (seen.has(identity)) reject('duplicate in this answer');
    else if (target && (target.body.includes(f.trace) || (same && target.id !== same.id))) reject('repeated or conflicting evidence for ' + target.id);
    else if (same && !target) reject('already open as ' + same.id);
    else {
      seen.add(identity);
      if (target) addsToKnown.push({ ...f, known: target.id });
      else fresh.push(f);
    }
  }
  return { fresh, addsToKnown, dropped };
}

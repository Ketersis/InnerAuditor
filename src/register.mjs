// The app's issue register (a markdown file): read open entries, add new ones with fresh ids.
//
// An entry is a heading line followed by its body:
//   ### A-147 · A visit can seal against a changed áncora · medium
// New entries go in the "Open" section, after the last entry of the same or worse severity.
// Older ids with another prefix (B1, K-sync5) are read as entries too; new ids always use idPrefix.
// The "Accepted" section (bullets or headings) is read so the model doesn't report those again.
// A summary line "Open: N (…). Next id: **X**." near the top is kept up to date.
import { appPath } from './config.mjs';
import { UserError, outsideFences, readText, writeAtomic } from './util.mjs';

function issueIdPattern(prefix) {
  const p = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `(?:${p}\\d+|[A-Za-z][A-Za-z0-9_-]*?\\d+)`;
}

function headingRe(prefix) {
  return new RegExp(`^(#{2,4})\\s+(${issueIdPattern(prefix)})\\s+·\\s+(.+?)\\s+·\\s+([\\w-]+)\\s*$`);
}

/** Parse the register into lines + entries. Missing register → empty. */
export function readRegister(cfg) {
  const path = appPath(cfg, cfg.register.path);
  const text = readText(path);
  const eol = text?.includes('\r\n') ? '\r\n' : '\n'; // keep the file's own line endings
  return { path, eol, ...parseRegister(text ?? '', cfg.register), exists: text !== undefined };
}

export function parseRegister(text, reg) {
  const lines = text.split(/\r?\n/);
  const re = headingRe(reg.idPrefix);
  const entries = [];
  let section = null;
  let cur = null;
  const close = (end) => {
    if (cur) {
      cur.end = end;
      cur.body = lines.slice(cur.start + 1, end).join('\n').trim();
      entries.push(cur);
      cur = null;
    }
  };
  const visible = outsideFences(lines);
  visible.forEach((line, i) => {
    const m = line.match(re);
    if (m) {
      close(i);
      cur = { start: i, level: m[1], id: m[2], title: m[3], severity: m[4].toLowerCase(), section };
      return;
    }
    if (/^#{1,2}\s/.test(line)) {
      close(i);
      section = line.trim();
    }
  });
  close(lines.length);
  const prose = visible.join('\n');
  const advertised = prose.match(/Next id: \*\*([^*]+)\*\*/)?.[1];
  let maxId = advertised?.startsWith(reg.idPrefix) && /^\d+$/.test(advertised.slice(reg.idPrefix.length))
    ? Math.max(0, Number(advertised.slice(reg.idPrefix.length)) - 1) : 0;
  const scan = prose.replace(NEXT_ID_RE, ''); // "Next id: **A-148**" names an id not yet used
  for (const m of scan.matchAll(new RegExp(`${reg.idPrefix.replace(/[-]/g, '\\-')}(\\d+)`, 'g'))) {
    maxId = Math.max(maxId, +m[1]);
  }
  return { lines, visible, entries, maxId };
}

const NEXT_ID_RE = /Next id: \*\*[^*]*\*\*/g;
const idToken = prefix => new RegExp(`^(${issueIdPattern(prefix)})(?![A-Za-z0-9_-])`);

/**
 * Entries of a closed section (Accepted, Rejected): the lines that start an entry, as { id, title, text }.
 * Bullets like "- **K-sync1 · Title · accepted 2026-12-09.** Why." and entry headings both work.
 * Returns [] when the section is missing.
 */
export function sectionEntries(cfg, heading) {
  if (!heading) return [];
  const { visible } = readRegister(cfg);
  const start = visible.findIndex((l) => l.trim() === heading);
  if (start < 0) return [];
  const out = [];
  const token = idToken(cfg.register.idPrefix);
  for (let i = start + 1; i < visible.length && !/^#{1,2}\s/.test(visible[i]); i++) {
    const m = visible[i].trimStart().match(/^(?:[-*]\s+|#{3,4}\s+)(.*)$/);
    if (!m) continue;
    const text = m[1].replace(/\*\*/g, '').trim();
    const id = text.match(token)?.[1];
    if (!id) continue;
    const header = m[1].match(/^\*\*(.*?)\*\*/)?.[1] ?? m[1];
    const title = header.split(/\s+·\s+/)[1]?.trim().replace(/\.$/, '') ?? '';
    out.push({ id, title, text });
  }
  return out;
}

export const acceptedEntries = (cfg) => sectionEntries(cfg, cfg.register.acceptedHeading);
export const rejectedEntries = (cfg) => sectionEntries(cfg, cfg.register.rejectedHeading);

/** Which section each id sits in now (open, accepted, rejected, solved, or another heading). */
export function idSections(cfg) {
  const { visible } = readRegister(cfg);
  const out = new Map();
  const token = idToken(cfg.register.idPrefix);
  let section = null;
  const headings = new Map(['open', 'accepted', 'rejected', 'solved'].map(k => [cfg.register[k + 'Heading'], k]));
  for (const l of visible) {
    if (/^#{1,2}\s/.test(l)) {
      section = headings.get(l.trim()) ?? l.replace(/^#+\s*/, '').trim().toLowerCase();
      continue;
    }
    const head = l.trimStart().match(/^(?:#{3,4}\s+|[-*]\s+(?:\*\*)?)(.*)$/);
    if (!head || !section) continue;
    const first = head[1].match(token);
    if (first && !out.has(first[1])) out.set(first[1], section);
  }
  return out;
}

export function openEntries(cfg) {
  const r = readRegister(cfg);
  return r.entries.filter((e) => e.section === cfg.register.openHeading);
}

export function formatId(cfg, n) {
  return cfg.register.idPrefix + String(n).padStart(cfg.register.idDigits, '0');
}

/**
 * Add findings to the register. Each finding: { title, severity, body }.
 * Returns the ids given, in the same order. Writes the file once.
 */
export function addEntries(cfg, findings) {
  if (!findings.length) return [];
  const { ids, path, text } = prepareRegister(cfg, findings);
  writeAtomic(path, text);
  return ids;
}

export function prepareRegister(cfg, findings, notes = []) {
  const reg = readRegister(cfg);
  const { lines } = reg;
  if (!Number.isSafeInteger(reg.maxId + findings.length + 1)) throw new UserError('Invalid next id in ' + reg.path);
  if (new Set(reg.entries.map(e => e.id)).size !== reg.entries.length) throw new UserError('Duplicate issue id in ' + reg.path);
  const order = cfg.register.severities;
  const rank = (s) => {
    const i = order.indexOf(s);
    return i < 0 ? order.length : i;
  };
  if (!outsideFences(lines).some((l) => l.trim() === cfg.register.openHeading)) {
    if (reg.exists && lines.some((l) => l.trim())) {
      throw new UserError(
        `${reg.path} has no "${cfg.register.openHeading}" heading. Add it, or set register.openHeading in auditor.json.`,
      );
    }
    lines.length = 0;
    lines.push(`# ${cfg.name} · audit issues`, '', cfg.register.openHeading, '');
  }
  for (const { id, note } of notes) {
    const e = parseRegister(lines.join('\n'), cfg.register).entries.find(x => x.id === id && x.section === cfg.register.openHeading);
    if (!e) throw new UserError(id + ' is no longer open.');
    let at = e.end;
    while (at > e.start + 1 && !lines[at - 1].trim()) at--;
    lines.splice(at, 0, '', note.replace(/[\r\n]+/g, ' '));
  }
  const level = reg.entries.find((e) => e.section === cfg.register.openHeading)?.level ?? '###';
  let next = reg.maxId;

  // Insert worst first so each lands after its peers.
  const sorted = findings.map((f, i) => ({ f, i })).sort((a, b) => rank(a.f.severity) - rank(b.f.severity));
  const given = new Array(findings.length);
  for (const { f, i } of sorted) {
    const id = formatId(cfg, ++next);
    given[i] = id;
    const block = [`${level} ${id} · ${f.title.replace(/[\r\n]+/g, ' ')} · ${f.severity}`, '', ...f.body.trim().split(/\r?\n/), ''];
    const at = insertionPoint(lines, cfg, rank(f.severity), rank);
    lines.splice(at, 0, ...block);
  }

  updateSummary(lines, cfg, next);
  return { ids: given, path: reg.path, text: lines.join(reg.eol) };
}

/** Rewrite "Open: N (…)" and "Next id: **X**" above the open section, where the register has them. */
export function updateSummary(lines, cfg, maxId) {
  const { entries, visible } = parseRegister(lines.join('\n'), cfg.register);
  const openAt = visible.findIndex((l) => l.trim() === cfg.register.openHeading);
  const end = openAt < 0 ? Math.min(lines.length, 15) : openAt;
  const open = entries.filter((e) => e.section === cfg.register.openHeading);
  const counts = cfg.register.severities.map((s) => `${open.filter((e) => e.severity === s).length} ${s}`).join(', ');
  for (let i = 0; i < end; i++) {
    if (visible[i] !== lines[i]) continue;
    lines[i] = lines[i]
      .replace(/Open: \d+ \([^)]*\)/, `Open: ${open.length} (${counts})`)
      .replace(/Next id: \*\*[^*]*\*\*/, `Next id: **${formatId(cfg, maxId + 1)}**`);
  }
}

/** Line index after the last open entry whose severity is the same or worse. */
function insertionPoint(lines, cfg, sevRank, rank) {
  const { entries, visible } = parseRegister(lines.join('\n'), cfg.register);
  const open = entries.filter((e) => e.section === cfg.register.openHeading);
  if (!open.length) {
    // Empty section: right under its heading and the blank line after it.
    const openAt = visible.findIndex((l) => l.trim() === cfg.register.openHeading);
    if (lines[openAt + 1]?.trim() !== '') lines.splice(openAt + 1, 0, '');
    return openAt + 2;
  }
  let after = null;
  for (const e of open) if (rank(e.severity) <= sevRank) after = e;
  return after ? after.end : open[0].start;
}

/**
 * Close an open entry: take it out of Open and put one line at the top of Solved, Accepted or
 * Rejected, then recount the summary. Solved: "- ID · line". Accepted/Rejected: "- **ID · title.** line".
 * The entry's body goes; the line must say what holds now (fix sessions: what changed, how it was checked).
 */
export function moveEntry(cfg, id, to, line) {
  const heading = { solved: cfg.register.solvedHeading ?? '## Solved', accepted: cfg.register.acceptedHeading, rejected: cfg.register.rejectedHeading }[to];
  if (!heading) throw new UserError(`Can't move to "${to}": use solve, accept or reject.`);
  const text = line.replace(/[\r\n]+/g, ' ').trim();
  if (!text) throw new UserError('Give the line to record, e.g. what changed and how it was checked.');
  const reg = readRegister(cfg);
  const e = reg.entries.find((x) => x.id === id);
  if (!e) {
    const where = idSections(cfg).get(id);
    throw new UserError(where ? `${id} is under ${where}, not open.` : `${id} isn't an entry in ${reg.path}.`);
  }
  if (e.section !== cfg.register.openHeading) throw new UserError(`${id} is under ${e.section}, not ${cfg.register.openHeading}.`);
  const lines = reg.lines.slice();
  lines.splice(e.start, e.end - e.start);
  let h = outsideFences(lines).findIndex((l) => l.trim() === heading);
  if (h < 0) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    lines.push('', heading);
    h = lines.length - 1;
  }
  const entry = to === 'solved' ? `- ${id} · ${text}` : `- **${id} · ${e.title.replace(/\.$/, '')}.** ${text}`;
  if (lines[h + 1]?.trim() !== '') lines.splice(h + 1, 0, '');
  const at = h + 2;
  lines.splice(at, 0, entry);
  if (lines[at + 1]?.trim()) lines.splice(at + 1, 0, '');
  if (reg.lines.at(-1) === '' && lines.at(-1) !== '') lines.push('');
  updateSummary(lines, cfg, reg.maxId);
  writeAtomic(reg.path, lines.join(reg.eol));
  return lines.find((l) => /Open: \d+ \(/.test(l))?.match(/Open: \d+ \([^)]*\)/)?.[0] ?? '';
}

/** Append a dated note to an entry's body (used by verify). */
export function appendNote(cfg, id, note) {
  const reg = readRegister(cfg);
  const e = reg.entries.find((x) => x.id === id);
  if (!e) throw new UserError(`${id} isn't in ${reg.path}.`);
  let at = e.end;
  while (at > e.start + 1 && reg.lines[at - 1].trim() === '') at--;
  reg.lines.splice(at, 0, '', note.replace(/[\r\n]+/g, ' '));
  writeAtomic(reg.path, reg.lines.join(reg.eol));
}

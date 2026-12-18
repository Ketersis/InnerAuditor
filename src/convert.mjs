// `audit convert`: split the old single-file register (issues.md with Open / Accepted / Rejected / Solved
// sections) into one file per issue, and write the index in its place. Git keeps the old file.
//
// A closed issue in the old file was often cut to one line. Where git has an earlier version of the file
// with the issue's full entry (its "### ID · Title · severity" heading and details), that entry comes
// back as the issue's details, and the old line becomes its closing section.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { appPath } from './config.mjs';
import { idToken, parseRegister } from './legacy.mjs';
import { formatId, indexPath, issueDir, readRegister, rebaseLinks, registerDir, renderIndex, renderIssue } from './register.mjs';
import { UserError, outsideFences, readText, say, today, warn, writeAtomic } from './util.mjs';

const HEADINGS = { open: '## Open', accepted: '## Accepted', rejected: '## Rejected', solved: '## Solved' };

function headingsOf(cfg) {
  return Object.fromEntries(Object.entries(HEADINGS).map(([k, d]) => [cfg.register[k + 'Heading'] ?? d, k]));
}

/** Every entry of an old register text: { id, status, title, severity, body, line, defs }. */
export function legacyEntries(text, cfg) {
  const reg = { idPrefix: cfg.register.idPrefix };
  const status = headingsOf(cfg);
  const lines = text.split(/\r?\n/);
  const visible = outsideFences(lines);
  const defs = new Map();
  for (const l of visible) {
    const d = l.match(/^\[([^\]]+)\]:\s*(\S+)/);
    if (d) defs.set(d[1].toLowerCase(), d[2]);
  }
  const out = [];
  for (const e of parseRegister(text, reg).entries) {
    out.push({ id: e.id, status: status[e.section] ?? null, section: e.section, title: e.title, severity: e.severity, body: e.body, heading: true });
  }
  // Bullets of the closed sections: "- A-150 · line" or "- **A-150 · Title.** line", until the next bullet.
  const token = idToken(reg.idPrefix);
  let section = null;
  let cur = null;
  const close = () => {
    if (cur) {
      for (const id of cur.together) {
        const others = cur.together.filter((x) => x !== id);
        out.push({ ...cur, id, line: cur.line + (others.length ? ` (Closed together with ${others.join(', ')}.)` : '') });
      }
    }
    cur = null;
  };
  visible.forEach((l) => {
    if (/^#{1,2}\s/.test(l)) { close(); section = l.trim(); return; }
    if (/^#{3,4}\s/.test(l)) { close(); return; }
    const b = l.match(/^[-*]\s+(.*)$/);
    if (b) {
      close();
      const raw = b[1];
      const plain = raw.replace(/^\*\*/, '');
      const id = plain.match(token)?.[1];
      if (!id || !section) return;
      // One line may close several: "- A-120, A-121 · line" or "- A-001 and A-002 · line".
      const ids = [id];
      let after = plain.slice(id.length);
      for (let m; (m = after.match(/^\s*(?:,|&|\band\b)\s*/));) {
        const next = after.slice(m[0].length).match(token)?.[1];
        if (!next) break;
        ids.push(next);
        after = after.slice(m[0].length + next.length);
      }
      const bold = raw.match(/^\*\*(.*?)\*\*\s*(.*)$/);
      let title = '';
      let line;
      if (bold && ids.length === 1) {
        const parts = bold[1].split(/\s+·\s+/);
        title = (parts[1] ?? '').replace(/\.$/, '').trim();
        line = [parts.slice(2).join(' · ').replace(/\.$/, ''), bold[2]].filter(Boolean).join('. ').trim();
      } else {
        line = after.replace(/^\**\s*·\s*/, '').trim();
      }
      cur = { id, status: status[section] ?? null, section, title, severity: '', body: '', line, heading: false, together: ids };
      return;
    }
    if (cur && l.trim() && !/^\[[^\]]+\]:/.test(l)) cur.line += ' ' + l.trim();
  });
  close();
  return { entries: out, defs };
}

/** Walk the register's git history, newest first: each id's latest full entry, when it was first seen and first closed. */
function fromHistory(cfg, wanted) {
  const rel = cfg.register.path.replace(/\\/g, '/');
  let log;
  try {
    log = execFileSync('git', ['log', '--follow', '--format=@%H %cs', '--name-only', '--', rel], { cwd: cfg.app, encoding: 'utf8', maxBuffer: 1 << 28 });
  } catch {
    return { full: new Map(), first: new Map(), closed: new Map(), commits: 0 };
  }
  const commits = [];
  for (const block of log.split('@').slice(1)) {
    const [head, ...rest] = block.trim().split(/\r?\n/).filter(Boolean);
    const [sha, date] = head.split(' ');
    commits.push({ sha, date, path: rest[0] ?? rel });
  }
  const full = new Map();
  const first = new Map();
  const closed = new Map();
  for (const c of commits) {
    let text;
    try {
      text = execFileSync('git', ['show', `${c.sha}:${c.path}`], { cwd: cfg.app, encoding: 'utf8', maxBuffer: 1 << 26 });
    } catch { continue; }
    const { entries, defs } = legacyEntries(text, cfg);
    for (const e of entries) {
      if (!wanted.has(e.id)) continue;
      first.set(e.id, c.date);
      if (e.status && e.status !== 'open') closed.set(e.id, c.date);
      if (e.heading && e.status === 'open' && !full.has(e.id)) full.set(e.id, { ...e, defs });
    }
  }
  return { full, first, closed, commits: commits.length };
}

const firstSentence = (s) => {
  const m = String(s).match(/^(.{8,}?[.;:])(\s|$)/);
  const t = (m ? m[1] : String(s)).replace(/[.;:]$/, '').trim();
  return t.length > 100 ? t.slice(0, 97).replace(/\s+\S*$/, '') + '…' : t;
};

/** Reference-style links ([text][label]) used in a text, with their definitions. */
function usedDefs(text, defs) {
  const out = [];
  for (const m of text.matchAll(/\]\[([^\]]+)\]/g)) {
    const t = defs.get(m[1].toLowerCase());
    if (t && !out.some((d) => d.startsWith(`[${m[1]}]:`))) out.push(`[${m[1]}]: ${t}`);
  }
  return out;
}

export function convert(cfg, { history = true, dryRun = false } = {}) {
  const dir = issueDir(cfg);
  if (existsSync(dir) && readdirSync(dir).some((f) => f.endsWith('.md'))) {
    throw new UserError(`${registerDir(cfg)}/ already holds issue files: this register is converted.`);
  }
  const index = indexPath(cfg);
  const text = readText(index);
  if (!text) throw new UserError(`No register at ${cfg.register.path} to convert.`);
  const { entries, defs } = legacyEntries(text, cfg);
  const skipped = entries.filter((e) => !e.status);
  for (const e of skipped) warn(`${e.id} sits under "${e.section}", not a register section: left out.`);
  const kept = entries.filter((e) => e.status);
  const seen = new Map();
  for (const e of kept) {
    if (seen.has(e.id)) throw new UserError(`${e.id} has two entries (${seen.get(e.id)} and ${e.section}). Keep one, then convert.`);
    seen.set(e.id, e.section);
  }
  const hist = history ? fromHistory(cfg, new Set(kept.map((e) => e.id))) : { full: new Map(), first: new Map(), closed: new Map(), commits: 0 };
  const from = dirname(index);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const issues = [];
  let restored = 0;
  for (const e of kept) {
    const past = !e.heading || e.status !== 'open' ? hist.full.get(e.id) : null;
    let body = e.heading && e.status === 'open' ? e.body : past?.body ?? '';
    let closing = e.status === 'open' ? '' : e.heading ? e.body : e.line;
    if (past) restored++;
    const localDefs = new Map([...(past?.defs ?? []), ...defs]);
    const refs = usedDefs(body + '\n' + closing, localDefs);
    if (refs.length) (closing ? (closing += '\n\n' + refs.join('\n')) : (body += '\n\n' + refs.join('\n')));
    body = rebaseLinks(body, from, dir);
    closing = rebaseLinks(closing, from, dir);
    const title = e.heading ? e.title : past?.title || e.title || firstSentence(e.line);
    const found = hist.first.get(e.id) ?? String(body + closing).match(/\b(20\d\d-\d\d-\d\d)\b/)?.[1] ?? '';
    issues.push({
      id: e.id, title, severity: e.severity || past?.severity || '', status: e.status, found,
      closed: e.status === 'open' ? '' : hist.closed.get(e.id) ?? found, body, closing,
    });
  }
  const next = Number(text.match(/Next id: \*\*([^*]+)\*\*/)?.[1]?.slice(cfg.register.idPrefix.length));
  const maxFromFiles = Math.max(0, ...issues.map((i) => i.id).filter((id) => id.startsWith(cfg.register.idPrefix))
    .map((id) => Number(id.slice(cfg.register.idPrefix.length))).filter(Number.isFinite));
  if (Number.isFinite(next) && next - 1 > maxFromFiles) {
    warn(`The old register's next id was ${formatId(cfg, next)}, but the highest id with an entry is ${formatId(cfg, maxFromFiles)}. ` +
      `Ids in between had no entry; the next id will be ${formatId(cfg, maxFromFiles + 1)} unless you add their files.`);
  }
  const counts = Object.fromEntries(['open', 'accepted', 'rejected', 'solved'].map((s) => [s, issues.filter((i) => i.status === s).length]));
  say(`${issues.length} issues: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}.` +
    (history ? ` Full details recovered from git for ${restored} closed ones (${hist.commits} versions read).` : ''));
  if (dryRun) return { issues, counts, restored };
  mkdirSync(dir, { recursive: true });
  for (const i of issues) writeAtomic(join(dir, i.id + '.md'), renderIssue(i, eol));
  const reg = readRegister(cfg);
  writeAtomic(index, renderIndex(cfg, reg.issues, reg.maxId, eol));
  say(`Wrote ${registerDir(cfg)}/ and the index ${cfg.register.path}.`);
  return { issues, counts, restored, appPath: appPath(cfg, cfg.register.path), date: today() };
}

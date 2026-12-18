// The old single-file register (issues.md with Open / Accepted / Rejected / Solved sections), read only
// by `audit convert` to split it into one file per issue. Nothing writes this format any more.
//
// An entry is a heading line followed by its body:
//   ### A-147 · A visit can seal against a changed áncora · medium
// Closed sections hold bullets ("- A-150 · line", "- **A-150 · Title.** line") or headings.
import { outsideFences } from './util.mjs';

export function issueIdPattern(prefix) {
  const p = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `(?:${p}\\d+|[A-Za-z][A-Za-z0-9_-]*?\\d+)`;
}

function headingRe(prefix) {
  return new RegExp(`^(#{2,4})\\s+(${issueIdPattern(prefix)})\\s+·\\s+(.+?)\\s+·\\s+([\\w-]+)\\s*$`);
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
export const idToken = prefix => new RegExp(`^(${issueIdPattern(prefix)})(?![A-Za-z0-9_-])`);


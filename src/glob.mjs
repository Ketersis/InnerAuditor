// Minimal glob matching for repo paths (forward slashes): **, *, ?, {a,b}.
const cache = new Map();

export function globToRegExp(glob) {
  // A plain folder path matches everything inside it.
  const tail = /[*?{]/.test(glob) ? '' : '(?:/.*)?';
  return new RegExp('^' + fragment(glob) + tail + '$');
}

function fragment(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        // "**/" matches zero or more folders; a trailing "**" matches everything below.
        const slash = glob[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else if (ch === '{') {
      const end = glob.indexOf('}', i);
      if (end < 0) re += '\\{';
      else {
        re += '(?:' + glob.slice(i + 1, end).split(',').map(fragment).join('|') + ')';
        i = end;
      }
    } else re += escape(ch);
  }
  return re;
}

function escape(s) {
  return s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

export function matches(file, glob) {
  let re = cache.get(glob);
  if (!re) cache.set(glob, (re = globToRegExp(glob.replace(/\\/g, '/').replace(/\/$/, ''))));
  return re.test(file);
}

export function matchAny(file, globs) {
  return globs.some((g) => matches(file, g));
}

import { parseArgs } from 'node:util';
import { audit } from './audit.mjs';
import { commitScan } from './commit.mjs';
import { add, convert, index, init, move, status, stop, verify } from './commands.mjs';
import { EFFORTS } from './config.mjs';
import { UserError, c, say } from './util.mjs';

const HELP = `${c.bold('audit')}: audits an app one area at a time, with the model you choose, on your subscription.

${c.bold('Usage')}
  audit <app> --model <name>          audit the next areas, in order, until done, stopped or low on quota
  audit commit <app> [<rev>] --model <name>
                                      review one change in a single call: <rev> and everything after it
                                      (default: the last commit), or <from>.. for what came after <from>
  audit status [app]                  what is audited, what changed since, what's next, quota left
  audit verify <app> <id> --model <name>
                                      have a (different) model re-check one issue in the register
  audit init [app]                    write a starter auditor.json for an app
  audit solve|accept|reject <app> <id> "<line>"
                                      close an open issue: its file gets the status and a closing section
  audit add <app> <severity> "<title>" ["<details>"]
                                      a new open issue (from a manual audit) with the next id
  audit index <app> [--check]         rebuild the register's index from its issue files (--check: fail if stale)
  audit convert <app>                 split an old single-file issues.md into one file per issue
  audit stop                          finish the current area, save it, then stop (same as Ctrl+C once)

${c.bold('Options')}
  -m, --model <name>     astra, sol, terra, luna (Codex) · fable, opus, sonnet, haiku (Claude) · or a full id
  -e, --effort <level>   ${EFFORTS.join(', ')}
  -a, --area <ids>       audit these areas (comma-separated), even if current
      --full             review chosen areas in full (pending areas if -a is omitted)
      --focus <text>     (commit) what to look for first, e.g. "security and privacy"
  -n, --areas <n|all>    audit at most n areas (default: all pending)
      --keep <pct>       leave at least this % of the 5-hour quota (default 30)
      --keep-week <pct>  leave at least this % of the weekly quota (default 20)
      --dry-run          skip app checks and writes. Real models still cost quota
      --no-checks        skip the app's automatic checks
      --no-quota         (status) don't read the quota
      --check            (index) only check that the index is current
      --no-history       (convert) don't recover closed issues' details from git

${c.bold('Examples')}
  audit C:\\code\\my-app -m sol -e medium
  audit . -m sonnet -a caja,agenda
  audit . -m sol -e medium -a sign-in,cloud-sync --full
  audit commit . -m sol -e medium                 the last commit
  audit commit . v2.0.0.. -m sol --focus security everything since the 2.0.0 tag
  audit verify . A-152 -m opus -e high
  audit solve . A-152 "Fixed in 2.2.4: the sale checks the áncora again. Checked: pgTAP 14."
`;

export async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        model: { type: 'string', short: 'm' },
        effort: { type: 'string', short: 'e' },
        area: { type: 'string', short: 'a' },
        areas: { type: 'string', short: 'n' },
        keep: { type: 'string', default: '30' },
        'keep-week': { type: 'string', default: '20' },
        'dry-run': { type: 'boolean', default: false },
        'no-checks': { type: 'boolean', default: false },
        full: { type: 'boolean', default: false },
        focus: { type: 'string' },
        'no-quota': { type: 'boolean', default: false },
        check: { type: 'boolean', default: false },
        'no-history': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (e) {
    throw new UserError(`${e.message}\n  See: audit --help`);
  }
  const { values: v, positionals: pos } = parsed;
  if (v.help || pos[0] === 'help') {
    say(HELP);
    return 0;
  }
  if (v.effort && !EFFORTS.includes(v.effort)) throw new UserError(`--effort must be one of ${EFFORTS.join(', ')}.`);
  const pct = (s, name) => {
    const n = Number(s);
    if (!s.trim() || !Number.isFinite(n) || n < 0 || n > 100) throw new UserError(`${name} takes a percentage from 0 to 100.`);
    return n;
  };
  const opts = {
    model: v.model,
    effort: v.effort,
    area: v.area,
    areas: v.areas,
    keep: pct(v.keep, '--keep'),
    keepWeek: pct(v['keep-week'], '--keep-week'),
    dryRun: v['dry-run'],
    noChecks: v['no-checks'],
    full: v.full,
    focus: v.focus,
    quota: !v['no-quota'],
  };

  const max = { commit: 3, status: 2, verify: 3, init: 2, stop: 1, solve: 4, accept: 4, reject: 4, add: 5, index: 2, convert: 2 };
  if (Object.hasOwn(max, pos[0]) && pos.length > max[pos[0]]) throw new UserError('Too many arguments. See audit --help.');
  if (pos[0] === 'init' && opts.dryRun) throw new UserError('init writes files and does not support --dry-run.');
  switch (pos[0]) {
    case 'commit':
      if (!pos[1]) throw new UserError('Which app? e.g.  audit commit . -m sol -e medium');
      if (v.area || v.areas || v.full) throw new UserError('--area, --areas and --full are for area audits, not commit scans.');
      return commitScan(pos[1], pos[2], opts);
    case 'status':
      return status(pos[1], opts);
    case 'verify':
      // "audit verify A-12" (app = here) or "audit verify <app> A-12"
      return pos.length === 2 ? verify('.', pos[1], opts) : verify(pos[1], pos[2], opts);
    case 'init':
      return init(pos[1]);
    case 'stop':
      return stop();
    case 'solve':
    case 'accept':
    case 'reject':
      if (opts.dryRun) throw new UserError(pos[0] + ' does not support --dry-run.');
      return move({ solve: 'solved', accept: 'accepted', reject: 'rejected' }[pos[0]], pos[1], pos[2], pos[3]);
    case 'add':
      if (opts.dryRun) throw new UserError('add does not support --dry-run.');
      return add(pos[1], pos[2], pos[3], pos[4]);
    case 'index':
      if (opts.dryRun) throw new UserError('index does not support --dry-run; use --check.');
      return index(pos[1], { check: v.check });
    case 'convert':
      return convert(pos[1], { history: !v['no-history'], dryRun: opts.dryRun });
    case undefined:
      say(HELP);
      return 0;
    default:
      if (pos.length > 1) throw new UserError(`Unexpected "${pos.slice(1).join(' ')}". See: audit --help`);
      return audit(pos[0], opts);
  }
}

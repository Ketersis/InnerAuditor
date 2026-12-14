#!/usr/bin/env node
import { main } from './src/cli.mjs';
import { UserError, c } from './src/util.mjs';

main(process.argv.slice(2)).then(
  (code) => process.exit(code ?? 0),
  (e) => {
    if (e instanceof UserError) {
      process.stderr.write(c.red('✗ ') + e.message + '\n');
      process.exit(2);
    }
    process.stderr.write(c.red('✗ Unexpected error. ') + (e.stack ?? e) + '\n');
    process.exit(1);
  },
);

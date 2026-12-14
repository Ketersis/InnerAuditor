import * as claude from './claude.mjs';
import * as codex from './codex.mjs';
import * as fake from './fake.mjs';

import { UserError } from '../util.mjs';

export const providers = { claude, codex, fake };

export function provider(name) {
  return providers[name];
}

/** Surface provider configuration errors before a run. A failed quota measurement is still unknown. */
export async function initialQuota(prov) {
  try {
    return await prov.readQuota();
  } catch (e) {
    if (e instanceof UserError) throw e;
    return null;
  }
}

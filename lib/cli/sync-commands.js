/**
 * `mandrel sync-commands`: the generating part of `mandrel sync` alone. Kept
 * because released updaters and this repository's own `sync:commands` run it.
 */

import { runGenerate } from './sync.js';

export default async function run(_argv, deps) {
  await runGenerate({ command: 'sync-commands', ...deps });
}

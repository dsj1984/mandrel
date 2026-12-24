/** `mandrel sync-agents`: the same as `mandrel sync-commands`. */

import { runGenerate } from './sync.js';

export default async function run(_argv, deps) {
  await runGenerate({ command: 'sync-agents', ...deps });
}

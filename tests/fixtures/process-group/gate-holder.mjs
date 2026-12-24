/**
 * A handoff child in flight: runs `suite-tree.mjs` through the runner the
 * handoff spawns every check with, so a signal to this process exercises the
 * same forwarding a signal to `story-handoff.js` or `single-story-close.js`
 * does.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { spawnStreamAsync } from '../../../.agents/scripts/lib/child-exec.js';

const [cwd, pidFile] = process.argv.slice(2);
const tree = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'suite-tree.mjs',
);
const { status } = await spawnStreamAsync(process.execPath, [tree, pidFile], {
  cwd,
});
process.exit(status);

/**
 * The config keys Mandrel no longer accepts. Retiring a key is one entry here;
 * every migration run applies the whole list, whatever the version range,
 * because the installed schema refuses every key on it. Builtins only.
 */

import nodeFs from 'node:fs';
import { isObject } from '../../.agents/scripts/lib/json-utils.js';
import {
  AGENTRC_FILENAMES,
  hasKey,
  readAgentrcConfig,
  stripKey,
  writeAgentrcConfig,
} from './helpers/retire-agentrc-key.js';

/**
 * Applied in order, so an entry that moves one key out of a block comes before
 * the entry that removes the block.
 *
 * - `path`: the dotted path of a key or a whole block.
 * - `reason`: why it went, printed when nothing replaces it.
 * - `retiredIn`: the release that dropped it — the next minor version when you
 *   add an entry. For readers only; nothing selects by it.
 * - `movedTo`: the dotted path its value moves to, when it has a new home.
 *
 * @type {ReadonlyArray<{ path: string, reason: string, retiredIn: string, movedTo?: string }>}
 */
export const RETIRED_KEYS = Object.freeze([
  {
    path: 'delivery.codeReview.autoFixSeverity',
    reason: 'nothing but its own default read it',
    retiredIn: '2.136.0',
  },
  {
    path: 'delivery.acceptanceEval.maxRounds',
    reason: 'the held review judges acceptance',
    retiredIn: '2.148.0',
    movedTo: 'delivery.codeReview.maxRounds',
  },
  {
    path: 'delivery.acceptanceEval',
    reason: 'the held review judges acceptance',
    retiredIn: '2.148.0',
  },
  {
    path: 'delivery.routing.ceremonyProfile',
    reason: 'a fresh reviewer now judges every Story',
    retiredIn: '2.148.0',
  },
  {
    path: 'delivery.routing.agentModels.acceptance-critic',
    reason: 'the role is gone',
    retiredIn: '2.148.0',
  },
  {
    path: 'delivery.quality.gates.maintainability',
    reason:
      'the index failed changes that only deleted code; the cyclomatic, CRAP, duplication and coverage gates stay',
    retiredIn: '2.149.0',
  },
  {
    path: 'delivery.quality.gates.duplication.scanHeapMb',
    reason: 'jscpd 5 scans outside Node, so there is no heap to size',
    retiredIn: '2.149.0',
  },
  {
    path: 'delivery.quality.gates.duplication.baselinePath',
    reason:
      'the gate scans the branch and its merge base, so no rows are committed',
    retiredIn: '2.149.0',
  },
  {
    path: 'delivery.quality.autoRefresh',
    reason: 'no code read it, so it switched nothing',
    retiredIn: '2.149.0',
  },
  {
    path: 'delivery.environments',
    reason:
      '`mandrel dispatch` and `mandrel ui` are gone; start a delivery with `/mandrel-deliver <id>`',
    retiredIn: '2.149.0',
  },
  {
    path: 'delivery.dispatchModels',
    reason: '`mandrel dispatch` is gone, so no Story label picks a model',
    retiredIn: '2.149.0',
  },
  {
    path: 'github.coordination',
    reason:
      'the coordination channel is gone, so nothing reads or posts its events',
    retiredIn: '2.149.0',
  },
  {
    path: 'delivery.feedbackLoop.retroProposals',
    reason:
      'friction issues are no longer filed; run `/mandrel-leverage` to review friction records',
    retiredIn: '2.149.0',
  },
  ...['blockOnAdvisoryFailure', 'advisoryAllowlist', 'rerunAdvisory'].map(
    (key) => ({
      path: `delivery.ci.${key}`,
      reason:
        "only the branch's required checks stop a merge; make a check that must stop one required",
      retiredIn: '2.149.0',
    }),
  ),
  ...[
    'revalidateAfterBaseSync',
    'revalidateCiChecks',
    'revalidateAlwaysPaths',
  ].map((key) => ({
    path: `delivery.close.${key}`,
    reason:
      "close leaves a conflict-free base merge to the base branch's required checks by itself; make the check that runs your tests required",
    retiredIn: '2.149.0',
  })),
  {
    path: 'delivery.refactorStage',
    reason: 'no code read it, so it switched nothing',
    retiredIn: '2.151.0',
  },
  {
    path: 'delivery.routing.agentModels.plan-critic',
    reason:
      'the role is gone; a pre-mortem runs on a general-purpose sub-agent',
    retiredIn: '2.151.0',
  },
]);

const valueAt = (config, segments) =>
  segments.reduce((node, segment) => node[segment], config);

/**
 * Sets `value` at the path, creating missing blocks.
 *
 * @returns {unknown} `undefined` once set, else the value already in the way.
 */
function placeValue(config, segments, value) {
  let owner = config;
  for (const segment of segments.slice(0, -1)) {
    owner[segment] ??= {};
    owner = owner[segment];
    if (!isObject(owner)) return owner;
  }
  const leaf = segments.at(-1);
  if (Object.hasOwn(owner, leaf)) return owner[leaf];
  owner[leaf] = value;
  return undefined;
}

/**
 * Applies one entry to a parsed config in place, then removes the parent
 * blocks it left empty, short of the top-level one.
 *
 * @returns {string | null} The report line; `null` when the key is not set.
 */
function retireKey(config, { path, reason, movedTo }, { filename, dryRun }) {
  const segments = path.split('.');
  if (!hasKey(config, segments)) return null;

  const value = valueAt(config, segments);
  const what = `${filename} ${path} = ${JSON.stringify(value)}`;
  const [removed, moved] = dryRun
    ? ['would remove', 'would move']
    : ['removed', 'moved'];
  let line = `${removed} ${what}; ${reason}`;
  if (movedTo) {
    const kept = placeValue(config, movedTo.split('.'), value);
    line =
      kept === undefined
        ? `${moved} ${what} to ${movedTo}`
        : `${removed} ${what}; ${movedTo} = ${JSON.stringify(kept)} is already set`;
  }
  stripKey(config, { path: segments, pruneDepth: segments.length - 2 });
  return line;
}

/**
 * Cleans `.agentrc.json` and `.agentrc.local.json`, each on its own; a file
 * that sets no retired key is not rewritten.
 *
 * @param {{
 *   ctx?: { projectRoot?: string, fs?: typeof nodeFs },
 *   keys: typeof RETIRED_KEYS,
 *   dryRun?: boolean,
 *   log?: (line: string) => void,
 * }} opts
 * @returns {string[]} One line per entry that applied.
 */
export function retireKeys({ ctx, keys, dryRun = false, log = () => {} }) {
  const fsImpl = ctx?.fs ?? nodeFs;
  return AGENTRC_FILENAMES.flatMap((filename) => {
    const config = readAgentrcConfig(ctx, filename, fsImpl);
    const lines = keys
      .map((key) => retireKey(config, key, { filename, dryRun }))
      .filter((line) => line !== null);
    if (lines.length > 0 && !dryRun) {
      writeAgentrcConfig(ctx, filename, config, fsImpl);
    }
    for (const line of lines) log(`  ${line}`);
    return lines;
  });
}

/**
 * What the retired-key list cannot do for two switches that did nothing: strip
 * `limit` from the entries of an array, naming the setting that enforces a
 * ceiling, and drop the seeded `quality:watch` npm script.
 */

import nodeFs from 'node:fs';
import path from 'node:path';
import { RETIRED_NPM_SCRIPTS } from '../../../.agents/scripts/lib/bootstrap/quality-bootstrap.js';
import { isObject } from '../../../.agents/scripts/lib/json-utils.js';
import { readMigratedVersion } from '../../cli/sync.js';
import { compareVersions } from '../../cli/version-helpers.js';
import {
  AGENTRC_FILENAMES,
  readAgentrcConfig,
  writeAgentrcConfig,
} from '../helpers/retire-agentrc-key.js';

const VERSION = '2.149.0';
const SCRIPT = 'quality:watch';

/** Exactly what Mandrel seeded; any other value is the project's own. */
const SEEDED_COMMAND = RETIRED_NPM_SCRIPTS[SCRIPT];

const rootOf = (ctx) => ctx?.projectRoot ?? process.cwd();
const fsOf = (ctx) => ctx?.fs ?? nodeFs;
const packagePath = (ctx) => path.join(rootOf(ctx), 'package.json');

/** The declared bundles that still carry a `limit`. */
function limitedBundles(config) {
  const bundles = config?.delivery?.quality?.gates?.['bundle-size']?.bundles;
  if (!Array.isArray(bundles)) return [];
  return bundles.filter((b) => isObject(b) && Object.hasOwn(b, 'limit'));
}

function limitLine(filename, { name, limit }) {
  const component = JSON.stringify(name);
  return (
    `removed ${filename} delivery.quality.gates.bundle-size limit of bundle ${component} = ${JSON.stringify(limit)}; nothing enforced it. ` +
    'For a ceiling that fails the gate, set in the same block, in KB: ' +
    `"components": { ${component}: [${component}] }, "floors": { ${component}: { "totalKb": <raw>, "gzippedKb": <gzipped> } }`
  );
}

function readPackage(ctx) {
  try {
    return JSON.parse(fsOf(ctx).readFileSync(packagePath(ctx), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * A script the project changed is reported once and never edited, so what ends
 * the report is the version an upgrade records when its migrations succeed.
 */
function reportsChangedScript(ctx, command) {
  if (typeof command !== 'string' || command === SEEDED_COMMAND) return false;
  const migrated = readMigratedVersion(rootOf(ctx), fsOf(ctx));
  return !migrated || compareVersions(migrated, VERSION) < 0;
}

function stripLimits(ctx, log) {
  for (const filename of AGENTRC_FILENAMES) {
    const config = readAgentrcConfig(ctx, filename, fsOf(ctx));
    const bundles = limitedBundles(config);
    if (bundles.length === 0) continue;
    for (const bundle of bundles) {
      log(`  ${limitLine(filename, bundle)}`);
      delete bundle.limit;
    }
    writeAgentrcConfig(ctx, filename, config, fsOf(ctx));
  }
}

function retireScript(ctx, log) {
  const pkg = readPackage(ctx);
  const command = pkg?.scripts?.[SCRIPT];
  if (command === SEEDED_COMMAND) {
    delete pkg.scripts[SCRIPT];
    fsOf(ctx).writeFileSync(
      packagePath(ctx),
      `${JSON.stringify(pkg, null, 2)}\n`,
    );
    log(`  removed package.json script "${SCRIPT}"; its command is gone`);
  } else if (typeof command === 'string') {
    log(
      `  kept package.json script "${SCRIPT}", which this project changed; quality-watch.js is gone, so edit or remove it if it still calls that: ${command}`,
    );
  }
}

export const retireQualityWatchAndBundleLimit = {
  version: VERSION,
  description:
    'strip the unenforced bundle-size limit and the seeded quality:watch script',
  /** @param {{ projectRoot?: string, fs?: typeof nodeFs }} [ctx] */
  detect(ctx) {
    const command = readPackage(ctx)?.scripts?.[SCRIPT];
    return (
      command === SEEDED_COMMAND ||
      reportsChangedScript(ctx, command) ||
      AGENTRC_FILENAMES.some(
        (name) =>
          limitedBundles(readAgentrcConfig(ctx, name, fsOf(ctx))).length > 0,
      )
    );
  },
  /** @param {{ projectRoot?: string, fs?: typeof nodeFs, log?: (line: string) => void }} [ctx] */
  apply(ctx) {
    const log = ctx?.log ?? console.log;
    stripLimits(ctx, log);
    retireScript(ctx, log);
  },
};

/**
 * The comment-citation checker is installed by listing it in
 * `delivery.handoff.firstChecks`; no other key turns it on.
 */

import { getFirstChecks } from './handoff.js';

const CHECKER_SCRIPT = /(?:^|[\\/])check-comment-citations\.js$/;

/**
 * The `--external-id` values the checker's `firstChecks` entry carries; none
 * when it is not listed.
 *
 * @returns {string[]}
 */
export function installedExternalIds(config) {
  const entry = getFirstChecks(config).find((c) =>
    c.args.some((a) => CHECKER_SCRIPT.test(a)),
  );
  return entry ? externalIdArgs(entry.args) : [];
}

function externalIdArgs(args) {
  const ids = [];
  args.forEach((arg, i) => {
    if (arg === '--external-id' && i + 1 < args.length) ids.push(args[i + 1]);
    else if (arg.startsWith('--external-id=')) ids.push(arg.slice(14));
  });
  return ids;
}

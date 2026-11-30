/**
 * Installing the comment-citation checker means listing it in
 * `delivery.handoff.firstChecks`; no other key turns it on.
 */

import { getFirstChecks } from './handoff.js';

/** The checker id the finding-family registry binds to. */
export const COMMENT_CITATIONS_CHECKER = 'comment-citations';

const CHECKER_SCRIPT = /(?:^|[\\/])check-comment-citations\.js$/;

/**
 * The checker's install state: listed in `delivery.handoff.firstChecks`,
 * with the `--external-id` values that entry carries.
 *
 * @param {object|null|undefined} config
 * @returns {{ installed: boolean, externalIds: string[] }}
 */
export function commentCitationInstall(config) {
  const entry = getFirstChecks(config).find((c) =>
    c.args.some((a) => CHECKER_SCRIPT.test(a)),
  );
  if (!entry) return { installed: false, externalIds: [] };
  return { installed: true, externalIds: externalIdArgs(entry.args) };
}

/** @param {string[]} args */
export function externalIdArgs(args) {
  const ids = [];
  args.forEach((arg, i) => {
    if (arg === '--external-id' && i + 1 < args.length) ids.push(args[i + 1]);
    else if (arg.startsWith('--external-id=')) ids.push(arg.slice(14));
  });
  return ids;
}

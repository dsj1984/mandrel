#!/usr/bin/env node

/**
 * check-comment-citations.js — fail when a comment the branch (or the index)
 * adds cites a Story, PR or issue number outside a `shortcut:` trigger. The
 * rule, its scope and its patterns live in `lib/comment-citations.js`, which
 * the held review reads too, so the two cannot disagree.
 */

import { parseStandardCliArgs } from './lib/cli/standard-args.js';
import { runAsCli } from './lib/cli-utils.js';
import { scanCommentCitations } from './lib/comment-citations.js';
import { commentCitationInstall } from './lib/config/comment-citation-install.js';
import { resolveConfig } from './lib/config-resolver.js';

const EXIT = Object.freeze({ clean: 0, findings: 1, usage: 2 });

/** @param {string[]} argv */
export function parseArgs(argv) {
  const { values } = parseStandardCliArgs({
    argv,
    extras: {
      base: { type: 'string', alias: 'base' },
      staged: { type: 'boolean', alias: 'staged' },
      'external-id': { type: 'string-multi', alias: 'externalId' },
    },
  });
  return {
    base: values.base ?? null,
    staged: values.staged === true,
    externalIds: values.externalId ?? [],
    json: values.json === true,
  };
}

/**
 * The patterns a `--staged` run without `--external-id` reads from the
 * installed firstChecks entry, so the hook line carries no duplicate.
 */
function externalIdsFor(opts, config) {
  if (opts.externalIds.length > 0 || !opts.staged) return opts.externalIds;
  return commentCitationInstall(config).externalIds;
}

/**
 * @param {string[]} argv
 * @param {{ cwd?: string, config?: object, scanFn?: typeof scanCommentCitations,
 *   out?: (s: string) => void, err?: (s: string) => void }} [deps]
 * @returns {number} the exit code.
 */
export function checkCommentCitations(argv, deps = {}) {
  const out = deps.out ?? ((s) => process.stdout.write(s));
  const err = deps.err ?? ((s) => process.stderr.write(s));
  const cwd = deps.cwd ?? process.cwd();
  let opts;
  let result;
  try {
    opts = parseArgs(argv);
    const config = deps.config ?? resolveConfig({ cwd });
    const base = opts.base ?? `origin/${config?.project?.baseBranch ?? 'main'}`;
    result = (deps.scanFn ?? scanCommentCitations)({
      cwd,
      base,
      staged: opts.staged,
      externalIds: externalIdsFor(opts, config),
    });
  } catch (e) {
    err(`[comment-citations] ${e?.message ?? e}\n`);
    return EXIT.usage;
  }
  if (!result.ok) {
    err(`[comment-citations] ${result.reason}\n`);
    return EXIT.usage;
  }
  if (opts.json) out(`${JSON.stringify(result)}\n`);
  if (result.passed) {
    if (!opts.json) {
      out(
        `[comment-citations] ok — no added comment cites a ticket (${result.scanned.length} file(s) scanned)\n`,
      );
    }
    return EXIT.clean;
  }
  err(
    `[comment-citations] ${result.findings.length} added comment citation(s). A comment states the reason, not the ticket — history lives in git; a \`shortcut:\` trigger is the one sanctioned reference.\n`,
  );
  for (const f of result.findings) err(`${f.file}:${f.line}  ${f.match}\n`);
  return EXIT.findings;
}

runAsCli(
  import.meta.url,
  async () => {
    process.exitCode = checkCommentCitations(process.argv.slice(2));
  },
  {
    source: 'check-comment-citations',
    usage: {
      invocation:
        'node .agents/scripts/check-comment-citations.js [--base <ref>] [--staged] [--external-id <regex>]... [--json]',
      summary:
        'Fail when a comment the branch adds cites a Story, PR or issue number outside a `shortcut:` trigger. Reads comment blocks, not lines, in every scanned file including tests.',
      flags: [
        [
          '--base <ref>',
          'Compare `<ref>...HEAD`. Default `origin/<project.baseBranch>`.',
        ],
        [
          '--staged',
          'Scan the index against HEAD (pre-commit). Without --external-id, reads the patterns from the delivery.handoff.firstChecks entry.',
        ],
        [
          '--external-id <regex>',
          'Repeatable. A project-specific id pattern that also counts as a citation.',
        ],
        ['--json', 'Print the scan result as JSON on stdout.'],
      ],
      notes: [
        'Install: list `node .agents/scripts/check-comment-citations.js` in delivery.handoff.firstChecks.',
        'Exit codes:\n  0  no added comment cites a ticket\n  1  at least one citation (file:line on stderr)\n  2  usage error, bad --external-id, or git failure',
      ],
    },
  },
);

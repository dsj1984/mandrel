#!/usr/bin/env node
/* node:coverage ignore file -- thin CLI shell; the engine is lib/comments/ */

/**
 * `/clean-code-comments` toolchain. Agents judge comments; this CLI does
 * everything else. Exit codes: 0 ok, 1 a refused or failed step (`verify`
 * exits 1 when a branch changes anything but comments).
 */

import path from 'node:path';
import { parseArgs } from 'node:util';

import { runAsCli } from './lib/cli-utils.js';
import {
  runApply,
  runInventory,
  runReport,
  runReview,
  runVerify,
} from './lib/comments/run.js';
import { tempRootFrom } from './lib/config/temp-paths.js';
import { resolveConfig } from './lib/config-resolver.js';

const OPTIONS = {
  'run-id': { type: 'string' },
  'run-dir': { type: 'string' },
  cwd: { type: 'string' },
  changed: { type: 'boolean' },
  base: { type: 'string' },
  exclude: { type: 'string', multiple: true },
  force: { type: 'boolean' },
  area: { type: 'string' },
  'dry-run': { type: 'boolean' },
};

const slug = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

function defaultRunId(values, paths) {
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const scope = values.changed ? 'changed' : slug(paths.join('-')) || 'all';
  return `${day}-${scope.slice(0, 40)}`;
}

function resolveRunDir(values, paths, cwd, config) {
  if (values['run-dir']) return path.resolve(cwd, values['run-dir']);
  const runId = values['run-id'] ?? defaultRunId(values, paths);
  return path.resolve(cwd, tempRootFrom(config), 'comment-audit', runId);
}

/* node:coverage ignore next -- CLI entry */
async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: OPTIONS,
    allowPositionals: true,
  });
  const [command, ...paths] = positionals;
  const cwd = path.resolve(values.cwd ?? process.cwd());
  const config = resolveConfig({ cwd });
  const runDir = resolveRunDir(values, paths, cwd, config);
  const base = values.base ?? `origin/${config.project?.baseBranch ?? 'main'}`;
  const commands = {
    inventory: () =>
      runInventory({
        cwd,
        runDir,
        paths,
        changedSince: values.changed ? base : null,
        exclude: values.exclude ?? [],
        force: values.force,
      }),
    review: () => runReview({ runDir }),
    apply: () =>
      runApply({ cwd, runDir, area: values.area, dryRun: values['dry-run'] }),
    verify: () => runVerify({ cwd, base }),
    report: () => runReport({ runDir }),
  };
  if (!Object.hasOwn(commands, command ?? '')) {
    throw new Error(
      `unknown subcommand "${command ?? ''}"; expected one of ${Object.keys(commands).join(', ')}`,
    );
  }
  const result = commands[command]();
  process.stdout.write(`${JSON.stringify(result)}\n`);
  const failed =
    (command === 'verify' && !result.ok) ||
    (command === 'apply' && result.failedFiles.length > 0);
  return failed ? 1 : 0;
}

runAsCli(import.meta.url, main, {
  source: 'comment-audit',
  propagateExitCode: true,
  usage: {
    invocation:
      'node .agents/scripts/comment-audit.js <inventory|review|apply|verify|report> [options]',
    summary:
      'The deterministic half of /clean-code-comments: inventory and batch every comment, validate verdicts, apply them behind text, trim-subset and token-equality checks, and report findings. Prints JSON.',
    flags: [
      [
        'inventory [<path-or-glob> ...]',
        'Write inventory.json and batches/, print the cost preview. --changed limits it to files changed against --base; --exclude <glob> (repeatable) drops paths; --force overwrites an existing run.',
      ],
      [
        'review',
        'Validate verdicts/, list batches with no valid verdict, write skeptic/ batches (Excuse, Decision Record and Stale only).',
      ],
      [
        'apply [--area <name>] [--dry-run]',
        'Apply effective verdicts. Writes apply-report.json and touched.txt. Exits 1 when a file fails token equality.',
      ],
      [
        'verify [--base <ref>]',
        'Exit 1 unless the working tree differs from the base ref in comments only.',
      ],
      [
        'report',
        'Write summary.json, excuses.json, adr-candidates.json, areas.json and, once every Excuse is grouped, audit-code-comments-results.json and its markdown view.',
      ],
      ['--run-id <id>', 'Run name under <tempRoot>/comment-audit/.'],
      ['--run-dir <path>', 'Run directory (overrides --run-id).'],
      [
        '--base <ref>',
        'Base ref for --changed and verify (default: origin/<baseBranch>).',
      ],
      ['--cwd <path>', 'Project directory (default: process cwd).'],
    ],
    notes: [
      'Generated, fixture, vendored, minified and gitignored files are never inventoried.',
      'A comment with no valid verdict is kept; a comment not found where recorded is skipped, never forced.',
    ],
  },
});

/**
 * CLI: send the codebase skeleton to a model from another family and write
 * its grounded findings as an audit report. Dry by default; `--send` is what
 * makes a network call.
 */

import process from 'node:process';
import { runAsCli } from './lib/cli-utils.js';
import { getPaths, resolveConfig } from './lib/config-resolver.js';
import { loadEnv } from './lib/env-loader.js';
import { redactErrorMessage } from './lib/error-redactor.js';
import { parseOptions, usageFlags } from './lib/outside-review/options.js';
import { runOutsideReview } from './lib/outside-review/pipeline.js';
import { loadPresets } from './lib/outside-review/providers.js';

/**
 * @param {{ argv?: string[], cwd?: string, env?: Record<string, string|undefined>,
 *   fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>,
 *   stdout?: { write: (s: string) => void },
 *   stderr?: { write: (s: string) => void } }} [opts]
 *   `env` defaults to `process.env` after the project's `.env` is loaded.
 * @returns {Promise<number>} 0 = done (or dry run); 1 = refused or failed
 */
export async function runCli({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  env,
  fetchImpl = globalThis.fetch,
  sleep,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  try {
    if (!env) loadEnv(cwd);
    const presets = loadPresets(cwd);
    const { values, apiKeyGiven } = parseOptions(argv, { providers: presets });
    return await runOutsideReview({
      values,
      apiKeyGiven,
      root: cwd,
      env: env ?? process.env,
      presets,
      paths: getPaths(resolveConfig({ cwd })),
      fetchImpl,
      sleep,
      out: stdout,
    });
  } catch (err) {
    stderr.write(
      `[outside-review] ❌ ${redactErrorMessage(String(err?.message ?? err))}\n`,
    );
    return 1;
  }
}

runAsCli(import.meta.url, runCli, {
  source: 'outside-review',
  propagateExitCode: true,
  usage: {
    invocation:
      'node .agents/scripts/outside-review.js --provider <name> [--scope <glob>] [--send]',
    summary:
      'Send the codebase skeleton to a model from another family and write its grounded findings to the audit results directory. Without --send it is a dry run: no network call.',
    flags: usageFlags(),
    notes: [
      'The API key is read only from the environment variable the provider preset names (or --api-key-env); a key on the command line is refused.',
      'Exit codes:\n  0  report written, or dry run\n  1  refused or failed',
    ],
  },
});

/**
 * CLI bootstrap helpers shared by every entry-point script under .agents/scripts.
 *
 * `runAsCli` centralises the main-guard and error-handling pattern. Callers
 * pass `import.meta.url`, a main function, and an options bag for customising
 * the error prefix, exit code, or a fully-custom onError handler for scripts
 * with non-standard failure behaviour.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { respondToHelp } from './cli-usage.js';
import { formatCliError } from './error-redactor.js';
import {
  findPrimaryLimit,
  primaryLimitLine,
  RATE_LIMIT_EXIT_CODE,
  takeRefusedLimit,
} from './gh-rate-limit.js';
import { flushStdio } from './stdio-flush.js';

export function isDirectInvocation(importMetaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  return fileURLToPath(importMetaUrl) === path.resolve(entry);
}

/**
 * For a command that answers its own failures: prints a used-up GitHub limit
 * as the default handler does.
 *
 * @returns {number|null} the exit code, or `null` for any other failure.
 */
export function reportRateLimit(err, source) {
  const line = primaryLimitLine(err);
  if (!line) return null;
  console.error(`[${source}] ${line}`);
  return RATE_LIMIT_EXIT_CODE;
}

function exitCodeFor(err, exitCode) {
  return findPrimaryLimit(err) ? RATE_LIMIT_EXIT_CODE : exitCode;
}

/**
 * End on a used-up limit the command met but did not fail on. One line, so a
 * failure the limit led to is quoted on it, without its stack.
 *
 * @param {string} source
 * @param {Error|null} failure what `main` rejected with.
 */
function endOnSwallowedLimit(source, failure) {
  const limit = takeRefusedLimit();
  if (!limit || findPrimaryLimit(failure)) return false;
  if (process.exitCode === RATE_LIMIT_EXIT_CODE) return false;
  const cause = failure && formatCliError(failure).split('\n')[0];
  reportRateLimit(
    { message: cause ? `${limit.message}; ${cause}` : limit.message },
    source,
  );
  process.exitCode = RATE_LIMIT_EXIT_CODE;
  return true;
}

/**
 * Await `main` and set `process.exitCode` — never `process.exit()`, which
 * truncates stdout still queued behind a full pipe buffer.
 *
 * @param {() => Promise<unknown>} main
 * @param {{ source: string, exitCode: number, onError?: (err: Error) => void,
 *   propagateExitCode: boolean, errorPrefix?: string,
 *   ownsRateLimit: boolean }} settings
 */
async function settleCli(main, settings) {
  const { source, propagateExitCode, ownsRateLimit } = settings;
  let failure = null;
  try {
    const code = await main();
    if (propagateExitCode) process.exitCode = code ?? 0;
  } catch (err) {
    failure = err ?? new Error('rejected without an error');
  }
  const ended = !ownsRateLimit && endOnSwallowedLimit(source, failure);
  if (failure && !ended) reportFailure(failure, settings);
  await flushStdio();
}

function reportFailure(err, { source, exitCode, onError, errorPrefix }) {
  if (typeof onError === 'function') {
    onError(err);
    return;
  }
  const prefix = errorPrefix ?? `[${source}] Fatal error`;
  console.error(`${prefix}: ${formatCliError(err)}`);
  process.exitCode = exitCodeFor(err, exitCode);
}

/**
 * Run `main` as the CLI entry point for the caller's module. No-op when the
 * module is imported rather than invoked directly. Promise rejection from
 * `main` is funnelled through either the caller-supplied `onError` callback
 * or the default handler (prefixed stderr line + `process.exitCode`). A
 * used-up GitHub limit exits `RATE_LIMIT_EXIT_CODE` whatever `exitCode` says,
 * also when `main` swallowed the refusal, unless the command `ownsRateLimit`.
 *
 * A `usage` option makes the script self-describing: when the argv carries
 * `--help` / `-h`, the rendered usage block goes to stdout and `main` is
 * **never invoked**. That ordering is the whole point — it makes "`--help`
 * performs no GitHub write, acquires no lease, and mutates no working tree"
 * structurally true for every adopting script, rather than something each
 * `main` has to remember to check before its first side effect.
 *
 * @param {() => Promise<unknown>} main The CLI's main function.
 * @param {object} [options]
 * @param {string} [options.source='CLI']           Prefix used in the default error message.
 * @param {number} [options.exitCode=1]             Exit code used by the default error handler.
 * @param {(err: Error) => void} [options.onError]  Full override of the error handler.
 * @param {string} [options.errorPrefix]            Overrides the `[source] Fatal error` prefix.
 * @param {boolean} [options.ownsRateLimit=false] The command ends in an
 *   envelope with its own exit codes, or is best-effort: a refusal it did not
 *   fail on leaves its exit code alone.
 * @param {object|string} [options.usage]           Usage spec (or pre-rendered
 *   text) printed for `--help`; see `lib/cli-usage.js`.
 */
export function runAsCli(importMetaUrl, main, options = {}) {
  if (!isDirectInvocation(importMetaUrl)) return;
  const {
    source = 'CLI',
    exitCode = 1,
    onError,
    propagateExitCode = false,
    errorPrefix,
    ownsRateLimit = false,
    usage,
  } = options;
  if (usage && respondToHelp(process.argv.slice(2), usage)) return;
  void settleCli(main, {
    source,
    exitCode,
    onError,
    propagateExitCode,
    errorPrefix,
    ownsRateLimit,
  });
}

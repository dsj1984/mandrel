/**
 * CLI: send the codebase skeleton to a model from another family and write
 * its grounded findings as an audit report. Dry by default: a network call
 * needs `--send`, or a yes at the wizard's confirm screen.
 */

import path from 'node:path';
import process from 'node:process';
import { spawnChild } from './lib/child-exec.js';
import { runAsCli } from './lib/cli-utils.js';
import { getPaths, resolveConfig } from './lib/config-resolver.js';
import { loadEnv } from './lib/env-loader.js';
import { redactErrorMessage } from './lib/error-redactor.js';
import {
  envFileIgnored,
  readPipedKey,
  readSecret,
  saveKeyToEnv,
} from './lib/outside-review/credentials.js';
import {
  selectChallenger,
  selectReviewers,
} from './lib/outside-review/fleet.js';
import {
  missingRequired,
  parseOptions,
  questions,
  usageFlags,
} from './lib/outside-review/options.js';
import {
  excludeMatcher,
  listTrackedFiles,
  secretRefusal,
  selectPayload,
} from './lib/outside-review/payload.js';
import {
  manifestLines,
  payloadSecretHits,
  runOutsideReview,
  storedRunIds,
  suggestBudget,
} from './lib/outside-review/pipeline.js';
import {
  listModels,
  loadPresets,
  resolveProvider,
} from './lib/outside-review/providers.js';
import {
  askQuestion,
  askQuestions,
  readAnswers,
  writeAnswers,
} from './lib/outside-review/wizard.js';
import { escapeGlob, globMatcher } from './lib/util/glob-match.js';

const ANSWERS_FILE = 'last-answers.json';

async function printQuestions(ctx, out) {
  const set = [];
  for await (const question of questions(ctx)) {
    const { id, flag, kind, prompt, choices, dependsOn } = question;
    set.push({
      id,
      flag,
      kind,
      prompt,
      choices,
      default: question.default,
      dependsOn,
    });
  }
  out.write(`${JSON.stringify(set, null, 2)}\n`);
  return 0;
}

function refuseMissing(missing, { apiKeyStdin }) {
  const why = apiKeyStdin
    ? '--api-key-stdin consumes stdin, so every other input must be a flag'
    : 'pass it as a flag, or run in a terminal to be asked';
  throw new Error(`missing required input ${missing.join(', ')}: ${why}`);
}

/** Every provider a run would call: the reviewers, then any challenger. */
function selectedProviders(values, presets) {
  return [
    ...selectReviewers(values, presets),
    selectChallenger(values, presets),
  ].filter(Boolean);
}

/**
 * The keys of one run. `env` is a private copy the pipeline reads; a typed
 * or piped key is added to it and to `secrets` (what error text is scrubbed
 * of) and to nothing else, so no child process inherits it. `typed` is what
 * the save offer may write.
 */
function createKeyring(baseEnv, io, secrets) {
  const env = { ...baseEnv };
  const typed = new Map();
  /** The key for `provider`, asked echo-off when unset; `null` if skipped. */
  async function ensure(provider) {
    const name = provider.apiKeyEnv;
    if (env[name]) return env[name];
    const key = await readSecret(
      io,
      `\n${name} is not set. Paste the key for ${provider.host} (input is hidden; Enter skips): `,
    );
    if (key.length === 0) return null;
    secrets.push(key);
    env[name] = key;
    typed.set(name, { key, host: provider.host });
    return key;
  }
  return { env, typed, ensure };
}

function scrub(text, secrets) {
  let body = String(text);
  for (const secret of secrets) body = body.split(secret).join('[KEY]');
  return redactErrorMessage(body);
}

function confirmLines(manifest, promptPrice) {
  const lines = ['', 'Ready to send:', ...manifestLines(manifest)];
  if (promptPrice !== null) {
    const dollars = (manifest.tokenEstimate * promptPrice).toFixed(4);
    lines.push(`  estimated input cost: $${dollars} (output is billed on top)`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * What the wizard asks the checkout so an answer is checked when it is
 * given: how many sendable files a glob matches, whether a ref resolves to a
 * commit, and which runs are stored.
 */
function repositoryProbes(cwd, outsideDir) {
  let sendable;
  return {
    // Counted over what the run itself could send, so an answer the wizard
    // takes is one the run does not later refuse.
    countMatches(glob, exclude = []) {
      sendable ??= selectPayload({
        root: cwd,
        tracked: listTrackedFiles(cwd),
      }).files.map((file) => file.path);
      const kept = sendable.filter((file) => !excludeMatcher(exclude)(file));
      return kept.filter(globMatcher(glob, { dot: true })).length;
    },
    refExists: (ref) =>
      !ref.startsWith('-') &&
      spawnChild(
        'git',
        ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
        { cwd },
      ).status === 0,
    listRuns: () => storedRunIds(outsideDir),
  };
}

/** The answers that decide the payload, in the order they are asked. */
const PAYLOAD_QUESTIONS = Object.freeze(['mode', 'scope', 'since', 'exclude']);

const fileOf = (hit) => hit.slice(0, hit.lastIndexOf(':'));

/**
 * Scan the payload the answers select. On a hit, name each place and offer
 * to exclude those files and go on; a no, or a hit excluding cannot clear,
 * refuses as the run itself would. Nothing flagged is ever sent.
 */
async function excludeFlagged({ io, values, cwd }) {
  let previous = '';
  for (;;) {
    const hits = payloadSecretHits({ values, root: cwd });
    if (hits.length === 0) return;
    if (hits.join() === previous) throw secretRefusal(hits);
    previous = hits.join();
    const files = [...new Set(hits.map(fileOf))];
    io.output.write(
      `\nA secret pattern matched in ${files.length} file(s), which cannot be sent:\n${hits.map((hit) => `  ${hit}`).join('\n')}\n`,
    );
    const yes = await askQuestion(io, {
      flag: 'exclude them',
      kind: 'confirm',
      default: false,
      prompt:
        'Exclude these files from the review and continue? A no ends the run.',
    });
    if (!yes) throw secretRefusal(hits);
    values.exclude = [...values.exclude, ...files.map(escapeGlob)];
  }
}

/**
 * Ask what the flags left out, then return the consent hook the pipeline
 * calls once the payload is measured: `undefined` when `--send` was a flag.
 */
async function runWizard({ io, ctx, cwd, supplied, keyring, fetchImpl, file }) {
  const { values, providers } = ctx;
  let models = [];
  ctx.suggestBudget = () =>
    suggestBudget({ values, root: cwd, presets: providers });
  Object.assign(ctx, repositoryProbes(cwd, path.dirname(file)));
  ctx.listModels = async () => {
    const provider = resolveProvider(values, providers);
    const apiKey = await keyring.ensure(provider);
    if (!apiKey) return null;
    try {
      models = await listModels({ provider, apiKey, fetchImpl });
    } catch (err) {
      io.output.write(
        `  could not list models (${err.message}); type a model id.\n`,
      );
    }
    return models.length > 0 ? models.map(({ id }) => ({ value: id })) : null;
  };
  // Scan once the payload is known: after the last of its questions the
  // flags left to be asked, or before any question when they left none.
  const lastAsked = PAYLOAD_QUESTIONS.findLast((id) => !supplied.has(id));
  if (!lastAsked) await excludeFlagged({ io, values, cwd });
  const confirms = await askQuestions(io, ctx, {
    skip: supplied,
    remembered: readAnswers(file),
    afterAnswer: (id) =>
      id === lastAsked ? excludeFlagged({ io, values, cwd }) : undefined,
  });
  await writeAnswers(file, ctx);
  const ensureKeys = async () => {
    for (const target of selectedProviders(values, providers)) {
      await keyring.ensure(target);
    }
  };
  const consent = confirms.find((question) => question.id === 'send');
  if (!consent) {
    await ensureKeys();
    return undefined;
  }
  return async (manifest) => {
    const model = models.find(({ id }) => id === manifest.provider.model);
    io.output.write(confirmLines(manifest, model?.promptPrice ?? null));
    if (!(await askQuestion(io, consent))) return false;
    await ensureKeys();
    return true;
  };
}

/** Offer to save each typed key whose host answered a call. */
async function offerSave({ io, cwd, keyring, answered }) {
  for (const [name, { key, host }] of keyring.typed) {
    if (!answered.has(host)) continue;
    if (!envFileIgnored(cwd)) {
      io.output.write(
        `\n${name} was not saved: git does not ignore .env here.\n`,
      );
      return;
    }
    const yes = await askQuestion(io, {
      flag: 'save',
      kind: 'confirm',
      default: false,
      prompt: `Append ${name} to .env (gitignored) so the next run finds it?`,
    });
    if (!yes) continue;
    const { saved, reason } = saveKeyToEnv(cwd, name, key);
    io.output.write(saved ? `  saved to .env\n` : `  not saved: ${reason}\n`);
  }
}

/** `fetchImpl`, recording the host of every 2xx reply in `answered`. */
function recordingFetch(fetchImpl, answered) {
  return async (url, init) => {
    const response = await fetchImpl(url, init);
    if (response.status >= 200 && response.status < 300) {
      answered.add(new URL(url).host);
    }
    return response;
  };
}

async function main(opts, secrets) {
  const { cwd, stdin, stdout } = opts;
  if (!opts.env) loadEnv(cwd);
  const presets = loadPresets(cwd);
  const ctx = { providers: presets, env: opts.env ?? process.env };
  const { values, supplied, apiKeyGiven } = parseOptions(opts.argv, ctx);
  if (values.questions) return printQuestions(ctx, stdout);
  ctx.values = values;

  const paths = getPaths(resolveConfig({ cwd }));
  const io = { input: stdin, output: stdout };
  const keyring = createKeyring(ctx.env, io, secrets);
  const answered = new Set();
  const fetchImpl = recordingFetch(opts.fetchImpl, answered);
  const run = {
    values,
    apiKeyGiven,
    root: cwd,
    env: keyring.env,
    presets,
    paths,
    fetchImpl,
    sleep: opts.sleep,
    out: stdout,
  };

  const missing = apiKeyGiven ? [] : missingRequired(values);
  const interactive = opts.isTTY ?? Boolean(stdin.isTTY && stdout.isTTY);
  const wizard = missing.length > 0;
  if (wizard) {
    if (!interactive || values.apiKeyStdin) refuseMissing(missing, values);
    run.confirmSend = await runWizard({
      io,
      ctx,
      cwd,
      supplied,
      keyring,
      fetchImpl,
      file: path.resolve(cwd, paths.auditOutputDir, 'outside', ANSWERS_FILE),
    });
  } else if (values.apiKeyStdin && !apiKeyGiven) {
    const { name, key } = await readPipedKey({
      input: stdin,
      targets: selectedProviders(values, presets),
      env: keyring.env,
    });
    secrets.push(key);
    keyring.env[name] = key;
  }
  const code = await runOutsideReview(run);
  if (wizard) await offerSave({ io, cwd, keyring, answered });
  return code;
}

/**
 * @param {{ argv?: string[], cwd?: string, env?: Record<string, string|undefined>,
 *   fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>,
 *   stdin?: NodeJS.ReadStream, isTTY?: boolean,
 *   stdout?: { write: (s: string) => void },
 *   stderr?: { write: (s: string) => void } }} [opts]
 *   `env` defaults to `process.env` after the project's `.env` is loaded;
 *   `isTTY` defaults to whether stdin and stdout are both terminals.
 * @returns {Promise<number>} 0 = done, dry run, or declined; 1 = refused or
 *   failed; 3 = a partial report, the token budget reached
 */
export async function runCli({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  env,
  fetchImpl = globalThis.fetch,
  sleep,
  stdin = process.stdin,
  isTTY,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const secrets = [];
  try {
    return await main(
      { argv, cwd, env, fetchImpl, sleep, stdin, isTTY, stdout },
      secrets,
    );
  } catch (err) {
    stderr.write(
      `[outside-review] ❌ ${scrub(err?.message ?? err, secrets)}\n`,
    );
    return 1;
  }
}

runAsCli(import.meta.url, runCli, {
  source: 'outside-review',
  propagateExitCode: true,
  usage: {
    invocation:
      'node .agents/scripts/outside-review.js [--provider <name>] [--mode <name>] [--scope <glob>] [--send]',
    summary:
      'Send the codebase to a model from another family and write its grounded findings to the audit results directory: the skeleton in one call (quick), or full source in partitions under a token budget, with one provider (standard) or several (fleet). Without --send it is a dry run: no network call. In a terminal, a run with no --provider asks its questions instead.',
    flags: usageFlags(),
    notes: [
      'The API key is read from the environment variable the provider preset names (or --api-key-env), else from --api-key-stdin, else typed at a hidden prompt in the wizard; a key on the command line is refused.',
      'Exit codes:\n  0  report written, dry run, or send declined\n  1  refused or failed\n  3  partial report: the token budget was reached',
    ],
  },
});

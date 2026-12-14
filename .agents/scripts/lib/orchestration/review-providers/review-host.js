/**
 * review-providers/review-host.js — the one CLI a review run calls. The
 * primary review, the critical verifier, the carried-CRITICAL recheck and the
 * class sweep all run on the host resolved here, so a Codex-selected review
 * never needs Claude credentials nor sends repository context to Claude. A
 * missing host CLI is reported, never swapped for the other one.
 */

import os from 'node:os';

import { resolveDeliveryHost } from '../../config/delivery-host.js';
import { isObject } from '../../json-utils.js';
import { clip } from './claude-verdict.js';
import { runClaude } from './code-review.js';
import { defaultProbeCodexCommand, runCodexExec } from './codex-cli.js';
import { delegateCli } from './llm-review.js';
import { probeClaudeCli } from './security-review.js';

export const REVIEW_HOSTS = Object.freeze(['claude', 'codex']);

const DEFAULT_HOST = 'claude';

/** A bare chain entry's CLI; `llm-review` resolves through its delegate. */
const ENTRY_CLI = Object.freeze({ 'code-review': 'claude', codex: 'codex' });

const DEFAULT_PROBES = Object.freeze({
  claude: probeClaudeCli,
  codex: defaultProbeCodexCommand,
});

/** Read-only repository access for claude: no edit tool, three git reads. */
const CLAUDE_ACCESS = Object.freeze({
  'repo-read': [
    '--tools',
    'Read,Grep,Glob,Bash',
    '--allowedTools',
    'Read',
    'Grep',
    'Glob',
    'Bash(git show:*)',
    'Bash(git grep:*)',
    'Bash(git log:*)',
  ],
  none: ['--tools', ''],
});

function chainHost(reviewProvider) {
  for (const entry of reviewProvider?.chain?.inline ?? []) {
    const cli =
      entry?.name === 'llm-review'
        ? delegateCli(entry.provider?.delegate)
        : ENTRY_CLI[entry?.name];
    if (cli) return cli;
  }
  return null;
}

/**
 * The run's review host: the pipeline's resolved `reviewHost`, else an
 * injected `verifier.host`, else the CLI of the chain's first LLM reviewer,
 * else the delivery host, else `claude`.
 *
 * @param {{ reviewHost?: string, verifier?: { host?: string },
 *   reviewProvider?: object, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {'claude'|'codex'}
 * @throws {Error} on an unrecognised `MANDREL_HOST` value.
 */
export function resolveReviewHost(opts = {}) {
  const pinned = [opts.reviewHost, opts.verifier?.host].find((h) =>
    REVIEW_HOSTS.includes(h),
  );
  return (
    pinned ??
    chainHost(opts.reviewProvider) ??
    resolveDeliveryHost({ env: opts.env }).host ??
    DEFAULT_HOST
  );
}

/** `resolveReviewHost`'s answer pinned on `opts` as `reviewHost`. */
export const withReviewHost = (opts, reviewProvider) => ({
  ...opts,
  reviewHost: resolveReviewHost({ ...opts, reviewProvider }),
});

const nullable = (type) => [...new Set([type, 'null'].flat())];

/**
 * Codex structured output is strict: every property required, no extras, so
 * a property the lenient schema left optional becomes nullable.
 *
 * @param {object} schema
 * @returns {object}
 */
export function strictSchema(schema) {
  if (!isObject(schema)) return schema;
  const out = { ...schema };
  if (isObject(schema.items)) out.items = strictSchema(schema.items);
  if (!isObject(schema.properties)) return out;
  const required = new Set(schema.required ?? []);
  out.properties = Object.fromEntries(
    Object.entries(schema.properties).map(([key, prop]) => {
      const strict = strictSchema(prop);
      if (required.has(key) || !strict.type) return [key, strict];
      return [key, { ...strict, type: nullable(strict.type) }];
    }),
  );
  out.required = Object.keys(schema.properties);
  out.additionalProperties = false;
  return out;
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** A successful `claude --print` envelope's structured output, else null. */
function claudePayload(stdout) {
  const envelope = tryParseJson(stdout);
  if (!isObject(envelope) || envelope.subtype !== 'success') return null;
  if (envelope.is_error === true) return null;
  const payload = isObject(envelope.structured_output)
    ? envelope.structured_output
    : tryParseJson(String(envelope.result ?? ''));
  return isObject(payload) ? payload : null;
}

function codexPayload(stdout) {
  const payload = tryParseJson(stdout);
  return isObject(payload) ? payload : null;
}

const exitError = (runs, result) => ({
  error: `${runs} exited ${result.status}: ${clip(result.stderr || result.stdout) || '<no output>'}`,
});

function callClaude(call, seams) {
  const args = [
    '--print',
    '--output-format',
    'json',
    '--json-schema',
    JSON.stringify(call.schema),
    '--setting-sources',
    'user',
    '--strict-mcp-config',
    ...CLAUDE_ACCESS[call.access],
  ];
  return runClaude(args, {
    cwd: call.access === 'repo-read' ? call.cwd : os.tmpdir(),
    input: call.prompt,
    timeout: call.timeout,
    run: seams.spawnFn,
    platform: seams.platform,
  });
}

/** Codex output is strict-schema; with no repo access it runs outside it. */
function callCodex(call, seams) {
  const repo = call.access === 'repo-read';
  return runCodexExec(
    {
      prompt: call.prompt,
      schema: strictSchema(call.schema),
      cwd: repo ? call.cwd : os.tmpdir(),
      extraArgs: repo ? [] : ['--skip-git-repo-check'],
      timeout: call.timeout,
    },
    { run: seams.spawnFn, tempRoot: seams.tempRoot },
  );
}

const HOST_CALLS = Object.freeze({
  claude: { runs: 'claude --print', call: callClaude, payload: claudePayload },
  codex: { runs: 'codex exec', call: callCodex, payload: codexPayload },
});

/**
 * One host's structured-call runner. `run` never throws: it settles to the
 * parsed JSON object (`payload: null` when a clean exit did not parse) or an
 * `error` string.
 *
 * @param {{ host: 'claude'|'codex', spawnFn?: Function,
 *   probeFn?: () => boolean, platform?: string, tempRoot?: string }} seams
 * @returns {{
 *   host: string,
 *   missingReason: string,
 *   probe: () => boolean,
 *   run: (call: { prompt: string, schema: object,
 *     access: 'repo-read'|'none', cwd?: string, timeout?: number })
 *     => Promise<{ payload: object|null } | { error: string }>,
 * }}
 */
export function createHostRunner(seams) {
  const host = REVIEW_HOSTS.includes(seams.host) ? seams.host : DEFAULT_HOST;
  const spec = HOST_CALLS[host];
  const ctx = { ...seams, platform: seams.platform ?? process.platform };
  return {
    host,
    missingReason: `${host} CLI not found on PATH`,
    probe: () => Boolean((seams.probeFn ?? DEFAULT_PROBES[host])()),
    async run(call) {
      try {
        const result = await spec.call(call, ctx);
        if (result.status !== 0) return exitError(spec.runs, result);
        return { payload: spec.payload(result.stdout) };
      } catch (err) {
        return { error: clip(err?.message ?? err) };
      }
    },
  };
}

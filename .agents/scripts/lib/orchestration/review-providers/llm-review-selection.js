/**
 * review-providers/llm-review-selection.js — pins each Story's `llm-review`
 * to one delegate. Init records the delivery host and the delegate it
 * selects; every later chain build for the Story reads that record and builds
 * exactly that delegate, whatever the invoking shell's environment says. An
 * unavailable recorded delegate is reported, never swapped for the other CLI.
 *
 * @typedef {import('./types.js').ReviewProvider} ReviewProvider
 * @typedef {{
 *   host: 'claude'|'codex'|null,
 *   hostSource: string|null,
 *   delegate: 'code-review'|'codex',
 * }} LlmReviewSelection
 * @typedef {{
 *   host: 'claude'|'codex'|null,
 *   hostSource: string|null,
 *   delegate: 'code-review'|'codex'|null,
 *   recorded: boolean,
 * }} StoryReviewer - `delegate` null when the chain has no `llm-review`
 *   entry or neither CLI is on PATH.
 */

import nodeFs from 'node:fs';
import path from 'node:path';

import {
  DELIVERY_HOSTS,
  resolveDeliveryHost,
} from '../../config/delivery-host.js';
import { DEFAULT_REVIEW_PROVIDERS } from '../../config/review-chain-default.js';
import {
  ORCHESTRATION_DIRNAME,
  storyReviewSelectionPath,
  tempRootFrom,
} from '../../config/temp-paths.js';
import { writeFileAtomic } from '../../util/atomic-write.js';
import { defaultProbeCodexCommand } from './codex.js';
import {
  buildLlmReviewUnavailableError,
  createLlmReviewProvider,
  delegateCli,
  resolveLlmReviewDelegate,
} from './llm-review.js';
import { probeClaudeCli } from './security-review.js';

function warnOnFallback(host, cli, logger) {
  if (!host || cli === host) return;
  logger?.warn?.(
    `[llm-review] The \`${host}\` CLI is not on PATH, but host ${host} ` +
      `started this delivery; reviewing through \`${cli}\` instead.`,
  );
}

/**
 * Resolve the host (from `argv` / `env` unless `hostResolution` is given) and
 * the delegate it selects, the host's CLI probed first. Falling past the
 * host's own CLI warns once.
 *
 * @param {{
 *   argv?: string[],
 *   env?: NodeJS.ProcessEnv,
 *   hostResolution?: ReturnType<typeof resolveDeliveryHost>,
 *   probeClaudeFn?: () => boolean,
 *   probeCodexFn?: () => boolean,
 *   logger?: { warn?: Function },
 * }} [deps]
 * @returns {LlmReviewSelection|null} null when neither CLI is on PATH.
 * @throws {Error} on an unrecognised `--host` / `MANDREL_HOST` value.
 */
function selectLlmReviewDelegate(deps = {}) {
  const { host, source } =
    deps.hostResolution ??
    resolveDeliveryHost({ argv: deps.argv, env: deps.env });
  const chosen = resolveLlmReviewDelegate({ ...deps, host });
  if (!chosen) return null;
  warnOnFallback(host, chosen.cli, deps.logger);
  return { host, hostSource: source, delegate: chosen.name };
}

const isSelection = (record) =>
  delegateCli(record?.delegate) !== undefined &&
  (record.host === null || DELIVERY_HOSTS.includes(record.host));

/**
 * @param {{ config?: object, fsImpl?: typeof nodeFs }} [deps]
 * @returns {LlmReviewSelection|null} null when absent or malformed.
 */
function readLlmReviewSelection(storyId, { config, fsImpl = nodeFs } = {}) {
  try {
    const record = JSON.parse(
      fsImpl.readFileSync(storyReviewSelectionPath(storyId, config), 'utf8'),
    );
    if (!isSelection(record)) return null;
    return {
      host: record.host,
      hostSource: record.hostSource ?? null,
      delegate: record.delegate,
    };
  } catch {
    return null;
  }
}

/**
 * @param {LlmReviewSelection} selection
 * @param {{ config?: object, fsImpl?: typeof nodeFs }} [deps]
 * @returns {string} the record path.
 */
function writeLlmReviewSelection(
  storyId,
  { host, hostSource, delegate },
  { config, fsImpl = nodeFs } = {},
) {
  const target = storyReviewSelectionPath(storyId, config);
  const record = { storyId, host, hostSource, delegate };
  writeFileAtomic(target, `${JSON.stringify(record, null, 2)}\n`, { fsImpl });
  return target;
}

/**
 * The progress-line form: `llm-review (codex) — host codex via MANDREL_HOST`.
 *
 * @param {LlmReviewSelection} selection
 */
function describeLlmReviewSelection({ host, hostSource, delegate }) {
  const why = host ? `host ${host} via ${hostSource}` : 'no host signal';
  return `llm-review (${delegate}) — ${why}`;
}

/** Project-relative, so a posted review never carries a home directory. */
function recordDisplayPath(storyId, config) {
  return path.join(
    tempRootFrom(config),
    ORCHESTRATION_DIRNAME,
    path.basename(storyReviewSelectionPath(storyId, config)),
  );
}

/** Names the CLI needing attention, its host and both ways out. */
function selectionGuidance(selection, recordPath) {
  const cli = delegateCli(selection.delegate);
  const reselect = recordPath
    ? `delete ${recordPath} to re-select`
    : 'delete the Story’s review selection record to re-select';
  return (
    `recorded reviewer \`${cli}\` (selected for host ` +
    `${selection.host ?? 'none'}): fix \`${cli}\`, or ${reselect}`
  );
}

/** `skipReason` becomes the factory's `verdict-missing` reason when optional. */
function buildRecordedUnavailableError(guidance) {
  const err = new Error(
    `[ReviewProviderFactory] codeReview provider "llm-review": the ${guidance}. ` +
      'Its CLI is not on PATH, and the review does not switch to the other CLI.',
  );
  err.skipReason = `${guidance} (not on PATH)`;
  return err;
}

const withGuidance = (reason, guidance) => `${reason} (${guidance})`;

function guidedPreflight(provider, guidance) {
  if (typeof provider.preflight !== 'function') return {};
  return {
    async preflight() {
      const result = await provider.preflight();
      if (result?.ok || result?.retryable) return result;
      return { ...result, reason: withGuidance(result?.reason, guidance) };
    },
  };
}

/** A recorded delegate's non-retryable failures name the way out. */
function guided(provider, guidance) {
  return {
    ...provider,
    getDegradations: () =>
      provider
        .getDegradations()
        .map((row) =>
          row?.kind === 'verdict-missing'
            ? { ...row, reason: withGuidance(row.reason, guidance) }
            : row,
        ),
    ...guidedPreflight(provider, guidance),
  };
}

/** Builds exactly the selected delegate: only its own CLI is probed. */
function selectedProvider(opts, selection, recordPath) {
  const cli = delegateCli(selection.delegate);
  const probe =
    cli === 'claude'
      ? (opts.probeClaudeFn ?? probeClaudeCli)
      : (opts.probeCodexFn ?? defaultProbeCodexCommand);
  const guidance = selectionGuidance(selection, recordPath);
  if (!probe()) throw buildRecordedUnavailableError(guidance);
  const provider = createLlmReviewProvider({
    ...opts,
    probeClaudeFn: () => cli === 'claude',
    probeCodexFn: () => cli === 'codex',
  });
  return guided(provider, guidance);
}

/**
 * The Story's recorded selection; with none, resolve from `env` and record it
 * so every later round reuses it.
 */
function storySelection({ storyId, config, ...deps }) {
  const recorded = readLlmReviewSelection(storyId, { config });
  if (recorded) return recorded;
  const fresh = selectLlmReviewDelegate(deps);
  if (fresh) writeLlmReviewSelection(storyId, fresh, { config });
  return fresh;
}

/**
 * The chain's `llm-review` constructor. With `storyId` the review follows the
 * Story's selection record; a given `selection` (init's probe, before the
 * record is written) is used as-is; with neither, the host comes from `env`.
 *
 * @param {{
 *   storyId?: number|null,
 *   config?: object,
 *   selection?: LlmReviewSelection|null,
 *   env?: NodeJS.ProcessEnv,
 *   logger?: { info?: Function, warn?: Function },
 *   probeClaudeFn?: () => boolean,
 *   probeCodexFn?: () => boolean,
 * }} [opts] - also passed through to `createLlmReviewProvider`.
 * @returns {ReviewProvider}
 * @throws {Error} when no CLI is available, or the selected one is not.
 */
export function createLlmReviewProviderForStory(opts = {}) {
  const { storyId = null, config } = opts;
  if (storyId === null && !opts.selection) {
    const { host } = resolveDeliveryHost({ env: opts.env });
    return createLlmReviewProvider({ ...opts, host });
  }
  const selection = opts.selection ?? storySelection(opts);
  if (!selection) throw buildLlmReviewUnavailableError();
  const recordPath =
    storyId === null ? null : recordDisplayPath(storyId, config);
  return selectedProvider(opts, selection, recordPath);
}

const usesLlmReview = (codeReview) => {
  const providers = codeReview?.providers;
  const entries =
    Array.isArray(providers) && providers.length > 0
      ? providers
      : DEFAULT_REVIEW_PROVIDERS;
  return entries.some((entry) => entry?.name === 'llm-review');
};

/**
 * Init's choice of the Story's `llm-review` reviewer, made once: an existing
 * record wins, so re-running init never changes it. `record()` writes a
 * fresh choice; init calls it after the lease, so a refused init leaves no
 * record behind.
 *
 * @param {{
 *   config: object,
 *   storyId: number,
 *   hostResolution: ReturnType<typeof resolveDeliveryHost>,
 *   probes?: { probeClaudeFn?: () => boolean, probeCodexFn?: () => boolean },
 *   progress: (tag: string, msg: string) => void,
 * }} args - `probes` replace the CLI probes.
 * @returns {StoryReviewer & { record: () => void }}
 */
export function selectStoryReviewer({
  config,
  storyId,
  hostResolution,
  probes,
  progress,
}) {
  const report = (msg) => progress('REVIEWER', msg);
  const unselected = {
    host: hostResolution.host,
    hostSource: hostResolution.source,
    delegate: null,
    recorded: false,
    record() {},
  };
  if (!usesLlmReview(config?.delivery?.codeReview)) {
    report(`host ${unselected.host ?? 'none'}; no llm-review entry to steer.`);
    return unselected;
  }
  const recorded = readLlmReviewSelection(storyId, { config });
  const warn = (msg) => report(`⚠️ ${msg}`);
  const selection =
    recorded ??
    selectLlmReviewDelegate({ ...probes, hostResolution, logger: { warn } });
  if (!selection) {
    report('⚠️ llm-review: neither `claude` nor `codex` is on PATH.');
    return unselected;
  }
  report(
    `${describeLlmReviewSelection(selection)}${recorded ? ' (recorded)' : ''}`,
  );
  const record = recorded
    ? () => {}
    : () => writeLlmReviewSelection(storyId, selection, { config });
  return { ...selection, recorded: Boolean(recorded), record };
}

/** The envelope / readiness form: the selection without `recorded`. */
const reviewerFields = ({ host, hostSource, delegate }) => ({
  host,
  hostSource,
  delegate,
});

/**
 * The readiness probe's `llmReview` option: the selection it should check,
 * or undefined when there is none.
 *
 * @param {{ reviewer: StoryReviewer, storyId: number, config: object }} args
 */
export function llmReviewProbeOpts({ reviewer, storyId, config }) {
  if (!reviewer?.delegate) return undefined;
  return { storyId, config, selection: reviewerFields(reviewer) };
}

/**
 * Adds `reviewer` to init's envelope result and summary.
 *
 * @param {{ result: object, summary: object }} composed
 * @param {StoryReviewer} reviewer
 */
export function withReviewer({ result, summary }, reviewer) {
  const fields = { reviewer: reviewerFields(reviewer) };
  return {
    result: { ...result, ...fields },
    summary: { ...summary, ...fields },
  };
}

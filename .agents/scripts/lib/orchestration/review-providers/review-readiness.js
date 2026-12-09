/**
 * review-providers/review-readiness.js — asks, before a Story is worked, the
 * question the handoff's review asks after: would this chain produce a
 * verdict? Only under `delivery.codeReview.onNoVerdict: "block"`, where a
 * missing verdict halts the Story. It reads the chain the review builds and
 * each provider's own `preflight()`; it never makes a model call, so a CLI
 * that reports logged in with a token the API then rejects still passes.
 *
 * @typedef {import('./types.js').ProviderChain} ProviderChain
 */

import { fixFor } from './degraded-gates.js';
import {
  buildConfiguredChain,
  skippedDegradations,
} from './review-provider-factory.js';

const SETTING = 'delivery.codeReview.onNoVerdict: block';

/**
 * @typedef {{ outcome: 'off' }
 *   | { outcome: 'not-ready' | 'indeterminate' | 'ready', message: string }} Readiness
 */

const notReady = (name, cause) => ({
  outcome: 'not-ready',
  message:
    `review provider "${name}" cannot produce a verdict: ${cause} — ` +
    `${fixFor(cause)}. With ${SETTING} the handoff would halt on it, so ` +
    'init stops before any work starts.',
});

/** An entry and the name a progress line gives it (the delegate it chose). */
const labelOf = ({ name, provider }) =>
  typeof provider?.delegate === 'string'
    ? `${name} (${provider.delegate})`
    : name;

const chainOpts = ({ llmReview }) => ({
  providerOpts: llmReview ? { 'llm-review': llmReview } : {},
});

/** A preflight that throws is one that cannot run: it never blocks. */
async function runPreflight(entry) {
  try {
    return await entry.provider.preflight();
  } catch (err) {
    return { ok: false, reason: err?.message ?? String(err), retryable: true };
  }
}

/**
 * @param {object|null|undefined} codeReview - `delivery.codeReview`.
 * @param {{
 *   labels?: string[],
 *   llmReview?: object,
 *   buildChain?: (
 *     codeReview: object|null|undefined,
 *     opts: { providerOpts: Record<string, object> },
 *   ) => ProviderChain,
 * }} [opts] - `llmReview` reaches the `llm-review` constructor (the Story's
 *   selection, so the probe checks the reviewer the review will use);
 *   `buildChain` replaces the factory's chain build.
 * @returns {Promise<Readiness>}
 * @throws {Error} the factory's own error when a non-optional entry fails.
 */
export async function probeReviewReadiness(codeReview, opts = {}) {
  if (codeReview?.onNoVerdict !== 'block') return { outcome: 'off' };
  const chain = (opts.buildChain ?? buildConfiguredChain)(
    codeReview,
    chainOpts(opts),
  );
  const ctx = { scope: 'story', labels: opts.labels ?? [] };

  const [missing] = skippedDegradations(chain.skipped ?? [], ctx);
  if (missing) return notReady(missing.surface, missing.reason);

  const applicable = chain.inline.filter((entry) => entry.gate(ctx));
  let unchecked = null;
  for (const entry of applicable) {
    if (typeof entry.provider?.preflight !== 'function') continue;
    const auth = await runPreflight(entry);
    if (auth.ok) continue;
    if (!auth.retryable) return notReady(entry.name, auth.reason);
    unchecked ??= { name: entry.name, reason: auth.reason };
  }
  if (unchecked) {
    return {
      outcome: 'indeterminate',
      message:
        `⚠️ review provider "${unchecked.name}" readiness could not be ` +
        `checked (${unchecked.reason}); init continues and the handoff's ` +
        'review decides.',
    };
  }

  const names = applicable.map(labelOf);
  return {
    outcome: 'ready',
    message:
      names.length > 0
        ? `✅ review ready — ${names.join(', ')} will review this Story.`
        : '✅ review ready — no inline review provider applies to this Story.',
  };
}

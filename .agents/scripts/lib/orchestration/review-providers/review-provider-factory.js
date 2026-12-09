/**
 * review-providers/review-provider-factory.js — resolves
 * `codeReview.providers` into a `ChainProvider`. A failing entry throws
 * unless it is `optional`; a skipped one records a `verdict-missing`.
 *
 * @typedef {import('./types.js').ReviewProvider}        ReviewProvider
 * @typedef {import('./types.js').ManualPromptProvider}  ManualPromptProvider
 * @typedef {import('./types.js').Finding}               Finding
 * @typedef {import('./types.js').ReviewInput}           ReviewInput
 * @typedef {import('./types.js').ProviderGate}          ProviderGate
 * @typedef {import('./types.js').ProviderGateContext}   ProviderGateContext
 * @typedef {import('./types.js').InlineChainEntry}      InlineChainEntry
 * @typedef {import('./types.js').PromptChainEntry}      PromptChainEntry
 * @typedef {import('./types.js').ProviderChain}         ProviderChain
 */

import { DEFAULT_REVIEW_PROVIDERS } from '../../config/review-chain-default.js';
import { createCodeReviewProviderForRegistry } from './code-review.js';
import { createCodexProviderForRegistry } from './codex.js';
import { mergeChainDegradations } from './degraded-gates.js';
import { createLlmReviewProviderForStory } from './llm-review-selection.js';
import { createNativeProviderForRegistry } from './native.js';
import { createSecurityReviewProviderForRegistry } from './security-review.js';
import { createUltrareviewProviderForRegistry } from './ultrareview.js';

/**
 * Each constructor takes the entry's `providerOpts[name]`, or nothing.
 *
 * @type {Readonly<Record<string, (opts?: object) => ReviewProvider>>}
 */
const INLINE_PROVIDERS = Object.freeze({
  'code-review': createCodeReviewProviderForRegistry,
  codex: createCodexProviderForRegistry,
  'llm-review': createLlmReviewProviderForStory,
  native: createNativeProviderForRegistry,
  'security-review': createSecurityReviewProviderForRegistry,
});

/**
 * Non-blocking operator suggestions; they run no review.
 *
 * @type {Readonly<Record<string, () => ManualPromptProvider>>}
 */
const PROMPT_PROVIDERS = Object.freeze({
  ultrareview: createUltrareviewProviderForRegistry,
});

/**
 * Gate predicate from a `when` clause (`label` / `labelAny`); absent → always true.
 *
 * @param {{ label?: string, labelAny?: string[] }|undefined} when
 * @returns {ProviderGate}
 */
function buildGate(when) {
  if (!when || typeof when !== 'object') return () => true;
  const singleLabel = typeof when.label === 'string' ? when.label : null;
  const anyLabels = Array.isArray(when.labelAny)
    ? when.labelAny.filter((l) => typeof l === 'string' && l.length > 0)
    : null;
  if (!singleLabel && (!anyLabels || anyLabels.length === 0)) {
    return () => true;
  }
  return (ctx) => {
    const labels = Array.isArray(ctx?.labels) ? ctx.labels : [];
    if (singleLabel && !labels.includes(singleLabel)) return false;
    if (anyLabels && anyLabels.length > 0) {
      const hit = anyLabels.some((l) => labels.includes(l));
      if (!hit) return false;
    }
    return true;
  };
}

/**
 * No declared `scopes` fires on every scope.
 */
function isScopeApplicable(declaredScopes, currentScope) {
  if (!Array.isArray(declaredScopes) || declaredScopes.length === 0) {
    return true;
  }
  return declaredScopes.includes(currentScope);
}

/**
 * Takes the `codeReview` sub-object; unset/empty `providers` falls back to
 * `DEFAULT_REVIEW_PROVIDERS`.
 *
 * @param {{
 *   providers?: Array<object>,
 *   providerConfig?: object,
 * }|null|undefined} codeReviewConfig
 * @param {{
 *   inlineRegistry?: Readonly<Record<string, () => ReviewProvider>>,
 *   promptRegistry?: Readonly<Record<string, () => ManualPromptProvider>>,
 *   registry?: Readonly<Record<string, () => ReviewProvider>>,
 *   providerOpts?: Readonly<Record<string, object>>,
 *   logger?: { info?: Function, warn?: Function },
 * }} [opts] - `providerOpts[name]` is handed to that entry's constructor.
 * @returns {ReviewProvider}
 * @throws {Error} when the configured provider name is not registered.
 */
export function createReviewProvider(codeReviewConfig, opts = {}) {
  return createChainProvider(buildConfiguredChain(codeReviewConfig, opts), {
    logger: opts.logger,
  });
}

/**
 * The chain `createReviewProvider` reviews through, unwrapped; same
 * arguments, same throws.
 *
 * @param {Parameters<typeof createReviewProvider>[0]} codeReviewConfig
 * @param {Parameters<typeof createReviewProvider>[1]} [opts]
 * @returns {ProviderChain}
 */
export function buildConfiguredChain(codeReviewConfig, opts = {}) {
  const entries =
    codeReviewConfig &&
    Array.isArray(codeReviewConfig.providers) &&
    codeReviewConfig.providers.length > 0
      ? codeReviewConfig.providers
      : DEFAULT_REVIEW_PROVIDERS;

  return buildProviderChain(entries, {
    inlineRegistry: opts.inlineRegistry ?? opts.registry ?? INLINE_PROVIDERS,
    promptRegistry: opts.promptRegistry ?? PROMPT_PROVIDERS,
    providerOpts: opts.providerOpts,
    logger: opts.logger,
  });
}

/**
 * @param {Array<object>} entries
 * @param {{
 *   inlineRegistry: Readonly<Record<string, () => ReviewProvider>>,
 *   promptRegistry: Readonly<Record<string, () => ManualPromptProvider>>,
 *   providerOpts?: Readonly<Record<string, object>>,
 *   logger?: { info?: Function, warn?: Function },
 * }} ctx
 * @returns {ProviderChain}
 */
export function buildProviderChain(entries, ctx) {
  /** @type {InlineChainEntry[]} */
  const inline = [];
  /** @type {PromptChainEntry[]} */
  const prompts = [];
  const skipped = [];

  for (const raw of entries) {
    const resolved = resolveChainEntry(raw, ctx);
    if (resolved.skip) {
      skipped.push(resolved.skip);
      continue;
    }
    const { name, gate, manualPrompt, provider } = resolved;
    (manualPrompt ? prompts : inline).push({ name, provider, gate });
  }

  return { inline, prompts, skipped };
}

function entryGate(raw) {
  const scopes = Array.isArray(raw.scopes) ? raw.scopes : undefined;
  const whenGate = buildGate(raw.when);
  return (gctx) => isScopeApplicable(scopes, gctx.scope) && whenGate(gctx);
}

/**
 * Construct one chain entry, or describe why an `optional` one is skipped.
 * Throws on a malformed entry, or an unknown / failing non-optional one.
 */
function resolveChainEntry(
  raw,
  { inlineRegistry, promptRegistry, providerOpts, logger },
) {
  if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string') {
    throw new Error(
      '[ReviewProviderFactory] Chain entry missing required `name` string field.',
    );
  }
  const { name } = raw;
  const optional = raw.optional === true;
  const manualPrompt = raw.manualPrompt === true;
  const gate = entryGate(raw);
  const slot = manualPrompt ? 'manual-prompt' : 'inline';
  const skip = (why) => ({ skip: { name, gate, manualPrompt, why } });

  const registry = manualPrompt ? promptRegistry : inlineRegistry;
  const ctor = registry[name];
  if (!ctor) {
    if (!optional) {
      const supported = Object.keys(registry).sort().join(', ');
      throw new Error(
        `[ReviewProviderFactory] Unknown ${slot} provider "${name}" in codeReview.providers chain. ` +
          `Supported values for this slot: ${supported}.`,
      );
    }
    logger?.warn?.(
      `[ReviewProviderFactory] Unknown ${slot} provider "${name}" in chain; skipping (optional=true).`,
    );
    return skip('not registered');
  }

  try {
    return { name, gate, manualPrompt, provider: ctor(providerOpts?.[name]) };
  } catch (err) {
    if (!optional) throw err;
    logger?.warn?.(
      `[code-review] ${name} unavailable on this host; skipping (optional=true). ${
        err?.message ?? err
      }`,
    );
    return skip(err?.skipReason ?? 'unavailable on this host');
  }
}

/**
 * @param {ReadonlyArray<{ name: string, gate: ProviderGate, manualPrompt: boolean, why: string }>} skipped
 * @param {ProviderGateContext} ctx
 * @returns {Array<object>}
 */
export function skippedDegradations(skipped, ctx) {
  return skipped
    .filter((entry) => !entry.manualPrompt && entry.gate(ctx))
    .map(({ name, why }) => ({
      tool: 'review-provider-factory',
      gate: 'codeReview',
      surface: name,
      kind: 'verdict-missing',
      reason: `optional provider "${name}" skipped: ${why}`,
    }));
}

/** @param {ReviewInput} input @returns {ProviderGateContext} */
const gateContextOf = (input) => ({
  scope: input?.scope,
  labels: /** @type {any} */ (input)?.labels ?? [],
});

/**
 * @param {Finding[]} findings
 * @returns {Finding[]}
 */
function stampProvider(findings, name) {
  return findings.map((f) => ({ ...f, provider: name }));
}

/**
 * Inline findings merge in declaration order, each stamped with its entry's
 * `provider` name for attribution; prompt entries render via
 * `getPromptMessages`.
 *
 * @param {ProviderChain} chain
 * @param {{ logger?: { info?: Function, warn?: Function } }} [opts]
 * @returns {ReviewProvider & {
 *   getPromptMessages: (input: ReviewInput) => Promise<string[]>,
 *   chain: ProviderChain,
 * }}
 */
export function createChainProvider(chain, opts = {}) {
  const logger = opts.logger;
  let skippedRows = [];

  return {
    chain,
    /**
     * @param {ReviewInput} input
     * @returns {Promise<Finding[]>}
     */
    async runReview(input) {
      /** @type {Finding[]} */
      const merged = [];
      const ctx = gateContextOf(input);
      skippedRows = skippedDegradations(chain.skipped ?? [], ctx);
      for (const entry of chain.inline) {
        if (!entry.gate(ctx)) {
          logger?.info?.(
            `[code-review] Skipping inline provider "${entry.name}" (gate=false).`,
          );
          continue;
        }
        const findings = await entry.provider.runReview(input);
        if (!Array.isArray(findings)) {
          throw new TypeError(
            `[code-review] Inline provider "${entry.name}" returned a non-array; expected Finding[].`,
          );
        }
        merged.push(...stampProvider(findings, entry.name));
      }
      return merged;
    },
    /**
     * Called after `runReview`.
     *
     * @returns {Promise<Array<object>>}
     */
    async getDegradations() {
      return [
        ...skippedRows,
        ...(await mergeChainDegradations(chain.inline, logger)),
      ];
    },
    /**
     * @param {ReviewInput} input
     */
    async getPromptMessages(input) {
      const messages = [];
      const ctx = gateContextOf(input);
      for (const entry of chain.prompts) {
        if (!entry.gate(ctx)) {
          logger?.info?.(
            `[code-review] Skipping manual-prompt provider "${entry.name}" (gate=false).`,
          );
          continue;
        }
        try {
          const result = await entry.provider.renderPrompt(input);
          if (result && typeof result.message === 'string') {
            messages.push(result.message);
          }
        } catch (err) {
          // Manual-prompt providers MUST NEVER block the chain.
          logger?.warn?.(
            `[code-review] Manual-prompt provider "${entry.name}" failed; skipping. ${
              err?.message ?? err
            }`,
          );
        }
      }
      return messages;
    },
  };
}

export function listRegisteredProviders() {
  const all = new Set([
    ...Object.keys(INLINE_PROVIDERS),
    ...Object.keys(PROMPT_PROVIDERS),
  ]);
  return [...all].sort();
}

export function listInlineProviders() {
  return Object.keys(INLINE_PROVIDERS).sort();
}

export function listPromptProviders() {
  return Object.keys(PROMPT_PROVIDERS).sort();
}

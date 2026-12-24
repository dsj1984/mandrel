/**
 * Validate a delivery beat's inputs and resolve the per-beat
 * concurrency cap and footprint-guard settings from config.
 */

import {
  getRunners,
  getWorktreeIsolation,
  resolveConfig,
  resolveWorktreeEnabled,
} from '../config-resolver.js';
import { expandIdList } from '../util/parse-id-list.js';

/**
 * Parse a CSV of ids or `A-B` ranges into a deduped set. Rejects any bad
 * token so a typo never silently drops a gate or a held slot.
 *
 * @param {string|undefined} raw
 * @param {string} flag Flag name, for the error message.
 * @returns {{ ids: Set<number>|null, error: string|null }}
 */
export function parseIdCsv(raw, flag) {
  const { ids, error } = expandIdList(raw, { flag });
  return error ? { ids: null, error } : { ids: new Set(ids), error: null };
}

/**
 * Cap when worktree isolation resolves off — a safety floor, so it outranks
 * even an explicit `--concurrency`.
 */
const WORKTREE_DISABLED_CONCURRENCY_CAP = 1;

/**
 * @returns {{ value: number|null, error: string|null }}
 */
export function parseConcurrencyOverride(raw) {
  if (raw == null) {
    return { value: null, error: null };
  }
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num <= 0) {
    return {
      value: null,
      error: `--concurrency must be a positive integer, got "${raw}"`,
    };
  }
  return { value: num, error: null };
}

/**
 * Resolve the per-beat cap and the precedence that produced it. The flag wins
 * over config but never silently: a request above the configured cap is
 * reported, not refused (the configured cap is a default, not a safety
 * limit). The worktree clamp outranks both.
 *
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {object} [opts.config]   Pre-resolved config (test injection).
 * @param {number} [opts.override] Validated `--concurrency`.
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {{
 *   cap: number,
 *   source: 'flag'|'config'|'worktree-clamp',
 *   configuredCap: number,
 *   requestedCap: number|null,
 *   exceedsConfigured: boolean,
 *   note: string,
 * }}
 */
export function resolveCapPrecedence({ cwd, config, override, env } = {}) {
  const resolved = config ?? resolveConfig({ cwd });
  const { deliverRunner } = getRunners(resolved);
  const configuredCap = deliverRunner.concurrencyCap;
  const requested =
    override == null
      ? {
          cap: configuredCap,
          source: 'config',
          configuredCap,
          requestedCap: null,
          exceedsConfigured: false,
          note: `cap ${configuredCap} from delivery.deliverRunner.concurrencyCap (no --concurrency given)`,
        }
      : {
          cap: override,
          source: 'flag',
          configuredCap,
          requestedCap: override,
          exceedsConfigured: override > configuredCap,
          note:
            override > configuredCap
              ? `cap ${override} from --concurrency, which OVERRIDES and EXCEEDS the configured delivery.deliverRunner.concurrencyCap ${configuredCap} — this run is deliberately above the project default`
              : `cap ${override} from --concurrency, which overrides the configured delivery.deliverRunner.concurrencyCap ${configuredCap}`,
        };

  return resolveWorktreeClamp({ requested, config: resolved, env });
}

/**
 * Apply the worktree-isolation floor. Keyed off `resolveWorktreeEnabled` so
 * every route to isolation-off is covered. The config is normalised through
 * `getWorktreeIsolation` first: a raw read of an omitted block is `false` and
 * would clamp as if isolation had been disabled. The clamp record is emitted
 * even when the requested cap was already 1, so sequentiality is attributable.
 *
 * @param {object} args
 * @param {{cap: number, source: string, configuredCap: number, requestedCap: number|null, exceedsConfigured: boolean, note: string}} args.requested
 * @param {object|null} [args.config]
 * @param {NodeJS.ProcessEnv} [args.env]
 * @returns {typeof args.requested}
 */
function resolveWorktreeClamp({ requested, config, env } = {}) {
  const worktreeEnabled = resolveWorktreeEnabled(
    {
      config: { delivery: { worktreeIsolation: getWorktreeIsolation(config) } },
    },
    env ?? process.env,
  );
  if (worktreeEnabled) return requested;

  const from =
    requested.source === 'flag'
      ? '--concurrency'
      : 'delivery.deliverRunner.concurrencyCap';
  return {
    cap: WORKTREE_DISABLED_CONCURRENCY_CAP,
    source: 'worktree-clamp',
    configuredCap: requested.configuredCap,
    requestedCap: requested.cap,
    // The escalation never took effect.
    exceedsConfigured: false,
    note: `cap clamped to ${WORKTREE_DISABLED_CONCURRENCY_CAP} because worktree isolation resolved OFF — requested ${requested.cap} from ${from}. Concurrent dispatch shares one checkout without per-Story worktrees, so two workers would contend for HEAD; this floor outranks an explicit --concurrency.`,
  };
}

/**
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {object} [opts.config]
 * @returns {{ footprintGuard: 'enforce'|'advisory' }}
 */
export function resolveFootprintGuardSettings({ cwd, config } = {}) {
  const resolved = config ?? resolveConfig({ cwd });
  return {
    footprintGuard: getRunners(resolved).deliverRunner.footprintGuard,
  };
}

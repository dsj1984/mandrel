/**
 * Validate stories-wave-tick's flag inputs and resolve the per-beat
 * concurrency cap and footprint-guard settings from config.
 */

import {
  getPaths,
  getRunners,
  getWorktreeIsolation,
  resolveConfig,
  resolveWorktreeEnabled,
} from '../config-resolver.js';
import { expandIdList } from '../util/parse-id-list.js';

const isPositiveInt = (v) => Number.isInteger(v) && v > 0;

/**
 * @param {number[]} dependsOn
 * @param {string} where `DAG entry at index <i> (id=<id>)`
 * @returns {string|null}
 */
function dependsOnError(dependsOn, where) {
  const j = dependsOn.findIndex((dep) => !isPositiveInt(dep));
  return j === -1
    ? null
    : `${where}: dependsOn[${j}] must be a positive integer`;
}

/**
 * @param {unknown} files
 * @returns {boolean}
 */
function isStringArray(files) {
  return Array.isArray(files) && files.every((f) => typeof f === 'string');
}

/**
 * One DAG entry → its node, or the first validation error.
 *
 * @param {unknown} entry
 * @param {number} i
 * @returns {{ node: {id: number, dependsOn: number[], files?: string[]}|null, error: string|null }}
 */
function validateDagEntry(entry, i) {
  const at = `DAG entry at index ${i}`;
  if (!entry || typeof entry !== 'object') {
    return { node: null, error: `${at} must be an object` };
  }
  const { id, dependsOn, files } = entry;
  if (!isPositiveInt(id)) {
    return { node: null, error: `${at} must have a positive integer "id"` };
  }
  const where = `${at} (id=${id})`;
  if (!Array.isArray(dependsOn)) {
    return { node: null, error: `${where} must have a "dependsOn" array` };
  }
  const depError = dependsOnError(dependsOn, where);
  if (depError) return { node: null, error: depError };
  const node = { id, dependsOn: [...dependsOn] };
  if (files === undefined) return { node, error: null };
  if (!isStringArray(files)) {
    return {
      node: null,
      error: `${where}: "files" must be an array of strings`,
    };
  }
  node.files = [...files];
  return { node, error: null };
}

/**
 * Validate the raw DAG array. An optional `files` footprint is forwarded so
 * the overlap guard is active in flag mode too.
 *
 * @param {unknown} raw Parsed JSON value from --dag or --dag-file.
 * @returns {{ nodes: Array<{id: number, dependsOn: number[], files?: string[]}>, error: string|null }}
 */
export function parseDag(raw) {
  if (!Array.isArray(raw)) {
    return { nodes: null, error: 'DAG input must be a JSON array' };
  }
  const nodes = [];
  for (let i = 0; i < raw.length; i++) {
    const { node, error } = validateDagEntry(raw[i], i);
    if (error) return { nodes: null, error };
    nodes.push(node);
  }
  return { nodes, error: null };
}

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
 * @param {string|undefined} raw
 * @returns {{ ids: Set<number>|null, error: string|null }}
 */
export function parseDoneIds(raw) {
  return parseIdCsv(raw, '--done');
}

/**
 * @param {unknown} raw Absent defaults to 0.
 * @returns {{ value: number|null, error: string|null }}
 */
export function parseInFlight(raw) {
  if (raw == null) {
    return { value: 0, error: null };
  }
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    return {
      value: null,
      error: `--in-flight must be a non-negative integer, got "${raw}"`,
    };
  }
  return { value: num, error: null };
}

/**
 * Cap when worktree isolation resolves off — a safety floor, so it outranks
 * even an explicit `--concurrency`.
 */
export const WORKTREE_DISABLED_CONCURRENCY_CAP = 1;

/**
 * @param {unknown} raw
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
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {object} [opts.config] Pre-resolved config (test injection).
 * @param {number} [opts.override] Validated `--concurrency`.
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @returns {number}
 */
export function resolveConcurrencyCap(opts = {}) {
  return resolveCapPrecedence(opts).cap;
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
export function resolveWorktreeClamp({ requested, config, env } = {}) {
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
 * `tempRoot` is the configured one, not a hardcoded `temp/`, so the overlap
 * guard excludes the project's actual scratch root.
 *
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {object} [opts.config]
 * @returns {{ footprintGuard: 'enforce'|'advisory', tempRoot: string }}
 */
export function resolveFootprintGuardSettings({ cwd, config } = {}) {
  const resolved = config ?? resolveConfig({ cwd });
  return {
    footprintGuard: getRunners(resolved).deliverRunner.footprintGuard,
    tempRoot: getPaths(resolved).tempRoot,
  };
}

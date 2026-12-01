/**
 * `delivery.quality` resolver. Every `gates.<tier>` shares `enabled`,
 * `baselinePath`, `tolerance` (`{ kind, value }`) and the
 * component-keyed `floors` / `components` pair (threshold and membership); the resolver flattens them into the legacy bag callers read
 * (scalar `tolerance`, `crap.coveragePath` cross-read from the coverage gate).
 */

import { Logger } from '../Logger.js';
import { COVERAGE_GATE_DEFAULTS } from './gates/coverage.schema.js';
import { resolveListValue } from './shared.js';

export { COVERAGE_GATE_DEFAULTS };

const GATE_SCOPING = Object.freeze({ scope: 'diff', diffRef: 'main' });

/** Commit-subject substring acknowledging a deliberate baseline refresh. */
const BASELINE_REFRESH_TAG = 'baseline-refresh:';

const DEFAULT_CRAP_TOLERANCE = Object.freeze({ kind: 'absolute', value: 0.05 });
const DEFAULT_MI_TOLERANCE = Object.freeze({ kind: 'absolute', value: 0.5 });

/** Injected when a declared gate omits a component key (usually `'*'`). */
const DEFAULT_CRAP_FLOORS = Object.freeze({
  '*': Object.freeze({ max: 30, p95: 20, methodsAbove20: 50 }),
});
/**
 * Keyed on the rollup's `min` axis; a `maintainability` key silently
 * no-ops because the rollup never exposes it.
 */
const DEFAULT_MI_FLOORS = Object.freeze({
  '*': Object.freeze({ min: 70 }),
});

/**
 * `skipWhenUnchanged` (on: gate-neutral) skips capture when nothing under
 * `crap.targetDirs` changed vs `baseRef`. `baselineJoin` (off: it loosens the
 * gate) resolves untouched files from committed baseline rows. The two must
 * stay independent. `baseRef: null` defers to the caller's ref resolution.
 */
const DEFAULT_INCREMENTAL_COVERAGE = Object.freeze({
  skipWhenUnchanged: true,
  baselineJoin: false,
  baseRef: null,
});

export const CRAP_GATE_DEFAULTS = Object.freeze({
  enabled: true,
  baselinePath: 'baselines/crap.json',
  tolerance: DEFAULT_CRAP_TOLERANCE,
  floors: DEFAULT_CRAP_FLOORS,
  targetDirs: Object.freeze(['src']),
  newMethodCeiling: 30,
  requireCoverage: true,
  refreshTag: BASELINE_REFRESH_TAG,
  ignoreGlobs: Object.freeze([]),
  untestableWiringGlobs: Object.freeze([]),
  // Fail-closed floor on the coverage join (over files that have coverage):
  // a broken join is silent, so the updater refuses to persist below it.
  // Healthy runs resolve ~98%; a coordinate mismatch resolves 4–6%.
  minMethodResolutionRate: 0.75,
  incrementalCoverage: DEFAULT_INCREMENTAL_COVERAGE,
  previewScope: 'file',
});

export const MAINTAINABILITY_GATE_DEFAULTS = Object.freeze({
  enabled: true,
  baselinePath: 'baselines/maintainability.json',
  tolerance: DEFAULT_MI_TOLERANCE,
  floors: DEFAULT_MI_FLOORS,
  targetDirs: Object.freeze([]),
  // Same tag as CRAP so one refresh commit acknowledges both gates.
  refreshTag: BASELINE_REFRESH_TAG,
  ignoreGlobs: Object.freeze([]),
  minMethodResolutionRate: 0.75,
});

const CRAP_GATE_KEYS = new Set([
  'enabled',
  'baselinePath',
  'tolerance',
  'floors',
  'components',
  'targetDirs',
  'newMethodCeiling',
  'requireCoverage',
  'ignoreGlobs',
  'untestableWiringGlobs',
  'minMethodResolutionRate',
  'incrementalCoverage',
  'coveragePath',
  'captureScript',
  'previewScope',
]);

const COVERAGE_GATE_KEYS = new Set([
  'enabled',
  'baselinePath',
  'tolerance',
  'floors',
  'components',
  'coveragePath',
  'captureScript',
  'captureScope',
  'timeoutMs',
  'onOverBudget',
  'suiteOfRecord',
  'ciRatchetCheck',
  'nonInputGlobs',
  'captureHandlesConfigChanges',
  'ownFixDeltaMaxFiles',
]);

const MI_GATE_KEYS = new Set([
  'enabled',
  'baselinePath',
  'tolerance',
  'floors',
  'components',
  'targetDirs',
  'ignoreGlobs',
]);

/**
 * @param {{ kind?: string, value?: number } | undefined} tolerance
 * @param {number} fallback
 * @returns {number}
 */
function toleranceScalar(tolerance, fallback) {
  if (
    tolerance &&
    typeof tolerance === 'object' &&
    Number.isFinite(tolerance.value) &&
    tolerance.value >= 0
  ) {
    return tolerance.value;
  }
  return fallback;
}

function warnUnknownKeys(userBlock, knownKeys, blockLabel) {
  for (const key of Object.keys(userBlock)) {
    if (!knownKeys.has(key)) {
      Logger.warn(`[config] Unknown key '${blockLabel}.${key}' — ignoring.`);
    }
  }
}

/**
 * Out-of-range or non-finite falls back: a `NaN` floor would never fire.
 *
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
function resolveResolutionRate(value, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  if (value < 0 || value > 1) return fallback;
  return value;
}

/**
 * @param {{ skipWhenUnchanged?: boolean, baselineJoin?: boolean, baseRef?: string } | undefined} user
 * @param {{ skipWhenUnchanged: boolean, baselineJoin: boolean, baseRef: string | null }} defaults
 * @returns {{ skipWhenUnchanged: boolean, baselineJoin: boolean, baseRef: string | null }}
 */
function resolveIncrementalCoverage(user, defaults) {
  if (user == null || typeof user !== 'object') return { ...defaults };
  const pick = (explicit, fallback) =>
    typeof explicit === 'boolean' ? explicit : fallback;
  return {
    skipWhenUnchanged: pick(user.skipWhenUnchanged, defaults.skipWhenUnchanged),
    baselineJoin: pick(user.baselineJoin, defaults.baselineJoin),
    baseRef:
      typeof user.baseRef === 'string' && user.baseRef.length > 0
        ? user.baseRef
        : defaults.baseRef,
  };
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

/** @param {string} relPath @returns {string} forward-slash form. */
function slashed(relPath) {
  return relPath.replace(/\\/g, '/');
}

const CRAP_CAPTURE_SCRIPT_KEY = 'delivery.quality.gates.crap.captureScript';
const CRAP_COVERAGE_PATH_KEY = 'delivery.quality.gates.crap.coveragePath';

/**
 * The CRAP gate's coverage source. A user `coveragePath` that differs from
 * the coverage gate's is an OWN source with its own capture stamp. Without
 * one the CRAP gate reads the coverage gate's artifact, captured by the
 * coverage gate's `captureScript` — so a `crap.captureScript` there has no
 * artifact to write and is refused rather than silently ignored.
 *
 * @param {{ coveragePath?: unknown, captureScript?: unknown }} userCrap
 * @param {{ coveragePath: string, captureScript: string }} coverageGate
 * @returns {{ coveragePath: string, captureScript: string, ownCoverageSource: boolean }}
 */
function resolveCrapCoverageSource(userCrap, coverageGate) {
  const userPath = nonEmptyString(userCrap?.coveragePath);
  const userScript = nonEmptyString(userCrap?.captureScript);
  const ownCoverageSource =
    userPath !== null &&
    slashed(userPath) !== slashed(coverageGate.coveragePath);
  if (userScript !== null && !ownCoverageSource) {
    throw new Error(
      `[config] ${CRAP_CAPTURE_SCRIPT_KEY} '${userScript}' is set without an own ${CRAP_COVERAGE_PATH_KEY}. A CRAP capture script only writes a CRAP coverage artifact distinct from delivery.quality.gates.coverage.coveragePath — set ${CRAP_COVERAGE_PATH_KEY} to that artifact, or move it to delivery.quality.gates.coverage.captureScript (\`npx mandrel update\` migrates it).`,
    );
  }
  return {
    coveragePath: userPath ?? coverageGate.coveragePath,
    captureScript: userScript ?? coverageGate.captureScript,
    ownCoverageSource,
  };
}

/**
 * @param {object | undefined} userCrap
 * @param {{ coveragePath: string }} coverageGate
 * @returns {object}
 */
export function resolveMaintainabilityCrap(userCrap, coverageGate) {
  const defaults = CRAP_GATE_DEFAULTS;
  const coverage = {
    coveragePath:
      coverageGate?.coveragePath ?? COVERAGE_GATE_DEFAULTS.coveragePath,
    captureScript:
      coverageGate?.captureScript ?? COVERAGE_GATE_DEFAULTS.captureScript,
  };
  const fixed = {
    refreshTag: defaults.refreshTag,
    defaultScope: GATE_SCOPING.scope,
    diffRef: GATE_SCOPING.diffRef,
  };
  if (userCrap == null || typeof userCrap !== 'object') {
    return {
      enabled: defaults.enabled,
      targetDirs: [...defaults.targetDirs],
      newMethodCeiling: defaults.newMethodCeiling,
      coveragePath: coverage.coveragePath,
      captureScript: coverage.captureScript,
      ownCoverageSource: false,
      tolerance: toleranceScalar(
        defaults.tolerance,
        DEFAULT_CRAP_TOLERANCE.value,
      ),
      requireCoverage: defaults.requireCoverage,
      minMethodResolutionRate: defaults.minMethodResolutionRate,
      ignoreGlobs: [...defaults.ignoreGlobs],
      untestableWiringGlobs: [...defaults.untestableWiringGlobs],
      incrementalCoverage: { ...defaults.incrementalCoverage },
      ...fixed,
    };
  }

  warnUnknownKeys(userCrap, CRAP_GATE_KEYS, 'quality.gates.crap');

  return {
    enabled: userCrap.enabled ?? defaults.enabled,
    targetDirs: resolveListValue(defaults.targetDirs, userCrap.targetDirs),
    newMethodCeiling: userCrap.newMethodCeiling ?? defaults.newMethodCeiling,
    previewScope: userCrap.previewScope ?? defaults.previewScope,
    ...resolveCrapCoverageSource(userCrap, coverage),
    tolerance: toleranceScalar(
      userCrap.tolerance,
      toleranceScalar(defaults.tolerance, DEFAULT_CRAP_TOLERANCE.value),
    ),
    requireCoverage: userCrap.requireCoverage ?? defaults.requireCoverage,
    minMethodResolutionRate: resolveResolutionRate(
      userCrap.minMethodResolutionRate,
      defaults.minMethodResolutionRate,
    ),
    ignoreGlobs: listOr(userCrap.ignoreGlobs, defaults.ignoreGlobs),
    untestableWiringGlobs: listOr(
      userCrap.untestableWiringGlobs,
      defaults.untestableWiringGlobs,
    ),
    incrementalCoverage: resolveIncrementalCoverage(
      userCrap.incrementalCoverage,
      defaults.incrementalCoverage,
    ),
    ...fixed,
  };
}

function listOr(value, fallback) {
  return Array.isArray(value) ? value.slice() : [...fallback];
}

function resolveMaintainabilityQuality(userBlock) {
  const defaults = MAINTAINABILITY_GATE_DEFAULTS;
  const fixed = {
    refreshTag: defaults.refreshTag,
    defaultScope: GATE_SCOPING.scope,
    diffRef: GATE_SCOPING.diffRef,
  };
  if (userBlock == null || typeof userBlock !== 'object') {
    return {
      targetDirs: [...defaults.targetDirs],
      ignoreGlobs: [...defaults.ignoreGlobs],
      ...fixed,
    };
  }
  warnUnknownKeys(userBlock, MI_GATE_KEYS, 'quality.gates.maintainability');
  const out = {
    targetDirs: resolveListValue(defaults.targetDirs, userBlock.targetDirs),
    ignoreGlobs: listOr(userBlock.ignoreGlobs, defaults.ignoreGlobs),
    ...fixed,
  };
  if (userBlock.tolerance !== undefined) {
    out.tolerance = toleranceScalar(
      userBlock.tolerance,
      toleranceScalar(defaults.tolerance, DEFAULT_MI_TOLERANCE.value),
    );
  }
  return out;
}

function resolveCoverageGate(raw) {
  const defaults = COVERAGE_GATE_DEFAULTS;
  // An absent or malformed block resolves exactly as an empty one.
  const userBlock = raw != null && typeof raw === 'object' ? raw : {};
  warnUnknownKeys(userBlock, COVERAGE_GATE_KEYS, 'quality.gates.coverage');
  return {
    enabled: userBlock.enabled ?? defaults.enabled,
    baselinePath: userBlock.baselinePath ?? defaults.baselinePath,
    coveragePath: userBlock.coveragePath ?? defaults.coveragePath,
    captureScript:
      nonEmptyString(userBlock.captureScript) ?? defaults.captureScript,
    captureScope: userBlock.captureScope ?? defaults.captureScope,
    tolerance: toleranceScalar(
      userBlock.tolerance,
      toleranceScalar(defaults.tolerance, 0),
    ),
    timeoutMs: userBlock.timeoutMs ?? defaults.timeoutMs,
    onOverBudget: userBlock.onOverBudget ?? defaults.onOverBudget,
    suiteOfRecord: userBlock.suiteOfRecord ?? defaults.suiteOfRecord,
    ciRatchetCheck:
      nonEmptyString(userBlock.ciRatchetCheck) ?? defaults.ciRatchetCheck,
    nonInputGlobs: Array.isArray(userBlock.nonInputGlobs)
      ? userBlock.nonInputGlobs.slice()
      : [...defaults.nonInputGlobs],
    captureHandlesConfigChanges:
      userBlock.captureHandlesConfigChanges ??
      defaults.captureHandlesConfigChanges,
    ownFixDeltaMaxFiles:
      userBlock.ownFixDeltaMaxFiles ?? defaults.ownFixDeltaMaxFiles,
  };
}

/**
 * `cyclomaticFlag` is advisory only (`quality-preview.js`); the ratchet
 * ceiling lives in `lib/cyclomatic-ceiling.js`.
 */
export const CODING_GUARDRAILS = Object.freeze({
  cyclomaticFlag: 8,
  requireSiblingTest: false,
});

/** Only `enabled` is an operator switch. */
const AUTO_REFRESH_DEFAULTS = Object.freeze({
  enabled: true,
  crapJumpCap: 5,
  scope: 'diff',
});

function resolveAutoRefresh(userBlock) {
  return {
    ...AUTO_REFRESH_DEFAULTS,
    enabled:
      typeof userBlock?.enabled === 'boolean'
        ? userBlock.enabled
        : AUTO_REFRESH_DEFAULTS.enabled,
  };
}

/** Flat `baselines.{crap, maintainability}` view over each gate's `baselinePath`. */
function resolveBaselinesFromGates(gates) {
  return {
    crap: {
      path: gates?.crap?.baselinePath ?? CRAP_GATE_DEFAULTS.baselinePath,
    },
    maintainability: {
      path:
        gates?.maintainability?.baselinePath ??
        MAINTAINABILITY_GATE_DEFAULTS.baselinePath,
    },
  };
}

/**
 * Consumer entries win per component key. Returns a fresh object so callers
 * cannot mutate the frozen defaults.
 *
 * @param {object | undefined | null} userFloors
 * @param {object} defaults
 * @returns {object}
 */
function mergeFloorsWithDefaults(userFloors, defaults) {
  const defaultsCopy = {};
  for (const [component, axes] of Object.entries(defaults)) {
    defaultsCopy[component] = { ...axes };
  }
  if (userFloors == null || typeof userFloors !== 'object') {
    return defaultsCopy;
  }
  for (const [component, axes] of Object.entries(userFloors)) {
    if (axes != null && typeof axes === 'object') {
      defaultsCopy[component] = { ...axes };
    }
  }
  return defaultsCopy;
}

const FLOOR_DEFAULTS_BY_KIND = Object.freeze({
  coverage: COVERAGE_GATE_DEFAULTS.floors,
  crap: DEFAULT_CRAP_FLOORS,
  maintainability: DEFAULT_MI_FLOORS,
});

/**
 * Injects default floors into declared gates only; synthesising a block for
 * an undeclared kind would silently enable a gate the consumer never asked for.
 */
function resolveGatesWithFloors(gates) {
  const out = { ...gates };
  for (const [kind, defaults] of Object.entries(FLOOR_DEFAULTS_BY_KIND)) {
    if (!Object.hasOwn(gates, kind)) continue;
    const block = gates[kind];
    if (block == null || typeof block !== 'object') continue;
    out[kind] = {
      ...block,
      floors: mergeFloorsWithDefaults(block.floors, defaults),
    };
  }
  return out;
}

/** Each covered list is always an array; absent or malformed is `[]`. */
function resolveRatchets(userBlock) {
  const list = (value) => (Array.isArray(value) ? value.slice() : []);
  return {
    coveredByLint: list(userBlock?.coveredByLint),
    coveredByCi: list(userBlock?.coveredByCi),
  };
}

/**
 * @param {object|undefined} userQuality
 */
export function resolveQuality(userQuality) {
  const block =
    userQuality && typeof userQuality === 'object' ? userQuality : {};
  const gates =
    block.gates && typeof block.gates === 'object' ? block.gates : {};
  const coverage = resolveCoverageGate(gates.coverage);
  const resolvedGates = resolveGatesWithFloors(gates);
  return {
    maintainability: resolveMaintainabilityQuality(gates.maintainability),
    crap: resolveMaintainabilityCrap(gates.crap, coverage),
    coverage,
    baselines: resolveBaselinesFromGates(gates),
    codingGuardrails: { ...CODING_GUARDRAILS },
    autoRefresh: resolveAutoRefresh(block.autoRefresh),
    ratchets: resolveRatchets(block.ratchets),
    baselineEpsilon: { ...BASELINE_EPSILON },
    gates: resolvedGates,
  };
}

/**
 * The writer folds sub-epsilon row deltas back to the prior bytes so env
 * variance never rewrites a baseline. Each value is in its kind's row unit:
 * bundle-size rows are KB, so 1 means "ignore sub-KB jitter".
 */
const BASELINE_EPSILON = Object.freeze({
  maintainability: 0.5,
  crap: 0.5,
  coverage: 0.1,
  mutation: 0.5,
  'bundle-size': 1,
  duplication: 0.5,
});

/**
 * @param {string} kind
 * @returns {number}
 */
export function getBaselineEpsilon(kind) {
  if (!Object.hasOwn(BASELINE_EPSILON, kind)) {
    throw new Error(`[config] getBaselineEpsilon: unknown kind '${kind}'`);
  }
  return BASELINE_EPSILON[kind];
}

/**
 * @param {object | null | undefined} config
 * @returns {ReturnType<typeof resolveQuality>}
 */
export function getQuality(config) {
  return resolveQuality(config?.delivery?.quality);
}

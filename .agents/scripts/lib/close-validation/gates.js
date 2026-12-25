/** The gate list the handoff runs and the terminal envelope names. */

import { existsSync } from 'node:fs';

import { _internals as baselineReaderInternals } from '../baselines/reader.js';
import {
  getChangedFiles,
  remoteBaseRef,
  resolveCaptureBaseRef,
} from '../changed-files.js';
import { getQuality, resolveQuality } from '../config/quality.js';
import { filterFilesUnderTargets } from '../coverage-capture.js';
import { isCaptureActive } from '../coverage-capture-passes.js';
import { hasNpmScript, readPackageScripts } from '../npm-scripts.js';
import { KNOWN_KINDS } from '../orchestration/check-baselines/phases/parse-args.js';
import {
  buildFormatHint,
  isDefaultFormatCheck,
  resolveFormatWriteCommand,
  resolveGateCommand,
  resolveTestGateArgv,
} from './commands.js';

/**
 * @typedef {Object} Gate
 * @property {string}   name
 * @property {string}   cmd
 * @property {string[]} args
 * @property {string}   [hint] - Remediation shown with a finding.
 * @property {{ baseRef: string }} [changedFileScope]
 * @property {{ reason: string }} [skip] - Pre-decided skip: named, never spawned.
 * @property {Record<string, string>} [env] - Overlay for this gate's child only.
 * @property {boolean} [readsCoverageArtifact] - Not run once coverage is left to CI.
 */

/**
 * Pin the `check-baselines` compare base via `BASELINE_REF`, so drift outside
 * the Story's diff is not a phantom regression. The handoff passes the base
 * commit the branch contains as `baselineRef`: `origin/<baseBranch>`, the
 * fallback, can move to baseline rows the branch lacks. It stays out of the
 * argv, which a stored pass is keyed on. `null` keeps the gate's default ref.
 *
 * @returns {{ BASELINE_REF: string } | null}
 */
function buildBaselinesGateEnv(baseBranch, baselineRef) {
  if (baselineRef) return { BASELINE_REF: baselineRef };
  if (typeof baseBranch !== 'string' || baseBranch.length === 0) return null;
  return { BASELINE_REF: `origin/${baseBranch}` };
}

/**
 * Defaults to `true` (matches `CRAP_GATE_DEFAULTS.enabled`). Not routed
 * through `getQuality()`, which expects the unresolved `gates.crap.*` shape.
 */
export function isCrapGateEnabled(config) {
  if (!config || typeof config !== 'object') return true;
  const enabled = config?.delivery?.quality?.gates?.crap?.enabled;
  return typeof enabled === 'boolean' ? enabled : true;
}

/**
 * Resolves only the two gates capture reads, so a broken sibling gate block
 * is left to the baselines partition's own fail-closed path.
 */
function captureQuality(config) {
  const gates = config?.delivery?.quality?.gates ?? {};
  const { crap, coverage } = gates;
  return resolveQuality({ gates: { crap, coverage } });
}

/**
 * What a suite's over-budget exit (76) means, the capture's or `test`'s.
 *
 * @returns {'block'|'defer-to-ci'}
 */
export function overBudgetPolicy(config) {
  return captureQuality(config).coverage.onOverBudget;
}

/**
 * Is CI the suite of record here? Under it the capture is deferred before
 * anything spawns, and `ciRatchetCheck` names the CI check that ratchets.
 *
 * @returns {{ ci: boolean, ciRatchetCheck: string|null }}
 */
export function suiteOfRecord(config) {
  const { suiteOfRecord: posture, ciRatchetCheck } =
    captureQuality(config).coverage;
  return { ci: posture === 'ci', ciRatchetCheck };
}

/** Shown when a suite gate (the capture or `test`) exits 76 and the policy blocks. */
export const OVER_BUDGET_BLOCK_HINT =
  'The suite declared its slice over this host\'s budget (exit 76) and ran no tests. Run the delivery on a larger host, or — when CI runs the suite with a coverage floor — set `delivery.quality.gates.coverage.onOverBudget: "defer-to-ci"`.';

/**
 * Coverage-capture registers when the coverage or CRAP gate is on AND the
 * primary capture script exists (the coverage gate's `captureScript`, or an
 * own CRAP source's); {@link resolveCreditedDepositor} builds on it.
 *
 * @param {Record<string, string>|null|undefined} scripts - `package.json` scripts.
 */
function isCoverageCaptureActive(config, scripts) {
  const { crap, coverage } = captureQuality(config);
  return isCaptureActive({
    crap,
    coverage,
    scripts,
    hasNpmScriptImpl: hasNpmScript,
  });
}

/**
 * Baselines gate names. `single` is the unsplit fail-closed fallback;
 * `independent` runs at preflight, `coverage` waits for the capture.
 */
export const BASELINES_GATE_NAMES = Object.freeze({
  single: 'check-baselines',
  independent: 'check-baselines-independent',
  coverage: 'check-baselines-coverage',
});

/** Kinds that read the coverage-capture artifact and so must wait for it. */
const COVERAGE_CONSUMING_KINDS = new Set(['coverage', 'crap']);

/** Scans both of its sides itself, so no missing file can skip its check. */
const SCANNED_KIND = 'duplication';

/**
 * Enabled baseline kinds, mirroring `selectEnabledGates` in check-baselines.
 * `null` means unresolvable; callers MUST fall back to the single unsplit gate.
 */
function enabledBaselineKinds(config) {
  try {
    const gates = getQuality(config)?.gates ?? {};
    return KNOWN_KINDS.filter((kind) => {
      const block = gates[kind];
      return block && typeof block === 'object' && block.enabled !== false;
    });
  } catch {
    return null;
  }
}

function baselinesRequiredByConfig(config) {
  return config?.delivery?.quality?.requireBaselines === true;
}

function toKindSet(presentBaselines) {
  if (presentBaselines instanceof Set) return presentBaselines;
  if (Array.isArray(presentBaselines)) return new Set(presentBaselines);
  return new Set();
}

/**
 * Decide whether to register `check-baselines` for the kinds that commit a
 * baseline. Skip (with `reason`) only when
 * kinds are enabled, none has a committed `baselines/<kind>.json`, and
 * baselines are not required — the gate would otherwise fail deterministically.
 * Required-but-absent stays registered with a fix `hint`; no enabled kinds
 * registers (the gate exits a clean empty PASS).
 *
 * @param {{ config?: object, cwd?: string, enabledKinds?: string[]|null, presentBaselines?: string[]|Set<string> }} opts
 *   `enabledKinds: null` (unresolvable) reads as none — the fail-closed path.
 * @returns {{ register: boolean, reason?: string, hint?: string }}
 */
function probeBaselinesGate({
  config,
  cwd,
  enabledKinds,
  presentBaselines,
} = {}) {
  const enabled = (enabledKinds ?? []).filter((k) => k !== SCANNED_KIND);
  if (enabled.length === 0) {
    return { register: true };
  }
  const injected =
    presentBaselines != null ? toKindSet(presentBaselines) : null;
  const present = enabled.filter((kind) =>
    injected
      ? injected.has(kind)
      : existsSync(baselineReaderInternals.resolveBaselinePath(kind, { cwd })),
  );
  if (present.length > 0) return { register: true };
  if (baselinesRequiredByConfig(config)) {
    return {
      register: true,
      hint:
        `Baselines are required (delivery.quality.requireBaselines) but no committed baseline artifact was found for enabled kind(s): ${enabled.join(', ')}. ` +
        'Generate the baseline(s) with the per-kind update script (e.g. `npm run crap:update`, `npm run coverage:update`) and commit them, or unset requireBaselines to skip the gate until baselines exist.',
    };
  }
  return {
    register: false,
    reason:
      `check-baselines skipped — enabled kind(s) ${enabled.join(', ')} have no committed baseline artifact under baselines/ ` +
      'and delivery.quality.requireBaselines is not set. Commit baseline artifacts (or set requireBaselines to enforce them) to activate the gate.',
  };
}

/**
 * The unsplit gate (`null` kinds) scores every kind, coverage ones included.
 *
 * @returns {{ readsCoverageArtifact?: true }}
 */
function coverageReaderFlag(gateKinds) {
  const reads =
    gateKinds === null ||
    gateKinds.some((k) => COVERAGE_CONSUMING_KINDS.has(k));
  return reads ? { readsCoverageArtifact: true } : {};
}

/**
 * Fan one registration decision, `BASELINE_REF` overlay and hint out across
 * the baselines entries, so no entry can miss one. Null/empty `kinds` yields
 * ONE unfiltered `single` entry (fail closed); otherwise the non-empty
 * buckets of the split pair, each pinned to its own `--gate` list. An
 * unregistered decision still leaves the scanned kind its entry.
 *
 * @param {{ decision: { register: boolean, hint?: string }, kinds: string[]|null, env: { BASELINE_REF: string }|null }} args
 * @returns {Gate[]}
 */
function buildBaselinesGateEntries({ decision, kinds: enabled, env }) {
  const kinds = decision.register
    ? enabled
    : enabled.filter((kind) => kind === SCANNED_KIND);
  if (!decision.register && kinds.length === 0) return [];
  const hintFor = (gateKinds) =>
    gateKinds?.join() === SCANNED_KIND || !decision.hint
      ? {}
      : { hint: decision.hint };
  const entry = (name, gateKinds) => ({
    name,
    cmd: 'node',
    args: [
      '.agents/scripts/check-baselines.js',
      ...(gateKinds ? ['--gate', gateKinds.join(',')] : []),
      '--format',
      'text',
    ],
    ...hintFor(gateKinds),
    ...(env ? { env } : {}),
    ...coverageReaderFlag(gateKinds),
  });
  if (!Array.isArray(kinds) || kinds.length === 0) {
    return [entry(BASELINES_GATE_NAMES.single, null)];
  }
  const independentKinds = kinds.filter(
    (k) => !COVERAGE_CONSUMING_KINDS.has(k),
  );
  const coverageKinds = kinds.filter((k) => COVERAGE_CONSUMING_KINDS.has(k));
  return [
    ...(independentKinds.length > 0
      ? [entry(BASELINES_GATE_NAMES.independent, independentKinds)]
      : []),
    ...(coverageKinds.length > 0
      ? [entry(BASELINES_GATE_NAMES.coverage, coverageKinds)]
      : []),
  ];
}

/**
 * The pre-decided skip an explicit `project.commands.<key>: null` registers.
 *
 * @param {{ disabled: boolean }} command
 * @returns {{ skip?: { reason: string } }}
 */
function disabledSkip(command, gateName) {
  return command.disabled ? { skip: { reason: `${gateName}-disabled` } } : {};
}

/**
 * Will coverage-capture take its incremental skip (no changed file under
 * `crap.targetDirs`)? If so the change would otherwise have no test run at all.
 * Every uncertainty resolves to `false`: a wrong `false` costs one redundant
 * capture, a wrong `true` runs the suite twice. The ref comes from the
 * capture's own resolver, so the prediction and the capture score one set.
 *
 * @param {{
 *   config?: object,
 *   cwd?: string,
 *   baseBranch?: string,
 *   getChangedFilesImpl?: typeof getChangedFiles,
 *   resolveBaseRefImpl?: typeof resolveCaptureBaseRef,
 * }} opts
 */
function predictsIncrementalCaptureSkip({
  config,
  cwd,
  baseBranch,
  getChangedFilesImpl = getChangedFiles,
  resolveBaseRefImpl = resolveCaptureBaseRef,
}) {
  if (typeof cwd !== 'string' || cwd.length === 0) return false;
  const { crap } = getQuality(config);
  if (crap?.incrementalCoverage?.skipWhenUnchanged !== true) return false;
  try {
    const { ref } = resolveBaseRefImpl({ crap, ref: null, baseBranch, cwd });
    const changed = getChangedFilesImpl({ ref, cwd });
    // Non-array is "unknown", which `filterFilesUnderTargets` would flatten to
    // `[]` and misread as a skip.
    if (!Array.isArray(changed)) return false;
    return filterFilesUnderTargets(changed, crap.targetDirs).length === 0;
  } catch {
    return false;
  }
}

function depositorShape(active, skipBranch) {
  const depositor = active && !skipBranch ? 'coverage-capture' : 'test';
  return { depositor, skipBranch };
}

/**
 * The credited-run depositor: a predicted incremental skip runs no suite, so
 * it is never the depositor.
 * `skipBranch` tells that `test` depositor apart from an inactive capture's.
 *
 * @param {{
 *   config?: object,
 *   scripts?: Record<string, string>|null,
 *   cwd?: string,
 *   baseBranch?: string,
 *   getChangedFilesImpl?: typeof getChangedFiles,
 *   resolveBaseRefImpl?: typeof resolveCaptureBaseRef,
 * }} opts
 * @returns {{ depositor: 'coverage-capture'|'test', skipBranch: boolean }}
 */
export function resolveCreditedDepositor({
  config,
  scripts,
  cwd,
  baseBranch,
  getChangedFilesImpl,
  resolveBaseRefImpl,
}) {
  const active = isCoverageCaptureActive(config, scripts);
  const skipBranch =
    active &&
    predictsIncrementalCaptureSkip({
      config,
      cwd,
      baseBranch,
      ...(getChangedFilesImpl ? { getChangedFilesImpl } : {}),
      resolveBaseRefImpl,
    });
  return depositorShape(active, skipBranch);
}

const COVERAGE_CAPTURE_ARGS = Object.freeze([
  '.agents/scripts/coverage-capture.js',
]);

export const QUALITY_PREVIEW_CRAP_GATE = 'quality-preview-crap';

/**
 * Replays the `pre-push` quality preview behind coverage-capture, so a CRAP
 * breach fails the handoff, not the push. Registered exactly when the capture is.
 *
 * @param {{ coverageCaptureActive: boolean, baseBranch?: string }} opts
 * @returns {Gate[]}
 */
function buildQualityPreviewGateEntries({ coverageCaptureActive, baseBranch }) {
  if (!coverageCaptureActive) return [];
  return [
    {
      name: QUALITY_PREVIEW_CRAP_GATE,
      cmd: 'node',
      args: [
        '.agents/scripts/quality-preview.js',
        '--only',
        'crap',
        '--changed-since',
        remoteBaseRef(baseBranch || 'main'),
      ],
      readsCoverageArtifact: true,
    },
  ];
}

/**
 * The one suite gate that runs here: `test`, unless the capture runs it. A
 * predicted incremental skip names the capture as skipped and brings `test`
 * back.
 *
 * @param {{ captureActive: boolean, skipBranch: boolean, config?: object }} opts
 * @returns {{ test: Gate[], capture: Gate[] }}
 */
function suiteGates({ captureActive, skipBranch, config }) {
  const test = { name: 'test', ...resolveTestGateArgv(config) };
  if (!captureActive) return { test: [test], capture: [] };
  const capture = {
    name: 'coverage-capture',
    cmd: 'node',
    args: [...COVERAGE_CAPTURE_ARGS],
  };
  if (!skipBranch) return { test: [], capture: [capture] };
  const skip = { reason: 'incremental-no-crap-changes' };
  return { test: [test], capture: [{ ...capture, skip }] };
}

/** @returns {Gate} a `project.commands.*` gate; an explicit `null` skips it. */
function commandGate(name, command) {
  return {
    name,
    cmd: command.cmd,
    args: command.args,
    ...disabledSkip(command, name),
  };
}

function formatGate(config, baseBranch) {
  const command = resolveGateCommand(config, 'formatCheck');
  const changedFileScope =
    isDefaultFormatCheck(command.raw) && baseBranch
      ? { changedFileScope: { baseRef: baseBranch } }
      : {};
  return {
    ...commandGate('format', command),
    hint: buildFormatHint(resolveFormatWriteCommand(config)),
    ...changedFileScope,
  };
}

/**
 * Build the gate list: typecheck, lint, [test], format, [coverage-capture,
 * quality-preview-crap], check-baselines. Coverage-capture registers only when
 * the coverage or CRAP gate is enabled AND its capture script
 * (`gates.coverage.captureScript`) exists.
 *
 * @param {{ config?: object, baseBranch?: string, baselineRef?: string, cwd?: string, packageScripts?: Record<string, string>, presentBaselines?: string[]|Set<string>, log?: (message: string) => void, getChangedFilesImpl?: typeof getChangedFiles, resolveBaseRefImpl?: typeof resolveCaptureBaseRef }} [opts]
 *   `cwd` is where the `package.json` and baseline-presence probes read;
 *   `packageScripts` / `presentBaselines` inject those probes (tests).
 * @returns {Gate[]}
 */
export function buildDefaultGates({
  config,
  baseBranch,
  baselineRef,
  cwd,
  packageScripts,
  presentBaselines,
  log,
  getChangedFilesImpl,
  resolveBaseRefImpl,
} = {}) {
  const scripts = packageScripts ?? readPackageScripts(cwd);
  const captureActive = isCoverageCaptureActive(config, scripts);
  const { skipBranch } = resolveCreditedDepositor({
    config,
    scripts,
    cwd,
    baseBranch,
    getChangedFilesImpl,
    resolveBaseRefImpl,
  });
  const suite = suiteGates({ captureActive, skipBranch, config });
  const kinds = enabledBaselineKinds(config);
  const decision = probeBaselinesGate({
    config,
    cwd,
    enabledKinds: kinds,
    presentBaselines,
  });
  if (!decision.register) log?.(decision.reason);
  return [
    commandGate('typecheck', resolveGateCommand(config, 'typecheck')),
    commandGate('lint', resolveGateCommand(config, 'lint')),
    ...suite.test,
    formatGate(config, baseBranch),
    ...suite.capture,
    ...buildQualityPreviewGateEntries({
      coverageCaptureActive: captureActive,
      baseBranch,
    }),
    ...buildBaselinesGateEntries({
      decision,
      kinds,
      env: buildBaselinesGateEnv(baseBranch, baselineRef),
    }),
  ];
}

/**
 * Gates that are read-only against the working tree and share no ports, so
 * they may run concurrently.
 */
const INDEPENDENT_GATE_NAMES = new Set([
  'lint',
  'format',
  'typecheck',
  BASELINES_GATE_NAMES.independent,
]);

export function isIndependentGate(name) {
  return INDEPENDENT_GATE_NAMES.has(name);
}

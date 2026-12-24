/** Full-scope (default) capture path for `coverage-capture.js`. */

import { resolveChangedFilesRef } from './changed-files.js';
import { COVERAGE_CAPTURE_DEFAULTS } from './config/gates/coverage.schema.js';
import {
  anyChangedUnderTargets,
  captureAndStamp,
  describeFreshness,
  resolveChangedSet,
} from './coverage-capture.js';
import {
  probeCaptureFreshness,
  skipWhenFresh,
  snapshotCapturedTree,
} from './coverage-capture-delta.js';

/**
 * True when no changed file is under `crap.targetDirs`. A bad ref must not
 * relax the gate, so it answers false.
 */
function noCrapFilesChanged({ crap, args, getChangedFilesImpl, logger }) {
  const changed = resolveChangedSet({
    getChangedFilesImpl,
    ref: resolveChangedFilesRef({ crap, ref: args.ref }),
    cwd: args.cwd,
    logger,
    fallback: 'freshness check',
  })?.changed;
  return Boolean(changed) && !anyChangedUnderTargets(changed, crap.targetDirs);
}

/**
 * The config key and the flag each ask for the skip. `baselineJoin` must not:
 * it loosens the gate, while the skip only saves a run.
 */
function wantsUnchangedSkip({ crap, args }) {
  return (
    args.skipWhenNoCrapFiles === true ||
    crap.incrementalCoverage?.skipWhenUnchanged === true
  );
}

function skipNoCrapFiles({ crap, args, getChangedFilesImpl, logger }) {
  if (!wantsUnchangedSkip({ crap, args })) return false;
  if (!noCrapFilesChanged({ crap, args, getChangedFilesImpl, logger })) {
    return false;
  }
  logger.info(
    `[coverage-capture] No changed files under [${crap.targetDirs.join(', ')}] — skipping capture.`,
  );
  return true;
}

function announceCapture({ crap, verdict, logger }) {
  const script = crap.captureScript ?? COVERAGE_CAPTURE_DEFAULTS.captureScript;
  const state = describeFreshness(verdict.freshness, crap.targetDirs);
  logger.info(
    `[coverage-capture] Coverage at ${crap.coveragePath} is ${state}; running the ${script} capture script… ${verdict.detail}`,
  );
}

/**
 * Optional no-CRAP-files skip, freshness probe, then capture and stamp. The
 * changed-file set decides whether to capture, never what runs.
 *
 * @param {{
 *   crap: object,
 *   coverage: object,
 *   args: { skipWhenNoCrapFiles: boolean, ref: string | null, cwd: string },
 *   getChangedFilesImpl: Function,
 *   isCoverageFreshImpl: Function,
 *   runCaptureImpl: Function,
 *   computeContentDigestImpl: Function,
 *   writeCaptureStampImpl: Function,
 *   readHeadCommitImpl?: Function,
 *   logger: { info: Function, warn: Function, error: Function },
 * }} opts
 */
export async function runFullScopeCapture(opts) {
  const { crap, args, logger } = opts;
  if (skipNoCrapFiles(opts)) return 0;

  const verdict = probeCaptureFreshness({ ...opts, cwd: args.cwd });
  if (skipWhenFresh({ verdict, crap, cwd: args.cwd, logger })) return 0;
  announceCapture({ crap, verdict, logger });
  return captureAndStamp({
    ...opts,
    tree: snapshotCapturedTree({ ...opts, cwd: args.cwd }),
    probe: verdict.probe,
    cwd: args.cwd,
  });
}

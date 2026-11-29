/** Incremental-mode capture path for `coverage-capture.js`. */
import { resolveChangedFilesRef } from './changed-files.js';
import { captureAndStamp, resolveChangedSet } from './coverage-capture.js';
import {
  probeCaptureFreshness,
  skipWhenFresh,
  snapshotCapturedTree,
} from './coverage-capture-delta.js';

/**
 * The changed-file set; `null` when incremental mode is off, or (warned)
 * when the ref cannot be resolved.
 *
 * @returns {{ changed: string[] } | null}
 */
function readChanged({ crap, getChangedFilesImpl, ref, args, logger }) {
  if (crap.incrementalCoverage?.skipWhenUnchanged !== true) return null;
  return resolveChangedSet({
    getChangedFilesImpl,
    ref,
    cwd: args.cwd,
    logger,
    label: 'incremental mode: ',
    fallback: 'full-scope capture',
  });
}

/** The changed files under `targetDirs`; `null` (logged) when there are none. */
function scopeOrSkip({
  changed,
  crap,
  ref,
  filterFilesUnderTargetsImpl,
  logger,
}) {
  const scopedFiles = filterFilesUnderTargetsImpl(changed, crap.targetDirs);
  if (scopedFiles.length > 0) return scopedFiles;
  logger.info(
    `[coverage-capture] Incremental mode: no changed files under [${crap.targetDirs.join(', ')}] vs ${ref} — skipping capture.`,
  );
  return null;
}

function announceCapture({ scopedFiles, crap, detail, logger }) {
  logger.info(
    `[coverage-capture] Incremental mode: ${scopedFiles.length} changed file(s) under [${crap.targetDirs.join(', ')}] — capturing… ${detail}`,
  );
}

/**
 * Under `skipWhenUnchanged`: the changed-file set decides whether to capture,
 * never what runs (a capture is always the full suite). Must not read
 * `baselineJoin` — that loosens the gate, while the skip is a pure saving.
 * Returns `null` to fall through to full scope, including when the ref
 * cannot be resolved (never silently relax the gate).
 *
 * @param {{
 *   crap: object,
 *   coverage: object,
 *   args: { ref: string | null, cwd: string },
 *   getChangedFilesImpl: Function,
 *   filterFilesUnderTargetsImpl: Function,
 *   isCoverageFreshImpl: Function,
 *   runCaptureImpl: Function,
 *   computeContentDigestImpl: Function,
 *   writeCaptureStampImpl: Function,
 *   readHeadCommitImpl?: Function,
 *   logger: { info: Function, warn: Function, error: Function },
 * }} opts
 * @returns {Promise<number | null>}
 */
export async function tryIncrementalCapture(opts) {
  const { crap, args, getChangedFilesImpl, logger } = opts;
  const ref = resolveChangedFilesRef({ crap, ref: args.ref });
  const read = readChanged({ crap, getChangedFilesImpl, ref, args, logger });
  if (read === null) return null;

  const scopedFiles = scopeOrSkip({ ...opts, changed: read.changed, ref });
  if (scopedFiles === null) return 0;

  const verdict = probeCaptureFreshness({
    ...opts,
    cwd: args.cwd,
    requireScope: 'incremental',
  });
  const note = ' (incremental)';
  if (skipWhenFresh({ verdict, crap, cwd: args.cwd, logger, note })) return 0;
  announceCapture({ scopedFiles, crap, detail: verdict.detail, logger });
  return captureAndStamp({
    ...opts,
    tree: snapshotCapturedTree({ ...opts, cwd: args.cwd }),
    probe: verdict.probe,
    cwd: args.cwd,
    stampFields: { scope: 'incremental', files: scopedFiles, ref },
  });
}

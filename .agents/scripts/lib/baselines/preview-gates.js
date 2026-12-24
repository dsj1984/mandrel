/**
 * The `quality-preview` runner: scan, compare, and return
 * `{ exitCode, envelope }` (1 = regression or floor break). No friction
 * signals and no `process.exit`.
 */

import path from 'node:path';
import { resolvePreviewScope } from '../changed-files.js';
import { getBaselines, getQuality, resolveConfig } from '../config-resolver.js';
import { KERNEL_VERSION, resolveEscomplexVersion } from '../crap-utils.js';
import { computeCrapPreviewScan } from './crap-preview-scan.js';
import {
  AHEAD_BASELINE_DIAGNOSTIC,
  aheadStampOf,
  assertBaselineCompatible,
  INCOMPATIBLE_BASELINE_DIAGNOSTIC,
  loadCrapBaseline,
  suppressVerdicts,
} from './kinds/crap.js';
import { peekFile } from './reader.js';

/**
 * Build the zero-row CRAP envelope the preview returns when it has nothing to
 * compare against — no baseline, or the gate disabled.
 *
 * @param {{scope: string, diffRef: string|null}} scopeInfo
 */
function emptyCrapEnvelope({ scope, diffRef }) {
  return {
    kernelVersion: KERNEL_VERSION,
    escomplexVersion: resolveEscomplexVersion(),
    summary: {
      total: 0,
      regressions: 0,
      newViolations: 0,
      drifted: 0,
      incomparable: 0,
      provenanceMismatched: 0,
      unscorable: 0,
      removed: 0,
      skippedNoCoverage: 0,
      scope,
      diffRef,
    },
    violations: [],
  };
}

/**
 * The skips decided before the schema-validated load: a disabled gate, or a
 * baseline stamped ahead of this code (whose layout may be newer too).
 */
function crapPreviewSkip({ crap, baselinePath, scope, diffRef }) {
  const empty = emptyCrapEnvelope({ scope, diffRef });
  if (crap.enabled === false) return { exitCode: 0, envelope: empty };
  return aheadSkip(aheadStampOf(peekFile(baselinePath)), empty);
}

function aheadSkip(ahead, empty) {
  if (!ahead) return null;
  const diagnostic = {
    name: AHEAD_BASELINE_DIAGNOSTIC,
    message: ahead.message,
  };
  return { exitCode: 0, envelope: suppressVerdicts(empty, diagnostic) };
}

export async function runCrapPreview({
  cwd = process.cwd(),
  changedSinceRef = null,
  staged = false,
  coverageArtifact = null,
  crapFloor = false,
} = {}) {
  const { scopeSet, scope, diffRef } = resolvePreviewScope({
    staged,
    changedSinceRef,
    cwd,
  });
  const config = resolveConfig({ cwd });
  const baselinePath = path.resolve(cwd, getBaselines(config).crap.path);
  const crap = getQuality(config).crap;
  const skipped = crapPreviewSkip({ crap, baselinePath, scope, diffRef });
  if (skipped) return skipped;
  const baseline = loadCrapBaseline({ baselinePath, epicRef: null });
  if (!baseline) {
    return { exitCode: 0, envelope: emptyCrapEnvelope({ scope, diffRef }) };
  }

  // An incompatible baseline yields no meaningful verdict. Fail open:
  // `check-baselines` still gates the merge.
  const incompatible = assertBaselineCompatible(baseline, {
    cwd,
    targetDirs: crap.targetDirs,
    captureScript: crap.captureScript,
  });
  if (incompatible) {
    return {
      exitCode: 0,
      envelope: suppressVerdicts(emptyCrapEnvelope({ scope, diffRef }), {
        name: INCOMPATIBLE_BASELINE_DIAGNOSTIC,
        message: incompatible,
      }),
    };
  }

  return computeCrapPreviewScan({
    crap,
    cwd,
    scopeSet,
    scope,
    diffRef,
    baseline,
    baseBranch: config?.project?.baseBranch,
    coverageArtifact,
    crapFloor,
  });
}

/**
 * Per-kind check-baselines pipeline: load → floor → compare → tolerance →
 * acknowledgment → report.
 */

import { groupRows, resolveComponents } from '../../../baselines/components.js';
import { scanCheckout } from '../../../baselines/duplication-two-sided.js';
import {
  checkBaselineAhead,
  checkBaselineSemantics,
  checkKernelVersion,
  currentKernelVersion,
  getKindModule,
} from '../../../baselines/kernel.js';
import * as reader from '../../../baselines/reader.js';
import { isIgnoredByGlobs } from '../../../maintainability-utils.js';
import {
  applyTolerance,
  demoteAll,
  evaluateCompare,
  runCompareStage,
} from './compare.js';
import { applyFloors, flattenBreaches } from './floors.js';
import { applyRefreshAcknowledgment } from './refresh-ack.js';

/**
 * The floor rollup, derived from the rows (the committed file carries none).
 * `ignoreGlobs` rows are dropped first in case a baseline was poisoned by some
 * route other than generation, which already drops them; an ignored file
 * could otherwise breach a global floor.
 *
 * @param {{ kind: string, baseline: { rows?: object[] }, ignoreGlobs?: string[], cwd?: string }} args
 */
function floorRollupOf({ kind, baseline, ignoreGlobs, components, cwd }) {
  const mod = getKindModule(kind);
  const rows = Array.isArray(baseline?.rows) ? baseline.rows : [];
  const filterIgnored =
    mod.keyField === 'path' &&
    Array.isArray(ignoreGlobs) &&
    ignoreGlobs.length > 0;
  const kept = filterIgnored
    ? rows.filter((row) => {
        const p = row?.path;
        return typeof p !== 'string' || !isIgnoredByGlobs(p, ignoreGlobs, cwd);
      })
    : rows;
  return withComponentRollups(mod, kept, components);
}

/**
 * `*` stays the kind's own whole-repo rollup; each configured component adds
 * the same aggregate over the rows its globs match, keyed on the kind's
 * `keyField`. A component matching no rows is omitted — there is nothing to
 * hold to a floor.
 *
 * @param {{ keyField: string, rollup: (rows: object[]) => Record<string, object> }} mod
 * @param {Record<string, string[]> | undefined} components
 * @returns {Record<string, object>}
 */
function withComponentRollups(mod, rows, components) {
  const out = mod.rollup(rows);
  const buckets = groupRows(
    rows,
    resolveComponents({ components }),
    mod.keyField,
  );
  for (const [name, matched] of Object.entries(buckets)) {
    if (name === '*' || matched.length === 0) continue;
    out[name] = mod.rollup(matched)['*'];
  }
  return out;
}

function aheadSkipOf(kind, cwd, configPath) {
  const ahead = checkBaselineAhead(
    kind,
    reader.peek(kind, { cwd, configPath }),
  );
  return ahead ? { reason: 'ahead', ...ahead } : null;
}

function loadHeadBaseline({ kind, gateBlock, cwd, configPath }) {
  // Duplication commits no rows: its head side is a scan of the checkout.
  if (kind === 'duplication') {
    const kernelVersion = currentKernelVersion(kind);
    return { baseline: { rows: scanCheckout(gateBlock, cwd), kernelVersion } };
  }
  // Before the schema-validated load: a newer layout must not read as a
  // schema error.
  const skipped = aheadSkipOf(kind, cwd, configPath);
  return skipped ? { skipped } : loadValidated(kind, cwd, configPath);
}

function loadValidated(kind, cwd, configPath) {
  try {
    return { baseline: reader.load(kind, { cwd, configPath }) };
  } catch (err) {
    const message = err?.message ?? String(err);
    const tag = /schema validation failed/i.test(message) ? 'schema' : 'read';
    return { schemaError: { tag, message } };
  }
}

function buildGateReport({
  kind,
  gateBlock,
  baseline,
  findings,
  breaches,
  compareOutput,
  cmp,
  ack,
}) {
  const kernel = checkKernelVersion(kind, baseline.kernelVersion);
  return {
    kind,
    enabled: true,
    kernelMatch: kernel.match,
    kernelCurrent: kernel.current,
    kernelBaseline: baseline.kernelVersion,
    tolerance: gateBlock.tolerance ?? null,
    floors: gateBlock.floors ?? {},
    components: findings,
    breachCount: breaches.length,
    breaches,
    regressions: compareOutput.regressions,
    improvements: compareOutput.improvements,
    unchanged: compareOutput.unchanged,
    additions: compareOutput.additions ?? [],
    regressionCount: compareOutput.regressions.length,
    baseRef: cmp.baseRef ?? null,
    // Without this a compare arm that never ran looks identical to a clean run.
    baseRead: cmp.baseRead === true,
    acknowledged: ack.acknowledged,
    // Acknowledgment can be partial; name which regressions it cleared.
    acknowledgedKeys: ack.acknowledgedKeys,
  };
}

export async function evaluateKind({
  kind,
  gateBlock,
  scope,
  cwd,
  configPath,
  env = process.env,
}) {
  const headLoad = loadHeadBaseline({ kind, gateBlock, cwd, configPath });
  // A schema error or a skip.
  if (!headLoad.baseline) return { kind, ...headLoad };
  const baseline = headLoad.baseline;
  // Rows from superseded scoring semantics pass schema but are incomparable;
  // fail closed.
  const semanticsError = checkBaselineSemantics(kind, baseline, {
    ...gateBlock,
    cwd,
  });
  if (semanticsError) {
    return {
      kind,
      schemaError: { tag: 'semantics', message: semanticsError },
    };
  }
  return judgeRows({ kind, gateBlock, baseline, scope, cwd, env });
}

/**
 * Floors over every row of `baseline`, then its rows against the base:
 * compare → tolerance → acknowledgment. `selectCompared` narrows which rows
 * meet the base; floors always see them all.
 *
 * @param {{ kind: string, gateBlock: object,
 *   baseline: { rows: object[], kernelVersion?: string },
 *   scope: { mode: string, ref: string | null }, cwd?: string, env?: object,
 *   selectCompared?: (rows: object[]) => object[] }} args
 */
export async function judgeRows({
  kind,
  gateBlock,
  baseline,
  scope,
  cwd,
  env = process.env,
  selectCompared = (rows) => rows,
}) {
  const floorRollup = floorRollupOf({
    kind,
    baseline,
    ignoreGlobs: gateBlock.ignoreGlobs,
    components: gateBlock.components,
    cwd,
  });
  const findings = applyFloors(kind, floorRollup, gateBlock.floors ?? {});
  const breaches = flattenBreaches(findings);
  const cmp = await evaluateCompare({
    kind,
    gateBlock,
    scope,
    cwd,
    headRows: baseline.rows,
  });
  const compared = cmp.baseRead
    ? { ...baseline, rows: selectCompared(baseline.rows) }
    : baseline;
  const rawCompare = runCompareStage(compared, cmp);
  const toleratedCompare = applyTolerance(
    rawCompare,
    gateBlock.tolerance ?? null,
    cmp.kindModule,
  );
  const judged = cmp.onlyDeletes
    ? demoteAll(toleratedCompare)
    : toleratedCompare;
  const ack = applyRefreshAcknowledgment(kind, judged, {
    gateBlock,
    cmp,
    cwd,
    env,
    headBaseline: baseline,
  });
  return buildGateReport({
    kind,
    gateBlock,
    baseline,
    findings,
    breaches,
    compareOutput: ack.compareOutput,
    cmp,
    ack,
  });
}

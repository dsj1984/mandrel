#!/usr/bin/env node
/**
 * quality-preview.js — per-file CRAP delta preview; exits non-zero on any
 * violation. The pre-commit hook passes only `--staged`. During a merge,
 * `--staged` reads the index against `MERGE_HEAD` so a base-sync commit is
 * scored for the branch's own work, not everything the base landed.
 */

import path from 'node:path';
import process from 'node:process';
import { runCrapPreview } from './lib/baselines/preview-gates.js';
import { resolveMergeHead } from './lib/changed-files.js';
import { runAsCli } from './lib/cli-utils.js';
import { CODING_GUARDRAILS } from './lib/config/quality.js';
import { loadCoverage } from './lib/coverage-utils.js';

const USAGE = {
  invocation:
    'node .agents/scripts/quality-preview.js [--staged | --changed-since <ref>] [--only crap] [--coverage-artifact <path>] [--crap-floor] [--json]',
  summary:
    'Preview the per-file CRAP deltas for the change set, and exit non-zero on any threshold violation.',
  flags: [
    [
      '--staged',
      'Score the git index only (the pre-commit-hook scope). During a merge the index is read against MERGE_HEAD.',
    ],
    [
      '--changed-since <ref>',
      'Score the diff against <ref> (default: HEAD). Last occurrence wins.',
    ],
    [
      '--only crap',
      'Accepted for callers that still pass it: CRAP is all the preview scores.',
    ],
    [
      '--coverage-artifact <path>',
      'Score against this coverage-final.json (e.g. a CI artifact) instead of the configured one, without checking its capture stamp. Read-only; exit 2 when it cannot be loaded.',
    ],
    [
      '--crap-floor',
      'With no fresh coverage artifact, score at full coverage (CRAP = complexity) and report only the violations no test can clear, one `[crap-floor]` diagnostic each. Inert when the artifact is fresh.',
    ],
    ['--json', 'Emit the CRAP envelope plus the per-file table as JSON.'],
  ],
};

const DEFAULT_CYCLOMATIC_FLAG = CODING_GUARDRAILS.cyclomaticFlag;

/**
 * `--changed-since <ref>` (bare flag → `HEAD`, absent → `null`). Last
 * occurrence wins so `npm run <alias> -- --changed-since <base>` overrides a
 * flag baked into the npm script.
 */
export function parseChangedSinceArg(argv) {
  let resolved = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--changed-since') continue;
    const next = argv[i + 1];
    resolved = next && !next.startsWith('--') ? next : 'HEAD';
  }
  return resolved;
}

export function parseJsonFlag(argv) {
  return argv.includes('--json');
}

/**
 * `--staged` scores only index paths and takes precedence over
 * `--changed-since`.
 */
export function parseStagedFlag(argv) {
  return argv.includes('--staged');
}

/** `--crap-floor`: with stale coverage, judge at full coverage. */
function parseCrapFloorFlag(argv) {
  return argv.includes('--crap-floor');
}

/** `--only <name>` (last occurrence wins); `null` when absent. */
function parseOnlyArg(argv) {
  const at = argv.lastIndexOf('--only');
  return at === -1 ? null : (argv[at + 1] ?? '');
}

/** `--coverage-artifact` (last wins): `null` absent, `''` bare, else `{ given, path }`. */
function parseCoverageArtifactArg(argv, cwd) {
  const at = argv.lastIndexOf('--coverage-artifact');
  if (at === -1) return null;
  const given = argv[at + 1];
  if (!given || given.startsWith('--')) return '';
  return { given, path: path.resolve(cwd, given) };
}

function usageError({ only, artifact }) {
  if (only === 'mi') {
    return 'the maintainability preview was retired; CRAP is all the preview scores. Remove `--only mi` from the caller.';
  }
  if (only !== null && only !== 'crap') {
    return `--only takes crap (got "${only}").`;
  }
  if (artifact === '') return '--coverage-artifact needs a path.';
  if (artifact && !loadCoverage(artifact.path)) {
    return `--coverage-artifact ${artifact.given} is missing or not a coverage JSON object.`;
  }
  return null;
}

function coverageArtifactField(artifact) {
  return artifact ? { coverageArtifact: artifact.path } : {};
}

function withArtifactLine(scopeLine, artifact) {
  if (!artifact) return scopeLine;
  return `${scopeLine.trimEnd()}\ncoverage=${artifact.given} (named artifact; capture stamp not checked)\n\n`;
}

function resolveRef(argv, staged) {
  return staged ? null : (parseChangedSinceArg(argv) ?? 'HEAD');
}

function gateArgs({ argv, cwd, staged, ref, artifact }) {
  return {
    cwd,
    staged,
    changedSinceRef: ref,
    coverageArtifact: artifact?.path ?? null,
    crapFloor: parseCrapFloorFlag(argv),
  };
}

function normalizeFlag(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : DEFAULT_CYCLOMATIC_FLAG;
}

/**
 * @param {{ worstCrapDelta: number, newOverCeilingMethods: number }} row
 * @param {{ crap?: number, ceiling?: number, baseline?: number, cyclomatic?: number, kind?: string }} v
 */
function foldCrapViolation(row, v, flag) {
  const crap = Number(v.crap ?? 0);
  const isNew = v.kind === 'new';
  const against = Number((isNew ? v.ceiling : v.baseline) ?? 0);
  const delta = crap - against;
  if (Number.isFinite(delta) && delta > row.worstCrapDelta) {
    row.worstCrapDelta = delta;
  }
  if (!isNew) return;
  const cyclomatic = Number(v.cyclomatic ?? 0);
  if (Number.isFinite(cyclomatic) && cyclomatic > flag) {
    row.newOverCeilingMethods += 1;
  }
}

/**
 * Fold the CRAP envelope into per-file rows: `worstCrapDelta` (vs baseline, or
 * vs ceiling for new methods) and `newOverCeilingMethods` (new methods with
 * cyclomatic above the flag).
 *
 * @param {{ violations?: Array<{
 *   file: string,
 *   crap: number,
 *   baseline: number | null,
 *   ceiling: number,
 *   cyclomatic: number,
 *   kind: 'new' | 'regression' | 'drifted-regression' | string,
 * }>} | null} crapEnvelope
 * @param {{ cyclomaticFlag?: number }} [opts]
 * @returns {{
 *   rows: Array<{
 *     file: string,
 *     worstCrapDelta: number,
 *     newOverCeilingMethods: number,
 *   }>,
 *   totals: { crapViolations: number },
 *   cyclomaticFlag: number,
 * }}
 */
export function foldEnvelope(
  crapEnvelope,
  { cyclomaticFlag = DEFAULT_CYCLOMATIC_FLAG } = {},
) {
  const flag = normalizeFlag(cyclomaticFlag);
  /** @type {Map<string, { worstCrapDelta: number, newOverCeilingMethods: number }>} */
  const byFile = new Map();
  for (const v of crapEnvelope?.violations ?? []) {
    if (!v?.file) continue;
    if (!byFile.has(v.file)) {
      byFile.set(v.file, { worstCrapDelta: 0, newOverCeilingMethods: 0 });
    }
    foldCrapViolation(byFile.get(v.file), v, flag);
  }

  const rows = Array.from(byFile.entries())
    .map(([file, agg]) => ({ file, ...agg }))
    .sort((a, b) => a.file.localeCompare(b.file));

  return {
    rows,
    totals: {
      crapViolations:
        (crapEnvelope?.summary?.regressions ?? 0) +
        (crapEnvelope?.summary?.newViolations ?? 0),
    },
    cyclomaticFlag: flag,
    // Advisories ride along but never the exit code.
    advisories: advisoriesOf(crapEnvelope),
  };
}

/**
 * @param {{ cyclomaticAdvisories?: unknown } | null | undefined} crapEnvelope
 * @returns {Array<{ file: string, method: string, startLine: number, cyclomatic: number }>}
 */
function advisoriesOf(crapEnvelope) {
  const list = crapEnvelope?.cyclomaticAdvisories;
  return Array.isArray(list) ? list : [];
}

/**
 * @param {Array<object>} advisories
 * @param {{ write: (s: string) => void }} stdout
 */
function writeAdvisories(advisories, stdout) {
  const block = renderAdvisories(advisories);
  if (block) stdout.write(`\n${block}\n`);
}

/**
 * @param {Array<{ file: string, method: string, startLine: number, cyclomatic: number }>} advisories
 */
export function renderAdvisories(advisories) {
  const list = Array.isArray(advisories) ? advisories : [];
  if (list.length === 0) return null;
  return [
    `Advisory — ${list.length} method(s) at cyclomatic 12 or above (reported, not a verdict; check-cyclomatic.js owns the ratchet):`,
    ...list.map(
      (a) => `  - ${a.file}:${a.startLine} ${a.method} (c=${a.cyclomatic})`,
    ),
  ].join('\n');
}

/**
 * Gate diagnostics (emitted instead of verdicts when none would be
 * meaningful). Surfaced verbatim: the gate exits 0, so silence reads as clean.
 *
 * @param {{ diagnostics?: Array<{name: string, message: string}> } | null | undefined} envelope
 */
export function renderDiagnostics(envelope) {
  const lines = (envelope?.diagnostics ?? []).map(
    (d) => `[${d.name}] ${d.message}`,
  );
  return lines.length === 0 ? null : lines.join('\n');
}

/**
 * 1 on any gate failure or violation (a gate failure counts even with no rows);
 * advisories never affect it.
 *
 * @param {{ rows: Array<unknown>, totals: { crapViolations: number } }} merged
 */
export function computeExitCode(merged, crapExit) {
  if (crapExit !== 0) return 1;
  if (merged.rows.length > 0) return 1;
  if (merged.totals.crapViolations > 0) return 1;
  return 0;
}

/**
 * Placeholder row on a clean diff keeps the "no drift" signal visible.
 *
 * @param {Array<{ file: string, worstCrapDelta: number, newOverCeilingMethods: number }>} rows
 */
function tableBodyLines(rows) {
  if (rows.length === 0) return ['| _(no per-file regressions)_ | — | — |'];
  return rows.map(
    (row) =>
      `| ${row.file} | +${row.worstCrapDelta.toFixed(2)} | ${row.newOverCeilingMethods} |`,
  );
}

/**
 * @param {{ rows: Array<{ file: string, worstCrapDelta: number, newOverCeilingMethods: number }>, totals: { crapViolations: number }, cyclomaticFlag?: number }} merged
 */
export function renderTable(merged) {
  const flag = normalizeFlag(merged?.cyclomaticFlag);
  const header = [
    'file',
    'worst CRAP delta',
    `new-method count over c=${flag}`,
  ];
  return [
    `| ${header.join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...tableBodyLines(merged.rows),
    '',
    `Totals: CRAP violations=${merged.totals.crapViolations}`,
  ].join('\n');
}

/**
 * A thrown runner degrades to the `{ exitCode: 1, envelope: null }` shape.
 *
 * @param {(args: object) => Promise<{exitCode: number, envelope: object|null}>} runner
 * @param {{cwd: string, staged: boolean, changedSinceRef: string|null, coverageArtifact: string|null}} args
 * @param {{ write: (s: string) => void }} stderr
 * @returns {Promise<{exitCode: number, envelope: object|null}>}
 */
function runGateSafely(runner, args, stderr) {
  return runner(args).catch((err) => {
    stderr.write(
      `[quality:preview] CRAP runner failed: ${err?.message ?? err}\n`,
    );
    return { exitCode: 1, envelope: null };
  });
}

/**
 * Scope header; names a `MERGE_HEAD` re-base so the narrowed row count reads as
 * deliberate. Merge state is probed here, not read off an envelope's `diffRef`
 * (which every scope kind populates).
 *
 * @param {{ staged: boolean, ref: string|null, cwd: string }} args
 */
function stagedScopeLine({ staged, ref, cwd }) {
  if (!staged) return `scope=diff ref=${ref}\n\n`;
  const mergeHead = resolveMergeHead({ cwd });
  if (!mergeHead) return 'scope=staged (git diff --cached)\n\n';
  return (
    `scope=staged (git diff --cached ${mergeHead.slice(0, 12)}) — merge in ` +
    "progress: scored against MERGE_HEAD, not HEAD, so the base branch's " +
    'incoming files are excluded\n\n'
  );
}

/**
 * @param {{
 *   json: boolean,
 *   only: string|null,
 *   artifact: { given: string, path: string } | null,
 *   staged: boolean,
 *   ref: string|null,
 *   cwd: string,
 *   crapResult: {exitCode: number, envelope: object|null},
 *   merged: ReturnType<typeof foldEnvelope>,
 *   stdout: { write: (s: string) => void },
 *   stderr: { write: (s: string) => void },
 * }} args
 */
function emitReport({
  json,
  only,
  artifact,
  staged,
  ref,
  cwd,
  crapResult,
  merged,
  stdout,
  stderr,
}) {
  const crapExit = crapResult.exitCode;
  if (json) {
    stdout.write(
      `${JSON.stringify(
        {
          ref: staged ? null : ref,
          staged,
          ...(only ? { only } : {}),
          ...coverageArtifactField(artifact),
          crap: { exit: crapExit, envelope: crapResult.envelope },
          merged,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  stdout.write('\n--- quality:preview ---\n');
  stdout.write(
    withArtifactLine(stagedScopeLine({ staged, ref, cwd }), artifact),
  );
  stdout.write(`${renderTable(merged)}\n`);
  writeAdvisories(merged.advisories, stdout);
  const diagnostics = renderDiagnostics(crapResult.envelope);
  if (diagnostics) stdout.write(`\n${diagnostics}\n`);
  if (crapExit !== 0) {
    stderr.write(`\n[quality:preview] gate exit: crap=${crapExit}\n`);
  }
}

/**
 * @param {{
 *   argv?: string[],
 *   cwd?: string,
 *   stdout?: { write: (s: string) => void },
 *   stderr?: { write: (s: string) => void },
 *   runCrap?: typeof runCrapPreview,
 * }} [opts]
 * @returns {Promise<{ exitCode: number, merged: ReturnType<typeof foldEnvelope> }>}
 */
export async function runCli({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  runCrap = runCrapPreview,
} = {}) {
  const json = parseJsonFlag(argv);
  const staged = parseStagedFlag(argv);
  const ref = resolveRef(argv, staged);
  const only = parseOnlyArg(argv);
  const artifact = parseCoverageArtifactArg(argv, cwd);
  const refusal = usageError({ only, artifact });
  if (refusal) {
    stderr.write(`[quality:preview] ${refusal}\n`);
    return { exitCode: 2, merged: foldEnvelope(null) };
  }

  const crapResult = await runGateSafely(
    runCrap,
    gateArgs({ argv, cwd, staged, ref, artifact }),
    stderr,
  );
  const merged = foldEnvelope(crapResult.envelope);

  emitReport({
    json,
    only,
    artifact,
    staged,
    ref,
    cwd,
    crapResult,
    merged,
    stdout,
    stderr,
  });

  return {
    exitCode: computeExitCode(merged, crapResult.exitCode),
    merged,
  };
}

runAsCli(import.meta.url, async () => (await runCli()).exitCode, {
  source: 'quality:preview',
  propagateExitCode: true,
  usage: USAGE,
});

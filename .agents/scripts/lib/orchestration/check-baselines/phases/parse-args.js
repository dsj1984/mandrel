import { parseStandardCliArgs } from '../../../cli/standard-args.js';

export const KNOWN_KINDS = Object.freeze([
  'coverage',
  'crap',
  'mutation',
  'bundle-size',
  'duplication',
]);

export const DEFAULT_BASELINE_PATHS = Object.freeze({
  coverage: 'baselines/coverage.json',
  crap: 'baselines/crap.json',
  mutation: 'baselines/mutation.json',
  'bundle-size': 'baselines/bundle-size.json',
});

/** A gate's configured `baselinePath`, else the kind's default, else `null`. */
export function resolveBaselinePath(kind, gateBlock) {
  const configured =
    typeof gateBlock?.baselinePath === 'string' && gateBlock.baselinePath.length
      ? gateBlock.baselinePath
      : null;
  return configured ?? DEFAULT_BASELINE_PATHS[kind] ?? null;
}

export const HELP_TEXT = `Usage: check-baselines.js [--config <path>] [--gate <kind>[,<kind>]] [--format json|text] [--no-friction] [--story <id>] [--epic <id>]

Unified baseline dispatcher. Per-kind pipeline (schema → floor → compare →
tolerance) over every configured gate, with centralised friction emission and
aggregated exit codes.

Env vars:
  BASELINE_REF=<ref>     The base to compare with, used as given. Default: the
                         merge base of HEAD and origin/<project.baseBranch>,
                         or of the local branch when there is no such remote
                         ref. A base that does not resolve exits 3.
  BASELINE_SCOPE=full    Check floors only; compare with no base.

  <KIND>_REFRESH=1       One-shot acknowledge for a deliberate baseline
                         refresh of that kind: demotes its head-vs-base
                         regressions to "unchanged" for this run only. Floors
                         are STILL enforced, so a genuine breach is still
                         caught. The kind name is upper-snaked, e.g.
                         COVERAGE_REFRESH, CRAP_REFRESH, DUPLICATION_REFRESH,
                         BUNDLE_SIZE_REFRESH.
                         Never persisted — the next run without the flag
                         re-enforces the ratchet at full strength.

                         Equivalent commit-tagged trigger: a commit in the
                         compared range whose subject contains
                         'baseline-refresh:' AND whose
                         diff touches that kind's baseline file. One-shot by
                         construction — once merged the refreshed baseline is
                         the new base and the tag leaves the range.

                         A commit whose message body holds a line-anchored
                         'Baseline-refresh: <kind>[, <kind>]' line also
                         acknowledges the kinds it names. Close writes that
                         line into the PR body, so a squash commit built from
                         the body (GitHub's PR_BODY squash message) keeps the
                         acknowledgment. With COMMIT_MESSAGES or blank squash
                         messages, put the tag in the PR title instead.

                         Duplication has no baseline file: this run scans the
                         checkout and the merge base with jscpd 5. Its body
                         line needs no other change, and accepts the rises
                         present at that commit; a tagged subject does not.

                         Use these when replacing a diff-scope baseline with a
                         full-scope measurement: the resulting row deltas are
                         arithmetic, not behavioural.

Exit codes:
  0  every enabled gate passes
  1  any floor breach
  2  any schema validation error
  3  config resolution error, or a base ref the checkout does not have
  4  any head-vs-base regression beyond the gate's tolerance
`;

export function helpReport() {
  return {
    schemaVersion: '1',
    help: true,
    knownKinds: [...KNOWN_KINDS],
  };
}

/** Accept both `--gate a,b` and repeated `--gate a --gate b`. */
function flattenGateTokens(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const parts = [];
  for (const token of raw) {
    if (typeof token !== 'string') continue;
    for (const segment of token.split(',')) {
      const trimmed = segment.trim();
      if (trimmed.length > 0) parts.push(trimmed);
    }
  }
  return parts.length === 0 ? null : parts;
}

/** Out-of-band ratchet kinds this dispatcher never evaluates, and their checkers. */
const RATCHET_CHECKERS = Object.freeze({
  'arch-cycles': 'check-arch-cycles.js',
  'context-budget': 'check-context-budget.js',
  cyclomatic: 'check-cyclomatic.js',
  'dead-exports': 'check-dead-exports.js',
  'dead-exports-production': 'check-dead-exports.js --production',
});

const RETIRED_GATE =
  'the maintainability gate was retired; cyclomatic, CRAP, duplication and coverage still gate. Remove `--gate maintainability` from the caller.';

/** Reject a retired or mistyped kind rather than silently evaluating nothing. */
function assertKnownKinds(gates) {
  if (gates?.includes('maintainability')) throw new Error(RETIRED_GATE);
  const unknown = (gates ?? []).filter((k) => !KNOWN_KINDS.includes(k));
  if (unknown.length === 0) return;
  const checkers = Object.entries(RATCHET_CHECKERS)
    .map(([kind, cmd]) => `${kind} (node .agents/scripts/${cmd})`)
    .join(', ');
  throw new Error(
    `unknown --gate kind "${unknown.join(', ')}"; valid kinds: ${KNOWN_KINDS.join(', ')}. ` +
      `Ratchet kinds run via their own checker: ${checkers}.`,
  );
}

/**
 * @param {string[]} argv  process.argv.slice(2)
 * @returns {{
 *   configPath: string | null,
 *   gates: string[] | null,
 *   format: 'json' | 'text',
 *   friction: boolean,
 *   storyId: number | null,
 *   epicId: number | null,
 *   help?: boolean,
 * }}
 */
export function parseArgs(argv) {
  // The shared parser has no help flag and accepts any `--format` string.
  const helpRequested = argv.some((t) => t === '--help' || t === '-h');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--format') continue;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) continue;
    if (v !== 'json' && v !== 'text') {
      throw new Error(`--format expects "json" or "text"; got "${v}"`);
    }
  }

  let parsed;
  try {
    parsed = parseStandardCliArgs({
      argv: argv.filter((t) => t !== '--help' && t !== '-h'),
      extras: {
        config: { type: 'string', alias: 'configPath' },
        gate: { type: 'string-multi' },
        format: { type: 'string', default: 'json' },
        'no-friction': { type: 'boolean' },
      },
    });
  } catch (err) {
    if (err && err.code === 'UNKNOWN_FLAG') {
      throw new Error(`unknown flag "--${err.flag}"`);
    }
    throw err;
  }

  const { values } = parsed;
  const gates = flattenGateTokens(values.gate);
  assertKnownKinds(gates);
  const out = {
    configPath: values.configPath ?? null,
    gates,
    format: values.format ?? 'json',
    friction: !values.noFriction,
    storyId: values.storyId,
    epicId: values.epicId,
  };
  if (helpRequested) out.help = true;
  return out;
}

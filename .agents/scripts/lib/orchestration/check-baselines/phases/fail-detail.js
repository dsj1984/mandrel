/**
 * The lines a FAIL kind prints under its status: the diff-scoped remedy and
 * the surviving regression rows. Never a full-scope or reanchor command.
 */

const MAX_REGRESSION_LINES = 20;
const SCRIPTS = 'node .agents/scripts';
const CAPTURE = `${SCRIPTS}/coverage-capture.js`;

/** Diff-scoped updaters; each re-scores a fresh capture. */
const UPDATERS = Object.freeze({
  coverage: 'update-coverage-baseline.js',
  crap: 'update-crap-baseline.js',
});

function remedyCommand(g) {
  if (g.kind === 'mutation') {
    return "re-running the project's own mutation run (Mandrel ships no updater)";
  }
  if (g.kind === 'bundle-size') {
    return `\`${SCRIPTS}/update-bundle-size-baseline.js\``;
  }
  const updater = UPDATERS[g.kind];
  if (!updater) return null;
  const scope = g.baseRef ? ` --diff-scope ${g.baseRef}` : '';
  return `\`${CAPTURE}\` then \`${SCRIPTS}/${updater}${scope}\``;
}

function formatRemedyLine(g) {
  if (g.kind === 'duplication') {
    return [
      '    ↳ remedy: share the copied code; a deliberate rise takes a `Baseline-refresh: duplication` line in a commit body',
    ];
  }
  const cmd = remedyCommand(g);
  if (!cmd) return [];
  return [
    `    ↳ remedy: fix the named rows, re-score with ${cmd}, commit; a deliberate rise commits as \`baseline-refresh:\``,
  ];
}

const fmt = (n) => String(Number(n.toFixed(2)));

/** `<field> <base> → <head>` per numeric field that moved; `(new)` without a base. */
export function formatRegressionLine({
  key,
  head,
  base,
  renamedFrom,
  newFile,
}) {
  if (head?.partners) return formatCloneLine({ key, head, base, renamedFrom });
  const numeric = Object.entries(head ?? {}).filter(
    ([, v]) => typeof v === 'number',
  );
  if (!base) {
    const fields = numeric.map(([f, v]) => `${f} ${fmt(v)}`).join(', ');
    return `    · ${key}: (new) → ${fields}`;
  }
  const moved = numeric
    .filter(([f, v]) => typeof base[f] === 'number' && base[f] !== v)
    .map(([f, v]) => `${f} ${fmt(base[f])} → ${fmt(v)}`);
  return `    · ${regressionLabel(key, renamedFrom, newFile)}: ${moved.join(', ')}`;
}

/** A scanned duplication row: its lines, and the files it shares them with. */
function formatCloneLine({ key, head, base, renamedFrom }) {
  const partners = head.partners.join(', ') || 'itself';
  return `    · ${regressionLabel(key, renamedFrom)}: duplicatedLines ${base.duplicatedLines} → ${head.duplicatedLines}, shared with ${partners}`;
}

function regressionLabel(key, renamedFrom, newFile) {
  if (renamedFrom) return `${key} (renamed from ${renamedFrom})`;
  return newFile ? `${key} (new, under the minimum)` : key;
}

function formatRegressionLines(g) {
  if (!Array.isArray(g.regressions)) return [];
  const lines = g.regressions
    .slice(0, MAX_REGRESSION_LINES)
    .map(formatRegressionLine);
  const more = g.regressions.length - MAX_REGRESSION_LINES;
  if (more > 0) {
    lines.push(
      `    · … and ${more} more — ${SCRIPTS}/check-baselines.js --gate ${g.kind} --format json`,
    );
  }
  return lines;
}

/**
 * A FAIL kind's lines: remedy first (a capped quote keeps it), then the
 * floor violations, then the surviving regression rows.
 */
export function formatFailDetail(g, violations) {
  return [...formatRemedyLine(g), ...violations, ...formatRegressionLines(g)];
}

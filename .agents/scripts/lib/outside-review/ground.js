/**
 * Grounding: this script, never the model, decides which findings survive.
 * Evidence is kept only when the cited text is found in a tracked file, and
 * the line it carries afterwards is the line found here.
 */

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function lineCount(text) {
  if (text.length === 0) return 0;
  const breaks = text.split('\n').length;
  return text.endsWith('\n') ? breaks - 1 : breaks;
}

/** 1-based line of the first whitespace-normalised match, or `null`. */
function findLine(text, needle) {
  const tokens = needle.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;
  const match = new RegExp(tokens.map(escapeRegExp).join('\\s+')).exec(text);
  return match ? text.slice(0, match.index).split('\n').length : null;
}

function groundCited(entry, text) {
  let line = null;
  for (const key of ['symbol', 'quote']) {
    if (!entry[key]) continue;
    line = findLine(text, entry[key]);
    if (line === null) {
      return { reason: `${key} not found in ${entry.path}` };
    }
  }
  return { path: entry.path, line };
}

/**
 * @param {{ path: string, symbol?: string, quote?: string, line?: number }} entry
 * @param {Map<string, string>} files tracked path → text
 * @returns {{ path: string, line: number|null }|{ reason: string }}
 */
function groundEvidence(entry, files) {
  const text = files.get(entry.path);
  if (text === undefined)
    return { reason: `${entry.path} is not a tracked file` };
  if (entry.symbol || entry.quote) return groundCited(entry, text);
  if (entry.line === undefined) return { path: entry.path, line: null };
  return entry.line >= 1 && entry.line <= lineCount(text)
    ? { path: entry.path, line: entry.line }
    : { reason: `line ${entry.line} is past the end of ${entry.path}` };
}

/** The only fields a kept finding takes from the model's reply. */
const MODEL_FIELDS = Object.freeze([
  'title',
  'dimension',
  'severity',
  'currentState',
  'recommendation',
  'acceptanceSignal',
]);

const modelFields = (finding) =>
  Object.fromEntries(MODEL_FIELDS.map((key) => [key, finding[key]]));

/**
 * Ids (`F1`…) follow the model's order and are assigned before anything is
 * dropped, so a verdicts file can name them. A kept finding is built from
 * `MODEL_FIELDS` alone, so a reply cannot set a field this script owns.
 *
 * @param {{ findings: object[], files: Map<string, string>,
 *   sentInFull: Set<string>, stamp?: object }} args `stamp` holds the
 *   caller's own fields for every kept finding, such as who raised it.
 * @returns {{ kept: object[], dropped: Array<{ id: string, title: string, reason: string }> }}
 *   A kept finding's `evidence` holds only grounded `{ path, line }` entries;
 *   `verified` is `source` when every one of those paths was sent in full.
 */
export function groundFindings({ findings, files, sentInFull, stamp = {} }) {
  const kept = [];
  const dropped = [];
  for (const [index, finding] of findings.entries()) {
    const id = `F${index + 1}`;
    const results = finding.evidence.map((entry) =>
      groundEvidence(entry, files),
    );
    const evidence = results.filter((result) => !result.reason);
    if (evidence.length === 0) {
      const reason =
        results.map((result) => result.reason).join('; ') ||
        'no evidence given';
      dropped.push({
        id,
        title: finding.title,
        reason: `ungrounded: ${reason}`,
      });
      continue;
    }
    kept.push({
      ...modelFields(finding),
      ...stamp,
      id,
      evidence,
      verified: evidence.every((e) => sentInFull.has(e.path))
        ? 'source'
        : 'skeleton-only',
    });
  }
  return { kept, dropped };
}

/**
 * Drops the findings the challenger marked stylistic and records on the rest
 * that they survived.
 *
 * @param {{ kept: object[], dropped: object[] }} grounded
 * @param {Array<{ id: string, stylistic: boolean }>} verdicts
 */
export function applyChallenge(grounded, verdicts) {
  const stylistic = new Set(
    verdicts
      .filter((verdict) => verdict.stylistic)
      .map((verdict) => verdict.id),
  );
  const kept = [];
  const dropped = [...grounded.dropped];
  for (const finding of grounded.kept) {
    if (stylistic.has(finding.id)) {
      dropped.push({
        id: finding.id,
        title: finding.title,
        reason: 'challenge: a stylistic preference',
      });
    } else kept.push({ ...finding, survivedChallenge: true });
  }
  return { kept, dropped };
}

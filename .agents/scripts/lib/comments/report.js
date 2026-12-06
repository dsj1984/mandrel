// What the run found: the summary, the Excuse report in the audit
// finding-block shape, the ADR candidates, and the per-area delivery plan.

const MAX_AREA_FILES = 200;
const SAMPLES_PER_CATEGORY = 5;
const SEVERITIES = ['Critical', 'High', 'Medium', 'Low'];

const oneLine = (text) => text.replace(/\s+/g, ' ').replace(/`/g, "'").trim();

/**
 * Per-category counts and a few samples of each.
 * @param {object[]} records
 * @param {Map<string, object>} verdicts
 */
export function summarize(records, verdicts) {
  const counts = {};
  const samples = {};
  for (const record of records) {
    const verdict = verdicts.get(record.id);
    const key = verdict
      ? `${verdict.category}/${verdict.action}`
      : (record.preclass ?? 'no-verdict');
    counts[key] = (counts[key] ?? 0) + 1;
    samples[key] ??= [];
    const list = samples[key];
    if (verdict && list.length < SAMPLES_PER_CATEGORY) {
      list.push({
        id: record.id,
        location: `${record.file}:${record.line}`,
        text: oneLine(record.text).slice(0, 200),
        reason: verdict.reason,
      });
    }
  }
  return { total: records.length, counts, samples };
}

/**
 * Comments of one category, joined to their verdicts.
 * @param {object[]} records
 * @param {Map<string, object>} verdicts
 * @param {(verdict: object) => boolean} match
 */
export function findingsOf(records, verdicts, match) {
  return records
    .filter((r) => verdicts.has(r.id) && match(verdicts.get(r.id)))
    .map((r) => {
      const { category, reason, excuse, decision } = verdicts.get(r.id);
      return {
        id: r.id,
        location: `${r.file}:${r.line}`,
        text: r.text,
        category,
        reason,
        ...(excuse && { excuse }),
        ...(decision && { decision }),
      };
    });
}

function findingBlock(group, members) {
  const [primary] = members;
  const file = primary.location.replace(/:\d+$/, '');
  const quoted = members
    .map((m) => `\`${m.location}\` — "${oneLine(m.text)}"`)
    .join('; ');
  return [
    `### \`${file}\` — ${oneLine(group.title)}`,
    '',
    '- **Dimension:** Excuse',
    `- **Severity:** ${group.severity}`,
    `- **Location:** \`${primary.location}\``,
    `- **Current State:** ${oneLine(group.rootCause)} Comments admitting it: ${quoted}.`,
    `- **Recommendation & Rationale:** ${oneLine(group.recommendation)}`,
    `- **Acceptance signal:** ${oneLine(group.acceptance)}`,
    '',
  ].join('\n');
}

const GROUP_TEXT = [
  'group',
  'title',
  'rootCause',
  'recommendation',
  'acceptance',
];

function shapeProblems(group) {
  const name = group?.group ?? '(unnamed group)';
  const problems = GROUP_TEXT.filter(
    (field) => typeof group?.[field] !== 'string' || group[field] === '',
  ).map((field) => `${name}: ${field} is required`);
  if (!SEVERITIES.includes(group?.severity)) {
    problems.push(`${name}: severity must be one of ${SEVERITIES}`);
  }
  if (!Array.isArray(group?.ids) || group.ids.length === 0) {
    problems.push(`${name}: ids must list at least one Excuse`);
  }
  return problems;
}

function groupProblems(groups, excuseIds) {
  const problems = [];
  const grouped = new Set();
  for (const group of groups) {
    problems.push(...shapeProblems(group));
    for (const id of Array.isArray(group?.ids) ? group.ids : []) {
      if (!excuseIds.has(id))
        problems.push(`${group.group}: ${id} is no Excuse`);
      if (grouped.has(id)) problems.push(`${id}: in more than one group`);
      grouped.add(id);
    }
  }
  const ungrouped = [...excuseIds].filter((id) => !grouped.has(id));
  return { problems, ungrouped };
}

/**
 * The Excuse report `/audit-to-stories` reads: one finding per root-cause
 * group, highest severity first.
 *
 * @param {Array<{ group: string, title: string, severity: string, rootCause: string, recommendation: string, acceptance: string, ids: string[] }>} groups
 * @param {ReturnType<typeof findingsOf>} excuses
 * @returns {{ markdown: string | null, problems: string[], ungrouped: string[] }}
 */
export function renderExcuseReport(groups, excuses) {
  const byId = new Map(excuses.map((e) => [e.id, e]));
  const { problems, ungrouped } = groupProblems(groups, new Set(byId.keys()));
  if (problems.length > 0) return { markdown: null, problems, ungrouped };
  const ordered = [...groups].sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
  );
  const tally = SEVERITIES.map(
    (s) => `${s} ${ordered.filter((g) => g.severity === s).length}`,
  ).join(' / ');
  const markdown = [
    '# Code comment audit — Excuse findings',
    '',
    '## Executive Summary',
    '',
    `${excuses.length - ungrouped.length} comments admit a shortcut the code takes, in ${ordered.length} root-cause groups. Each finding is the defect, not the comment.`,
    '',
    `Self-cross-check: kept ${ordered.length} / dropped 0.`,
    '',
    `Severity tally: ${tally}`,
    '',
    '## Detailed Findings',
    '',
    ...ordered.map((g) =>
      findingBlock(
        g,
        g.ids.map((id) => byId.get(id)),
      ),
    ),
  ].join('\n');
  return { markdown, problems, ungrouped };
}

function chunk(label, files, max) {
  const areas = [];
  for (let i = 0; i < files.length; i += max) {
    const suffix = i === 0 ? '' : `#${i / max + 1}`;
    areas.push({ area: `${label}${suffix}`, files: files.slice(i, i + max) });
  }
  return areas;
}

function split(prefix, files, max) {
  if (files.length <= max) return [{ area: prefix || '.', files }];
  const direct = [];
  const dirs = new Map();
  for (const file of files) {
    const rest = file.slice(prefix ? prefix.length + 1 : 0);
    const slash = rest.indexOf('/');
    if (slash === -1) {
      direct.push(file);
      continue;
    }
    const dir = prefix
      ? `${prefix}/${rest.slice(0, slash)}`
      : rest.slice(0, slash);
    if (!dirs.has(dir)) dirs.set(dir, []);
    dirs.get(dir).push(file);
  }
  return [
    ...chunk(`${prefix || '.'}/*`, direct, max),
    ...[...dirs].flatMap(([dir, group]) => split(dir, group, max)),
  ];
}

/**
 * Path-prefix areas, split one level deeper until none holds more than `max`
 * files. Each area lists its files, so apply never guesses a boundary.
 *
 * @param {string[]} files files that will be edited
 * @param {number} [max]
 * @returns {Array<{ area: string, files: string[] }>}
 */
export function planAreas(files, max = MAX_AREA_FILES) {
  if (files.length === 0) return [];
  return split('', [...new Set(files)].sort(), max);
}

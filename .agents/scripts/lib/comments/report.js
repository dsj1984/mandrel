// What the run found: the summary, the Excuse findings as an audit report,
// the ADR candidates, and the per-area delivery plan.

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

const fileOf = ({ location }) => location.replace(/:\d+$/, '');

function findingOf(group, members) {
  const quoted = members
    .map((m) => `\`${m.location}\` — "${oneLine(m.text)}"`)
    .join('; ');
  return {
    title: oneLine(group.title),
    severity: group.severity.toLowerCase(),
    dimension: 'Excuse',
    files: [...new Set(members.map(fileOf))],
    location: members[0].location,
    currentState: `${oneLine(group.rootCause)} Comments admitting it: ${quoted}.`,
    recommendation: oneLine(group.recommendation),
    acceptance: oneLine(group.acceptance),
  };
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
    (field) => typeof group?.[field] !== 'string' || group[field].trim() === '',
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
 * The Excuse report `/audit-to-stories` reads, in the shape of
 * `audit-report.schema.json`: one finding per root-cause group, highest
 * severity first.
 *
 * @param {Array<{ group: string, title: string, severity: string, rootCause: string, recommendation: string, acceptance: string, ids: string[] }>} groups
 * @param {ReturnType<typeof findingsOf>} excuses
 * @returns {{ report: object | null, problems: string[], ungrouped: string[] }}
 */
export function buildExcuseReport(groups, excuses) {
  const byId = new Map(excuses.map((e) => [e.id, e]));
  const { problems, ungrouped } = groupProblems(groups, new Set(byId.keys()));
  if (problems.length > 0) return { report: null, problems, ungrouped };
  const ordered = [...groups].sort(
    (a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity),
  );
  const report = {
    lens: 'code-comments',
    summary: `${excuses.length - ungrouped.length} comments admit a shortcut the code takes, in ${ordered.length} root-cause groups. Each finding is the defect, not the comment.`,
    findings: ordered.map((g) =>
      findingOf(
        g,
        g.ids.map((id) => byId.get(id)),
      ),
    ),
    dropped: [],
    sections: [],
  };
  return { report, problems, ungrouped };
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

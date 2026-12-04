/**
 * audit-to-stories.js — turn audit-* report findings into a dedup-checked
 * plan, a `/mandrel-plan` seed, or standalone Story drafts. Throws rather than
 * calling Logger.fatal so runAsCli owns the exit code.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { buildStoryBody } from './lib/audit-to-stories/build-story-body.js';
import { formatEpicGrouping } from './lib/audit-to-stories/epic-grouping-directive.js';
import {
  loadProvider,
  loadProviderOrNull,
} from './lib/audit-to-stories/provider-adapter.js';
import {
  crossCheckReports,
  reportFailureWarning,
} from './lib/audit-to-stories/report-cross-check.js';
import {
  buildPlan,
  collectReportPaths,
  DEFAULT_GLOB,
  dedupDegradedWarning,
  dedupIndexDegradedWarning,
  dedupIndexWarning,
  dedupSkippedWarning,
  meetsSeverity,
} from './lib/audit-to-stories/scan.js';
import { buildPlanSeedMarkdown } from './lib/audit-to-stories/seed-from-findings.js';
import { parseIssueMap, wireEdges } from './lib/audit-to-stories/wire-edges.js';
import { runAsCli } from './lib/cli-utils.js';
import { normalizeSeverity, SEVERITIES } from './lib/findings/severity.js';
import { parse as parseStoryBody } from './lib/story-body/story-body.js';

function loadPlan(planPath) {
  if (!planPath) throw new Error('--plan <path> is required');
  return JSON.parse(fs.readFileSync(planPath, 'utf8'));
}

/** The `--auto` severity floor when `--severity` names none. */
const DEFAULT_SEVERITY_FLOOR = 'high';

/**
 * @param {string|undefined} explicit
 * @returns {string}
 */
function severityFloorOf(explicit) {
  return explicit || DEFAULT_SEVERITY_FLOOR;
}

/**
 * Unattended `--auto` sweep: build the plan and return a summary plus the
 * create-eligible Story payloads (none under `--dry-run`). Writes nothing and
 * never prompts.
 *
 * @param {object} params
 * @param {string} [params.glob]
 * @param {string} [params.severity] — explicit floor override.
 * @param {boolean} [params.dryRun]
 * @param {boolean} [params.useProvider]
 * @param {string} [params.issuesFile]
 * @param {{ buildPlanImpl?: typeof buildPlan }} [deps]
 * @returns {Promise<{ summary: object, stories: Array<object> }>}
 */
async function runAuto(
  { glob, severity, dryRun, useProvider, issuesFile },
  { buildPlanImpl = buildPlan } = {},
) {
  const floor = severityFloorOf(severity);
  const plan = await buildPlanImpl({
    glob,
    severity: floor,
    useProvider,
    issuesFile,
    // No operator reads warnings unattended, so every report failure is fatal.
    allowMissingTally: false,
    failOnReportFailures: true,
  });

  const byAction = {
    create: [],
    skipOpen: [],
    skipReoccurring: [],
  };
  for (const c of plan.classifications ?? []) {
    if (c.action === 'create') byAction.create.push(c);
    else if (c.action === 'skip-open') byAction.skipOpen.push(c);
    else if (c.action === 'skip-reoccurring') byAction.skipReoccurring.push(c);
  }

  const eligible = byAction.create.map((c) => c.group);
  const stories = dryRun ? [] : buildAndGateStories(eligible, plan.edges ?? []);

  const summary = {
    mode: 'auto',
    dryRun: Boolean(dryRun),
    severityFloor: floor,
    sourceReports: plan.sourceReports ?? [],
    totals: {
      findings: plan.summary?.totalFindings ?? 0,
      filtered: plan.summary?.filtered ?? 0,
      groups: (plan.groups ?? []).length,
      create: byAction.create.length,
      skipOpen: byAction.skipOpen.length,
      skipReoccurring: byAction.skipReoccurring.length,
    },
    // The caller opens the Issues; these keys feed its `--wire-edges --ids`
    // map, which resolves the group edges to `blocked by #N`.
    createGroupKeys: eligible.map((g) => g?.groupKey).filter(Boolean),
    reDetected: byAction.skipOpen
      .flatMap((c) => c.matchedIssues ?? [])
      .map((i) => i.number)
      .filter((n) => typeof n === 'number'),
    // Filed groups whose location a completed Story already covered.
    priorIssues: byAction.create
      .filter((c) => c.priorIssues?.length > 0)
      .map((c) => ({
        groupKey: c.group?.groupKey,
        issues: c.priorIssues.map((i) => i.number),
      })),
  };

  return { summary, stories };
}

/**
 * Build each eligible group into a Story and throw BEFORE any issue is opened
 * unless every body re-parses with non-empty `acceptance[]` and `verify[]` —
 * this path skips the decomposer's inline-contract assertion.
 *
 * @param {Array<{ group: object }>} eligible — classifications eligible to create.
 * @param {Array<{ fromGroupKey: string, toGroupKey: string }>} edges — sequencing edges.
 * @returns {Array<{ title: string, body: string, labels: string[] }>}
 */
function buildAndGateStories(eligible, edges) {
  const built = eligible.map((g) => buildStoryBody({ group: g, edges }));
  const offenders = [];
  for (const story of built) {
    const { body } = parseStoryBody(story.body);
    const ok =
      Array.isArray(body.acceptance) &&
      body.acceptance.length > 0 &&
      Array.isArray(body.verify) &&
      body.verify.length > 0;
    if (!ok) offenders.push(story.title);
  }
  if (offenders.length > 0) {
    throw new Error(
      `inline-contract gate failed: ${offenders.length} generated audit Story/Stories lack a non-empty acceptance[] + verify[] contract: ${offenders
        .map((t) => `"${t}"`)
        .join(
          ', ',
        )}. No issues were opened. Every emitted Story must carry both arrays.`,
    );
  }
  return built;
}

function persist(text, outPath) {
  if (!outPath) {
    process.stdout.write(text);
    return;
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, text);
}

export const __testing = {
  DEFAULT_GLOB,
  meetsSeverity,
  collectReportPaths,
  buildPlan,
  crossCheckReports,
  reportFailureWarning,
  loadProvider,
  loadProviderOrNull,
  dedupSkippedWarning,
  dedupDegradedWarning,
  dedupIndexWarning,
  dedupIndexDegradedWarning,
  buildAndGateStories,
  runAuto,
  wireEdges,
  parseIssueMap,
};

/**
 * Reject an unknown `--severity`: `meetsSeverity` would read a typo as rank 0
 * and silently widen the run to every finding. Absent stays absent.
 *
 * @param {string|undefined} raw
 * @returns {string|undefined} the canonical level.
 */
function validateSeverityFlag(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (String(raw).toLowerCase() === 'all') return 'all';
  const level = normalizeSeverity(String(raw), null);
  if (!level) {
    throw new Error(
      `[audit-to-stories] --severity "${raw}" is not a severity. Accepted: ${SEVERITIES.join(', ')} (or "all").`,
    );
  }
  return level;
}

const CLI_OPTIONS = {
  scan: { type: 'boolean' },
  auto: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  'emit-plan-seed': { type: 'boolean' },
  'emit-stories': { type: 'boolean' },
  'wire-edges': { type: 'boolean' },
  ids: { type: 'string' },
  glob: { type: 'string' },
  severity: { type: 'string' },
  plan: { type: 'string' },
  out: { type: 'string' },
  'no-provider': { type: 'boolean' },
  'issues-file': { type: 'string' },
  'allow-missing-tally': { type: 'boolean' },
  json: { type: 'boolean' },
};

/**
 * @param {string[]} argv
 * @returns {Record<string, string|boolean|undefined>}
 */
function parseCliValues(argv) {
  const { values } = parseArgs({
    args: argv,
    options: CLI_OPTIONS,
    // Strict: a retired flag (the 2.70 ledger pair) must error, not be
    // silently ignored by a sweep that still passes it.
    strict: true,
  });
  values.severity = validateSeverityFlag(values.severity);
  return values;
}

const json = (value) => JSON.stringify(value, null, 2);

/**
 * The sub-command table, in precedence order: `[flag, render, newlineOnStdout]`.
 *
 * @param {Record<string, string|boolean|undefined>} values
 * @param {object} impls — the resolved `runAuditToStories` seams.
 * @returns {Array<[string, () => Promise<string>|string, boolean]>}
 */
function buildSubcommands(values, impls) {
  const useProvider = !values['no-provider'];
  const runAutoSummary = async () =>
    (
      await impls.runAutoImpl({
        glob: values.glob,
        severity: values.severity,
        dryRun: values['dry-run'],
        useProvider,
        issuesFile: values['issues-file'],
      })
    ).summary;

  const scanPlan = () =>
    impls.buildPlanImpl({
      glob: values.glob,
      severity: values.severity,
      useProvider,
      issuesFile: values['issues-file'],
      allowMissingTally: values['allow-missing-tally'],
    });

  const seedMarkdown = () => {
    const plan = impls.loadPlanImpl(values.plan);
    return impls.buildPlanSeedMarkdownImpl({
      groups: plan.groups ?? [],
      findings: plan.findings ?? [],
      sourceReports: plan.sourceReports ?? [],
    });
  };

  const emittedStories = () => {
    const plan = impls.loadPlanImpl(values.plan);
    const eligible = (plan.classifications ?? [])
      .filter((c) => c.action === 'create')
      .map((c) => c.group);
    const built = impls.buildAndGateStoriesImpl(eligible, plan.edges ?? []);
    return values.json ? json(built) : renderStoryDrafts(built);
  };

  const wiredEdges = () =>
    impls.wireEdgesImpl({
      plan: impls.loadPlanImpl(values.plan),
      issueByGroupKey: impls.parseIssueMapImpl(values.ids),
    });

  return [
    ['auto', async () => json(await runAutoSummary()), true],
    ['scan', async () => json(await scanPlan()), true],
    ['emit-plan-seed', () => seedMarkdown(), false],
    ['emit-stories', () => emittedStories(), true],
    ['wire-edges', async () => json(await wiredEdges()), true],
  ];
}

/**
 * The CLI core: dispatch one sub-command and persist its output.
 *
 * @param {string[]} [argv]
 * @param {{
 *   buildPlanImpl?: typeof buildPlan,
 *   runAutoImpl?: typeof runAuto,
 *   loadPlanImpl?: typeof loadPlan,
 *   buildAndGateStoriesImpl?: typeof buildAndGateStories,
 *   buildPlanSeedMarkdownImpl?: typeof buildPlanSeedMarkdown,
 *   persistImpl?: typeof persist,
 *   stdout?: { write: (s: string) => void },
 * }} [deps]
 * @returns {Promise<void>}
 */
export async function runAuditToStories(
  argv = process.argv.slice(2),
  deps = {},
) {
  const {
    buildPlanImpl = buildPlan,
    runAutoImpl = runAuto,
    loadPlanImpl = loadPlan,
    buildAndGateStoriesImpl = buildAndGateStories,
    buildPlanSeedMarkdownImpl = buildPlanSeedMarkdown,
    wireEdgesImpl = wireEdges,
    parseIssueMapImpl = parseIssueMap,
    persistImpl = persist,
    stdout = process.stdout,
  } = deps;
  const values = parseCliValues(argv);
  const subcommands = buildSubcommands(values, {
    buildPlanImpl,
    runAutoImpl,
    loadPlanImpl,
    buildAndGateStoriesImpl,
    buildPlanSeedMarkdownImpl,
    wireEdgesImpl,
    parseIssueMapImpl,
  });

  const entry = subcommands.find(([flag]) => values[flag]);
  if (!entry) {
    throw new Error(
      'Usage: node audit-to-stories.js (--scan | --emit-plan-seed | --emit-stories | --wire-edges) [options]',
    );
  }
  const [, render, newlineOnStdout] = entry;
  persistImpl(await render(), values.out);
  if (newlineOnStdout && !values.out) stdout.write('\n');
}

/**
 * Human-readable `--emit-stories` transcript. `dependsOn` is shown because the
 * blockers have no issue numbers yet (they are replayed via `--wire-edges`).
 * The Epic grouping block is text-only; `--json` stays a bare array.
 *
 * @param {Array<{ title: string, labels: string[], body: string, groupKey?: string, dependsOn?: string[] }>} built
 * @returns {string}
 */
function renderStoryDrafts(built) {
  const drafts = built
    .map((s, i) => {
      const deps = (s.dependsOn ?? []).length
        ? `\nDepends on group(s): ${s.dependsOn.join(', ')}`
        : '';
      return `--- story ${i + 1} ---\nTitle: ${s.title}\nLabels: ${s.labels.join(', ')}\nGroup key: ${s.groupKey}${deps}\n\n${s.body}\n`;
    })
    .join('\n');

  const grouping = formatEpicGrouping(built);
  return `${drafts}\n--- grouping ---\n${grouping}\n`;
}

async function main() {
  await runAuditToStories();
}

runAsCli(import.meta.url, main, {
  source: 'audit-to-stories',
  usage: {
    invocation:
      'node .agents/scripts/audit-to-stories.js (--scan | --auto | --emit-plan-seed | --emit-stories | --wire-edges) [options]',
    summary:
      'Turn audit-lens findings under temp/audits/audit-results/ into a dedup-checked plan seed or standalone Stories.',
    flags: [
      ['--scan', 'Print the grouped, deduplicated plan as JSON.'],
      ['--auto', 'Run the full scan → file pipeline and print the summary.'],
      ['--emit-plan-seed', 'Emit a /mandrel-plan --seed-file document.'],
      ['--emit-stories', 'Emit the Story drafts as JSON.'],
      [
        '--wire-edges',
        'Second pass: resolve the detected group edges to blocked by #N footers plus native blocked_by relations. Needs --plan and --ids.',
      ],
      [
        '--ids <json|path>',
        'Group key → opened issue number, as JSON or a path to a JSON file. Required by --wire-edges.',
      ],
      ['--glob <pattern>', 'Override the audit-results glob.'],
      [
        '--severity <level>',
        'Lowest severity to include (critical|high|medium|low|info|all).',
      ],
      [
        '--plan <path>',
        'Read a previously emitted plan instead of re-scanning.',
      ],
      ['--out <path>', 'Write output to a file instead of stdout.'],
      ['--no-provider', 'Skip live GitHub dedup lookups (offline).'],
      [
        '--issues-file <path>',
        'Dedup against a JSON array of issues the host already fetched (every issue labelled audit::*, state all) instead of listing them through the provider. Lets dedup run where there is no gh CLI; composes with --no-provider.',
      ],
      [
        '--allow-missing-tally',
        'Downgrade a missing "Severity tally:" line to a warning (--scan only; --auto ignores it).',
      ],
      ['--json', 'Force JSON output.'],
      ['--dry-run', 'Report what would be filed; create nothing.'],
    ],
  },
});

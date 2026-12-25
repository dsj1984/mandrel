/**
 * review-providers/acceptance-check.js — one fresh, read-only call beside the
 * bug review that judges the Story's `acceptance[]` at the head. It is its own
 * call because a large diff is reviewed in chunks, and one chunk would report
 * a criterion met in another as unmet. It is given the criteria, the refs and
 * the verify waivers, never the worker's account of the work.
 *
 * Each unmet criterion is one CRITICAL that takes the normal path. A missing
 * CLI or verdict is a degradation, never a pass.
 *
 * @typedef {import('./types.js').Finding} Finding
 * @typedef {import('./degraded-gates.js').GateDegradation} GateDegradation
 * @typedef {import('../story-contract.js').VerifyWaiver} VerifyWaiver
 * @typedef {{ criteria: string[]|null, waivers: VerifyWaiver[] }} AcceptanceInput
 *   `criteria` is `null` when the Story body could not be read.
 * @typedef {{ total: number, met: number, unmet: number, unjudged: number }} AcceptanceTally
 */

import { PROJECT_ROOT } from '../../project-root.js';
import { hasVerifier } from './critical-verifier.js';
import { ACCEPTANCE_CATEGORY, isAcceptance } from './finding-identity.js';
import { createHostRunner, resolveReviewHost } from './review-host.js';

const TOOL = 'acceptance-check';
const UNMET_TITLE = 'Acceptance criterion not met: ';
const TIMEOUT_MS = 10 * 60 * 1000;

const SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    criteria: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          verdict: { enum: ['met', 'unmet'], type: 'string' },
          reason: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer' },
        },
        required: ['index', 'verdict', 'reason'],
      },
    },
  },
  required: ['criteria'],
});

const degradation = (kind, reason) => ({
  tool: TOOL,
  gate: 'codeReview',
  surface: 'acceptance',
  kind,
  reason,
});

function waiverNote(waivers) {
  if (waivers.length === 0) return '';
  const claims = waivers.map((w) => `- ${w.command}: ${w.reason}`).join('\n');
  return (
    'The branch waives these verify commands: they were not run. Each reason ' +
    `is a claim to check, not proof that a criterion is met:\n${claims}\n\n`
  );
}

function buildPrompt({ criteria, waivers }, { baseRef, headRef, ticketId }) {
  const listed = criteria.map((criterion, index) => ({ index, criterion }));
  return (
    `Judge whether the change \`${baseRef}...${headRef}\` leaves every acceptance ` +
    `criterion of Story #${ticketId} below met at \`${headRef}\`.\n\n` +
    `Read code only at \`${headRef}\` (\`git show ${headRef}:<path>\`, ` +
    `\`git grep <pattern> ${headRef}\`): the working tree may not be at it. ` +
    'Commit messages, comments and docs saying a criterion is done are claims, ' +
    'not evidence.\n\n' +
    'Answer `met` only when the code, tests or docs at that ref show it, ' +
    '`unmet` when any part of it is missing or wrong. A criterion only a run ' +
    'can settle is `met` when the code that would make it true is there. In ' +
    '`reason` name the file and line that decide it, and for an unmet one ' +
    'what is missing. For an unmet one also set `file` and `line` to where the ' +
    'gap is, or where the missing part belongs; leave them out when there is ' +
    'no one place. Judge every index exactly once, as JSON: ' +
    '{"criteria":[{"index":0,"verdict":"met","reason":"..."},' +
    '{"index":1,"verdict":"unmet","reason":"...","file":"...","line":1}]}\n\n' +
    waiverNote(waivers) +
    `<criteria>\n${JSON.stringify(listed, null, 2)}\n</criteria>\n`
  );
}

/** Where the gap is; nothing when the reviewer named no file. */
function placeOf({ file, line }) {
  if (typeof file !== 'string' || file.trim() === '') return {};
  const at = Number.isInteger(line) && line > 0 ? { line } : {};
  return { file: file.trim(), ...at };
}

/** @returns {Finding} */
const unmetFinding = (criterion, answer) => ({
  severity: 'critical',
  category: ACCEPTANCE_CATEGORY,
  provider: TOOL,
  title: `${UNMET_TITLE}${criterion}`,
  body: answer.reason || '(no reason given)',
  ...placeOf(answer),
});

/**
 * The item text a finding of this check was raised on; `null` for any other
 * finding, one another reviewer filed under the acceptance category included.
 *
 * @param {{ provider?: string|null, category?: string, title?: string }} finding
 * @returns {string|null}
 */
export function unmetItem(finding) {
  const own = finding?.provider === TOOL && isAcceptance(finding);
  return own && finding.title?.startsWith(UNMET_TITLE)
    ? finding.title.slice(UNMET_TITLE.length)
    : null;
}

/** @param {AcceptanceTally|null|undefined} tally */
export const judgedEveryItem = (tally) =>
  tally?.total > 0 && tally.unjudged === 0;

/** @returns {AcceptanceTally} */
const tallyOf = (total, unmet, unjudged) => ({
  total,
  met: total - unmet - unjudged,
  unmet,
  unjudged,
});

/** An unmet answer wins over a met one for the same criterion. */
function settle(criteria, answers) {
  const findings = [];
  const unjudged = [];
  criteria.forEach((criterion, index) => {
    const own = answers.filter((a) => a?.index === index);
    const unmet = own.find((a) => a.verdict === 'unmet');
    if (unmet) findings.push(unmetFinding(criterion, unmet));
    else if (!own.some((a) => a.verdict === 'met')) unjudged.push(index + 1);
  });
  return {
    findings,
    degradations: unjudgedGap(unjudged, criteria.length),
    tally: tallyOf(criteria.length, findings.length, unjudged.length),
  };
}

function unjudgedGap(unjudged, total) {
  if (unjudged.length === 0) return [];
  const kind =
    unjudged.length === total ? 'verdict-missing' : 'coverage-partial';
  const items = unjudged.join(', ');
  return [
    degradation(kind, `no verdict for acceptance item(s) ${items} of ${total}`),
  ];
}

const answersOf = (settled) =>
  Array.isArray(settled.payload?.criteria) ? settled.payload.criteria : null;

const notChecked = (kind, reason) => ({
  findings: [],
  degradations: [degradation(kind, reason)],
  tally: null,
});

/**
 * Never throws. An injected review provider with no verifier seams gets no
 * check, as it gets no verifier.
 *
 * @param {{ acceptance?: AcceptanceInput, reviewInput: { baseRef: string,
 *   headRef: string, ticketId: number }, opts: object }} args - runs on
 *   {@link resolveReviewHost}`(opts)`.
 * @returns {Promise<{ findings: Finding[], degradations: GateDegradation[],
 *   tally: AcceptanceTally|null }>} `tally` is `null` when nothing was judged.
 */
async function checkAcceptance({ acceptance, reviewInput, opts }) {
  if (!acceptance || !hasVerifier(opts)) {
    return { findings: [], degradations: [], tally: null };
  }
  const { criteria } = acceptance;
  if (!criteria?.length) {
    return notChecked(
      'context-reduced',
      criteria
        ? 'the Story body lists no acceptance[] item'
        : 'the Story body could not be read',
    );
  }
  const runner = createHostRunner({
    ...opts.verifier,
    host: resolveReviewHost(opts),
  });
  if (!runner.probe()) {
    return notChecked('verdict-missing', runner.missingReason);
  }
  opts.logger?.info?.(
    `[code-review] Judging ${criteria.length} acceptance item(s)...`,
  );
  const call = () =>
    runner.run({
      prompt: buildPrompt(acceptance, reviewInput),
      schema: SCHEMA,
      access: 'repo-read',
      cwd: opts.cwd ?? PROJECT_ROOT,
      timeout: TIMEOUT_MS,
    });
  let settled = await call();
  if (!answersOf(settled)) settled = await call();
  const answers = answersOf(settled);
  return answers
    ? settle(criteria, answers)
    : notChecked(
        'verdict-missing',
        settled.error ?? 'the acceptance verdict did not parse',
      );
}

/**
 * The bug review and the acceptance check side by side. A review that throws
 * still waits for the check's child to end.
 *
 * @param {{ review: () => Promise<unknown>, reviewInput: object, opts: object }} args
 */
export async function reviewWithAcceptance({ review, reviewInput, opts }) {
  const { acceptance } = opts;
  const pending = checkAcceptance({ acceptance, reviewInput, opts });
  try {
    return { rawFindings: await review(), accepted: await pending };
  } finally {
    await pending;
  }
}

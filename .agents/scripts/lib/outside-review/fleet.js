/**
 * The partitioned review behind `standard` and `fleet`: a ledger call, one
 * reviewer call per partition per provider, a challenge and a synthesis. It
 * makes plain model calls through the `ask` it is handed and nothing else,
 * so it behaves the same under any host.
 */

import { SEVERITY_RANK } from '../findings/severity.js';
import {
  buildChallengeMessages,
  buildLedgerMessages,
  buildReviewMessages,
  buildSynthesisMessages,
  CHALLENGE_SCHEMA,
  DIMENSION_IDS,
  FINDINGS_SCHEMA,
  LEDGER_SCHEMA,
  SYNTHESIS_SCHEMA,
  sourceFence,
} from './charter.js';
import { applyChallenge, groundFindings } from './ground.js';
import { FLEET_MODE } from './options.js';
import { partitionFiles } from './partition.js';
import {
  assertNoSecrets,
  assertWithinContext,
  contextLimit,
  estimateTokens,
} from './payload.js';
import { resolveProvider } from './providers.js';
import { RAISED_BY_ALL } from './render.js';

/** Room every reviewer prompt keeps for the ledger, whatever its size. */
const LEDGER_RESERVE_TOKENS = 8000;
const LEDGER_MAX_TOKENS = 7500;
/** Assumed input of a challenge or synthesis call, unknowable before a reply. */
const FOLLOW_UP_TOKENS = 4000;
const BUDGET_MARGIN = 1.25;
/**
 * Evidence carries single lines, so two reviewers citing one defect rarely
 * cite the same line: spans this close on one path count as overlapping.
 */
const MERGE_LINE_SLACK = 5;

const promptTokens = (messages) =>
  estimateTokens(messages.map((message) => message.content).join('\n'));

const sum = (numbers) => numbers.reduce((total, n) => total + n, 0);

function wholeNumber(value, flag) {
  const number = Number(value);
  if (Number.isInteger(number) && number >= 1) return number;
  throw new Error(`${flag} takes a whole number of 1 or more (got "${value}")`);
}

/**
 * The reviewing providers, first one first. Flags that override a preset
 * apply to the first only; `fleet` needs two or more and the other modes
 * exactly one.
 *
 * @param {Record<string, any>} values
 * @param {Record<string, object>} presets
 */
export function selectReviewers(values, presets) {
  const further = [...new Set(values.providers ?? [])].filter(
    (name) => name !== values.provider,
  );
  const reviewers = [
    resolveProvider(values, presets),
    ...further.map((provider) => resolveProvider({ provider }, presets)),
  ];
  const fleet = values.mode === FLEET_MODE;
  if (fleet && reviewers.length < 2) {
    throw new Error(
      '--mode fleet needs two or more providers: give --provider once for each',
    );
  }
  if (!fleet && reviewers.length > 1) {
    throw new Error(
      `--mode ${values.mode} takes one --provider; --mode fleet takes several`,
    );
  }
  return reviewers;
}

/** The opt-in challenger; `fleet` has none, its providers challenge each other. */
export function selectChallenger(values, presets) {
  return values.challengeProvider && values.mode !== FLEET_MODE
    ? resolveProvider({ provider: values.challengeProvider }, presets)
    : null;
}

const perProvider = (providers, count) =>
  Object.fromEntries(providers.map((provider) => [provider.name, count]));

function plannedCalls({ reviewers, challenger, fleet, perReviewer }) {
  const first = reviewers.slice(0, 1);
  return {
    ledger: perProvider(first, 1),
    reviewer: perProvider(reviewers, perReviewer),
    challenge: perProvider(fleet ? reviewers : [challenger].filter(Boolean), 1),
    synthesis: perProvider(fleet ? first : [], 1),
  };
}

const countCalls = (calls) =>
  sum(Object.values(calls).flatMap((byProvider) => Object.values(byProvider)));

/**
 * Everything decided before a call is made: who reviews, how the source is
 * partitioned, how many calls each role makes and what they should cost.
 *
 * @param {{ values: Record<string, any>, presets: Record<string, object>,
 *   tree: { files: Array<{ path: string, text: string }>,
 *     skeleton: { markdown: string, whole: string[] }, guidance: string|null },
 *   sources: Array<{ path: string, text: string }> }} args
 *   `sources` are the files to send in full, already secret-scanned.
 */
export function planFleet({ values, presets, tree, sources }) {
  const reviewers = selectReviewers(values, presets);
  const challenger = selectChallenger(values, presets);
  const fleet = values.mode === FLEET_MODE;
  const dimensions = values.byDimension ? DIMENSION_IDS : [null];
  const shared = { skeleton: tree.skeleton.markdown, guidance: tree.guidance };
  const context = Math.min(...reviewers.map((p) => p.contextTokens));
  const overhead =
    promptTokens(buildReviewMessages(shared)) + LEDGER_RESERVE_TOKENS;
  assertWithinContext(overhead, context);
  const { partitions, notReviewed } = partitionFiles({
    files: sources,
    limitTokens: contextLimit(context) - overhead,
    tokensOf: (file) => estimateTokens(sourceFence(file)) + 1,
  });
  const calls = plannedCalls({
    reviewers,
    challenger,
    fleet,
    perReviewer: partitions.length * dimensions.length,
  });
  const tokenEstimate =
    promptTokens(buildLedgerMessages(shared.skeleton)) +
    reviewers.length *
      dimensions.length *
      sum(partitions.map((partition) => overhead + partition.tokens)) +
    FOLLOW_UP_TOKENS *
      countCalls({ challenge: calls.challenge, synthesis: calls.synthesis });
  const byPath = new Map(sources.map((file) => [file.path, file]));
  const budgetTokens =
    values.budgetTokens === null
      ? null
      : wholeNumber(values.budgetTokens, '--budget-tokens');
  return {
    reviewers,
    challenger,
    fleet,
    dimensions,
    shared,
    partitions: partitions.map((partition) => ({
      ...partition,
      sources: partition.files.map((file) => byPath.get(file)),
    })),
    notReviewed,
    texts: new Map(tree.files.map((file) => [file.path, file.text])),
    whole: tree.skeleton.whole,
    budgetTokens,
    concurrency: wholeNumber(values.concurrency, '--concurrency'),
    sentPaths: partitions.flatMap((partition) => partition.files),
    manifest: {
      tokenEstimate,
      calls: countCalls(calls),
      plan: {
        partitions,
        notReviewed,
        calls,
        budgetTokens,
        suggestedBudget: Math.ceil(tokenEstimate * BUDGET_MARGIN),
      },
    },
  };
}

const roleLine = ([role, byProvider]) =>
  `  ${role} calls: ${
    Object.entries(byProvider)
      .map(([name, count]) => `${name} ${count}`)
      .join(', ') || 'none'
  }`;

/**
 * The plan as dry-run and consent lines; none for a run with no plan.
 *
 * @param {{ plan?: object }} manifest
 * @returns {string[]}
 */
export function planLines({ plan }) {
  if (!plan) return [];
  const files = sum(plan.partitions.map((partition) => partition.files.length));
  const tokens = sum(plan.partitions.map((partition) => partition.tokens));
  return [
    `  partitions: ${plan.partitions.length} (${files} files, ${tokens} source tokens)`,
    `  not reviewed: ${plan.notReviewed.length} files too large for a partition`,
    ...Object.entries(plan.calls).map(roleLine),
    plan.budgetTokens
      ? `  budget: ${plan.budgetTokens} tokens`
      : `  budget: not set; --budget-tokens ${plan.suggestedBudget} is the estimate plus a quarter`,
  ];
}

/** Every promise settles before the first failure is thrown. */
async function settleAll(promises) {
  const results = await Promise.allSettled(promises);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map((result) => result.value);
}

/** Model text bound for another prompt passes the scan the source passed. */
function scanned(label, messages) {
  assertNoSecrets([{ path: label, line: 1, text: messages[1].content }]);
  return messages;
}

/** The ledger as prompt text, cut to its reserve; `null` when not asked. */
async function askLedger(plan, ask) {
  const reply = await ask({
    label: 'ledger',
    provider: plan.reviewers[0],
    messages: buildLedgerMessages(plan.shared.skeleton),
    schema: LEDGER_SCHEMA,
  });
  if (reply === null) return null;
  const decisions = [...reply.decisions];
  const render = () => JSON.stringify(decisions, null, 2);
  while (estimateTokens(render()) > LEDGER_MAX_TOKENS) decisions.pop();
  assertNoSecrets([{ path: 'decision-ledger', line: 1, text: render() }]);
  return render();
}

/** One job per partition, provider and dimension, in that order. */
async function reviewPartitions(plan, ledger, ask) {
  const jobs = plan.partitions.flatMap((partition) =>
    plan.reviewers.flatMap((provider) =>
      plan.dimensions.map((dimension) => ({ partition, provider, dimension })),
    ),
  );
  const replies = await settleAll(
    jobs.map(({ partition, provider, dimension }) =>
      ask({
        label: ['review', partition.id, provider.name, dimension]
          .filter(Boolean)
          .join('-'),
        provider,
        messages: buildReviewMessages({
          ...plan.shared,
          ledger,
          sources: partition.sources,
          dimension,
        }),
        schema: FINDINGS_SCHEMA,
      }),
    ),
  );
  return jobs.map((job, index) => ({
    ...job,
    findings: replies[index]?.findings ?? null,
  }));
}

/**
 * Grounds each call's findings against what that call was sent, then gives
 * every finding of the run its own id in call order.
 */
function groundReviews(plan, reviews) {
  const kept = [];
  const dropped = [];
  let offset = 0;
  const renumber = (item) => ({
    ...item,
    id: `F${offset + Number(item.id.slice(1))}`,
  });
  for (const { partition, provider, findings } of reviews) {
    if (findings === null) continue;
    const grounded = groundFindings({
      // Set here, after the model's own fields, so a reply cannot claim them.
      findings: findings.map((finding) => ({
        ...finding,
        raisedBy: [provider.name],
        survivedChallenge: undefined,
      })),
      files: plan.texts,
      sentInFull: new Set([...partition.files, ...plan.whole]),
    });
    kept.push(...grounded.kept.map(renumber));
    dropped.push(...grounded.dropped.map(renumber));
    offset += findings.length;
  }
  return { kept, dropped };
}

function lineSpan(finding) {
  const [primary] = finding.evidence;
  const lines = finding.evidence
    .filter((entry) => entry.path === primary.path && entry.line !== null)
    .map((entry) => entry.line);
  return lines.length > 0 ? [Math.min(...lines), Math.max(...lines)] : null;
}

function sameSpot(a, b) {
  if (a.dimension !== b.dimension) return false;
  if (a.evidence[0].path !== b.evidence[0].path) return false;
  const [x, y] = [lineSpan(a), lineSpan(b)];
  if (!x || !y) return x === y;
  return x[0] - MERGE_LINE_SLACK <= y[1] && y[0] - MERGE_LINE_SLACK <= x[1];
}

/** Only who raised it crosses over: the text and its grounding stay the target's. */
function absorb(target, other) {
  target.raisedBy = [...new Set([...target.raisedBy, ...other.raisedBy])];
}

const graver = (a, b) => (SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a);

/**
 * Folds findings that share a primary path, a dimension and overlapping
 * lines into the first of them, which then names everyone who raised it and
 * carries the gravest severity any of them gave.
 *
 * @param {object[]} findings grounded, each with `raisedBy`
 * @returns {object[]}
 */
function mergeFindings(findings) {
  const merged = [];
  for (const finding of findings) {
    const twin = merged.find((kept) => sameSpot(kept, finding));
    if (!twin) {
      merged.push({ ...finding });
      continue;
    }
    absorb(twin, finding);
    twin.severity = graver(twin.severity, finding.severity);
  }
  return merged;
}

/**
 * In `fleet`, the first provider from `turn` on that did not raise the
 * finding (`null` when all did); otherwise the opt-in challenger.
 */
function challengerOf(plan, finding, turn) {
  if (!plan.fleet) return plan.challenger;
  const count = plan.reviewers.length;
  for (let step = 0; step < count; step += 1) {
    const candidate = plan.reviewers[(turn + step) % count];
    if (!finding.raisedBy.includes(candidate.name)) return candidate;
  }
  return null;
}

async function challengeFindings(plan, findings, ask) {
  const groups = new Map();
  const outcome = new Map();
  findings.forEach((finding, turn) => {
    const provider = challengerOf(plan, finding, turn);
    if (provider)
      groups.set(provider, [...(groups.get(provider) ?? []), finding]);
    else if (plan.fleet) outcome.set(finding.id, RAISED_BY_ALL);
  });
  const rounds = await settleAll(
    [...groups].map(async ([provider, group]) => {
      const reply = await ask({
        label: `challenge-${provider.name}`,
        provider,
        messages: scanned('challenge', buildChallengeMessages(group)),
        schema: CHALLENGE_SCHEMA,
      });
      return reply === null
        ? { kept: [], dropped: [] }
        : applyChallenge({ kept: group, dropped: [] }, reply.verdicts);
    }),
  );
  for (const { id } of rounds.flatMap((round) => round.kept)) {
    outcome.set(id, true);
  }
  const dropped = rounds.flatMap((round) => round.dropped);
  const gone = new Set(dropped.map((entry) => entry.id));
  return {
    dropped,
    kept: findings
      .filter((finding) => !gone.has(finding.id))
      .map((finding) => ({
        ...finding,
        survivedChallenge: outcome.get(finding.id),
      })),
  };
}

/** Stable: findings more providers raised come first. */
const byRaisers = (findings) =>
  [...findings].sort((a, b) => b.raisedBy.length - a.raisedBy.length);

/**
 * Why a synthesis reply cannot be applied, or `null`. The reply may reorder
 * the findings and mark duplicates; it may not add, lose or re-grade one.
 * No reason quotes the reply.
 */
function synthesisProblem(findings, ranking) {
  const severity = new Map(findings.map((f) => [f.id, f.severity]));
  const listed = new Set(ranking.map((row) => row.id));
  if (ranking.some((row) => !severity.has(row.id))) {
    return 'names a finding id that does not exist';
  }
  if (listed.size !== ranking.length || listed.size !== severity.size) {
    return 'does not list every finding exactly once';
  }
  if (ranking.some((row) => row.severity !== severity.get(row.id))) {
    return 'changes a severity';
  }
  return foldProblem(severity, ranking);
}

/** A duplicate must point at a kept finding of its own severity. */
function foldProblem(severity, ranking) {
  const folds = ranking.filter((row) => row.duplicateOf);
  const duplicates = new Set(folds.map((row) => row.id));
  const dangling = folds.some(
    (row) => !severity.has(row.duplicateOf) || duplicates.has(row.duplicateOf),
  );
  if (dangling) return 'marks a duplicate of no surviving finding';
  // Folding across severities would take the graver finding out of the report.
  const regraded = folds.some(
    (row) => severity.get(row.duplicateOf) !== row.severity,
  );
  return regraded ? 'marks a duplicate of a finding of another severity' : null;
}

/** A folded duplicate is listed as dropped, so no finding leaves unrecorded. */
function applyRanking(findings, ranking) {
  const byId = new Map(findings.map((f) => [f.id, { ...f }]));
  const folds = ranking.filter((row) => row.duplicateOf);
  for (const row of folds) absorb(byId.get(row.duplicateOf), byId.get(row.id));
  return {
    kept: ranking
      .filter((row) => !row.duplicateOf)
      .map((row) => byId.get(row.id)),
    dropped: folds.map((row) => ({
      id: row.id,
      title: byId.get(row.id).title,
      reason: `synthesis: a duplicate of ${row.duplicateOf}`,
    })),
  };
}

/**
 * `fleet` only, and only with something to rank. The script's own order
 * stands whenever the call fails or its reply cannot be applied; `note`
 * says which happened.
 */
async function synthesise(plan, findings, ask) {
  const own = (note) => ({ kept: byRaisers(findings), dropped: [], note });
  if (!plan.fleet || findings.length < 2) return own(null);
  let reply;
  try {
    reply = await ask({
      label: 'synthesis',
      provider: plan.reviewers[0],
      messages: scanned('synthesis', buildSynthesisMessages(findings)),
      schema: SYNTHESIS_SCHEMA,
    });
  } catch (err) {
    return own(`discarded: ${err.message}`);
  }
  if (reply === null) return own('not run: budget reached');
  const problem = synthesisProblem(findings, reply.ranking);
  if (problem) return own(`discarded: the reply ${problem}`);
  const { kept, dropped } = applyRanking(findings, reply.ranking);
  return { kept: byRaisers(kept), dropped, note: 'applied' };
}

/** A partition counts once every call made for it came back. */
function countReviewed(plan, reviews) {
  return plan.partitions.filter((partition) => {
    const own = reviews.filter((review) => review.partition === partition);
    return own.length > 0 && own.every((review) => review.findings !== null);
  }).length;
}

/**
 * @param {ReturnType<typeof planFleet>} plan
 * @param {(spec: { label: string, provider: object, messages: object[],
 *   schema: object }) => Promise<any|null>} ask the validated reply, or
 *   `null` when the call was not made because the budget is reached
 * @returns {Promise<{ kept: object[], dropped: object[],
 *   synthesis: string|null, partitionsReviewed: number }>}
 */
export async function runFleet(plan, ask) {
  const ledger = await askLedger(plan, ask);
  const reviews =
    ledger === null ? [] : await reviewPartitions(plan, ledger, ask);
  const grounded = groundReviews(plan, reviews);
  const challenged = await challengeFindings(
    plan,
    mergeFindings(grounded.kept),
    ask,
  );
  const synthesis = await synthesise(plan, challenged.kept, ask);
  return {
    kept: synthesis.kept,
    dropped: [...grounded.dropped, ...challenged.dropped, ...synthesis.dropped],
    synthesis: synthesis.note,
    partitionsReviewed: countReviewed(plan, reviews),
  };
}

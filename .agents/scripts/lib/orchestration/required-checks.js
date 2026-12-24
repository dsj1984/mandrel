/**
 * GitHub's per-PR required-check attribution (GraphQL `isRequired`, or over
 * the REST transport the base's rulesets plus classic protection), not
 * `.agentrc` requiredChecks, which are local command names.
 */

import { GhNotFoundError, prTransportOf } from '../gh-exec.js';
import { parseApiJson, readBranchRules } from '../gh-pr-rest.js';
import { rethrowPrimaryLimit } from '../gh-rate-limit.js';
import { createCancelledRunDiscount } from './cancelled-run-discount.js';
import { checkVerdict, classifyRollupEntry } from './check-state.js';
import { deriveSettledInfraConclusion } from './infra-conclusion.js';
import {
  deriveChecksStatus,
  deriveRedHeadRuns,
  deriveRequiredRunEvidence,
  failingChecksBlockMerge,
  isRunInFlight,
  MERGE_WAIT_GH_TIMEOUT_MS,
  readRunName,
  redConclusionOf,
} from './merge-poll.js';

/** No start time: an unstarted run is the newest, a settled one the oldest. */
function startOrder(check) {
  const at = Date.parse(check?.startedAt || check?.completedAt || '');
  if (!Number.isNaN(at)) return at;
  return isRunInFlight(check) ? Number.POSITIVE_INFINITY : 0;
}

const SEVERITY = Object.freeze({ pass: 0, pending: 1, fail: 2 });
const verdictOf = (check) => checkVerdict(classifyRollupEntry(check));
const severityOf = (check) => SEVERITY[verdictOf(check)];

function supersedes(check, held) {
  const order = startOrder(check) - startOrder(held);
  // Infinity - Infinity: neither has started, so neither supersedes.
  if (order > 0) return true;
  return order === 0 && severityOf(check) > severityOf(held);
}

/**
 * The runs that count for the required set: a head keeps its superseded ones,
 * so only the newest per name, and per workflow where the rollup names it.
 *
 * @param {Array<object>} rollup
 * @param {Set<string>} requiredNames
 * @returns {Array<object>}
 */
function currentRequiredRuns(rollup, requiredNames) {
  const newest = new Map();
  for (const check of rollup) {
    const name = readRunName(check);
    if (!requiredNames.has(name)) continue;
    const key = JSON.stringify([name, check.workflowName ?? null]);
    const held = newest.get(key);
    if (!held || supersedes(check, held)) newest.set(key, check);
  }
  return [...newest.values()];
}

/**
 * A required run is red and no re-run of that same check is in flight; or,
 * separately, a required check settled on an infrastructure conclusion.
 *
 * @param {Array<object>} rollup non-empty
 * @param {Set<string>} requiredNames
 */
function deriveAttributedEvidence(rollup, requiredNames) {
  const redNames = new Set(
    rollup
      .filter((check) => redConclusionOf(check))
      .map(readRunName)
      .filter((name) => requiredNames.has(name)),
  );
  const inFlight = rollup.filter(isRunInFlight);
  return {
    requiredRunFailed: currentRequiredRuns(rollup, requiredNames).some(
      (check) => redConclusionOf(check),
    ),
    requiredRunInFlight: inFlight.some((c) => redNames.has(readRunName(c))),
    requiredRunInfraConclusion: deriveSettledInfraConclusion(
      rollup,
      (name) => Boolean(name) && requiredNames.has(name),
    ),
    runInFlight: inFlight.length > 0,
    attribution: 'github',
  };
}

const REQUIRED_CHECKS_QUERY =
  'query($id: ID!, $n: Int!) { node(id: $id) { ... on PullRequest { ' +
  'commits(last: 1) { nodes { commit { statusCheckRollup { ' +
  'contexts(first: 100) { nodes { __typename ' +
  '... on CheckRun { name isRequired(pullRequestNumber: $n) } ' +
  '... on StatusContext { context isRequired(pullRequestNumber: $n) } ' +
  '} } } } } } } } }';

/**
 * @returns {Set<string>}
 */
function parseRequiredNames(result) {
  const text = typeof result === 'string' ? result : result?.stdout;
  const parsed = JSON.parse(String(text ?? ''));
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    throw new Error('graphql errors reading required checks');
  }
  const nodes =
    parsed?.data?.node?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts
      ?.nodes;
  if (!Array.isArray(nodes)) throw new Error('required-check contexts absent');
  const names = new Set();
  for (const node of nodes) {
    const name = readRunName(node);
    if (node?.isRequired === true && name) names.add(name);
  }
  return names;
}

/**
 * Classic branch protection's required contexts; no protection (404) is none.
 */
async function readProtectionContexts({ api, base, timeoutMs }) {
  try {
    const body = parseApiJson(
      await api({
        method: 'GET',
        endpoint: `repos/{owner}/{repo}/branches/${encodeURIComponent(base)}/protection/required_status_checks`,
        execOpts: { timeoutMs },
      }),
    );
    return [
      ...(body?.contexts ?? []),
      ...(body?.checks ?? []).map((check) => check?.context),
    ];
  } catch (err) {
    if (err instanceof GhNotFoundError) return [];
    throw err;
  }
}

/**
 * @returns {Promise<Set<string>>}
 */
async function readRequiredNamesRest({ prNumber, gh, timeoutMs }) {
  const view = await gh.pr.view(String(prNumber), ['baseRefName']);
  const base = view?.baseRefName;
  if (!base) throw new Error('PR base branch unreadable');
  return readBaseRequiredNames({ api: gh.api, base, timeoutMs });
}

/**
 * @param {{ api: Function, base: string, timeoutMs?: number }} args
 * @returns {Promise<Set<string>>}
 */
export async function readBaseRequiredNames({ api, base, timeoutMs }) {
  const [rules, contexts] = await Promise.all([
    readBranchRules({ api, base, timeoutMs }),
    readProtectionContexts({ api, base, timeoutMs }),
  ]);
  const names = new Set(contexts.filter(Boolean));
  for (const rule of rules) {
    if (rule?.type !== 'required_status_checks') continue;
    for (const check of rule.parameters?.required_status_checks ?? []) {
      if (check?.context) names.add(check.context);
    }
  }
  return names;
}

/** @returns {Promise<Set<string>>} */
async function readRequiredNamesGraphql({ prNodeId, prNumber, gh, timeoutMs }) {
  return parseRequiredNames(
    await gh.api({
      method: 'POST',
      endpoint: 'graphql',
      body: {
        query: REQUIRED_CHECKS_QUERY,
        variables: { id: prNodeId, n: Number(prNumber) },
      },
      execOpts: { timeoutMs },
    }),
  );
}

const requiredNamesCache = new Map();

/** GraphQL names only the checks that have reported, so a new one is a new read. */
function namesCacheKey({ prNodeId, headSha, transport, rollup }) {
  const head = `${prNodeId}@${headSha}`;
  if (transport === 'rest') return head;
  const reported = new Set(rollup.map(readRunName));
  return JSON.stringify([head, ...[...reported].sort()]);
}

/**
 * Required check names, cached per PR head. `null` on any failure but a
 * used-up rate limit, which throws: unscoped evidence could block the Story.
 *
 * @param {{ prNodeId?: string, prNumber: number|string, headSha?: string,
 *   rollup: object[], transport: string, gh: { api: Function },
 *   timeoutMs?: number }} args
 * @returns {Promise<Set<string>|null>}
 */
async function readRequiredCheckNames({
  prNodeId,
  prNumber,
  headSha,
  rollup,
  transport,
  gh,
  timeoutMs = MERGE_WAIT_GH_TIMEOUT_MS,
}) {
  if (!prNodeId || !headSha) return null;
  const key = namesCacheKey({ prNodeId, headSha, transport, rollup });
  if (requiredNamesCache.has(key)) return requiredNamesCache.get(key);
  try {
    const read =
      transport === 'rest' ? readRequiredNamesRest : readRequiredNamesGraphql;
    const names = await read({ prNodeId, prNumber, gh, timeoutMs });
    requiredNamesCache.set(key, names);
    return names;
  } catch (err) {
    rethrowPrimaryLimit(err);
    return null;
  }
}

/**
 * Whether this poll can act on the required set: a red gates the merge, or
 * nothing holds an auto-merge request, so the wait itself merges, re-arms or
 * refuses. All green needs no GraphQL read, which names no missing check.
 */
function needsRequiredNames({ view, checksStatus, transport }) {
  const { mergeStateStatus } = view;
  if (failingChecksBlockMerge({ checksStatus, mergeStateStatus })) return true;
  if (view.state !== 'OPEN' || view.autoMergeRequest !== null) return false;
  return transport === 'rest' || checksStatus !== 'success';
}

/** A required check that has not reported yet is pending, never green. */
function requiredStatusOf(current, requiredNames) {
  const verdicts = current.map(verdictOf);
  if (verdicts.includes('fail')) return 'failure';
  const reported = new Set(current.map(readRunName));
  const settled =
    reported.size === requiredNames.size && !verdicts.includes('pending');
  return settled ? 'success' : 'pending';
}

/**
 * The checks of a PR head as the merge wait and the recovery probe judge
 * them: reds of cancelled runs read from the run that replaced them, and the
 * required checks told from the advisory ones.
 *
 * @param {{ view: object, prNumber: number|string, gh: object,
 *   timeoutMs?: number, everyRed?: boolean, readFn?: Function,
 *   discountFn?: Function }} args `everyRed`: attribute a red even when the
 *   wait could not act on it, as on an armed pull request.
 * @returns {Promise<{ checksStatus: string, requiredStatus?: string,
 *   requiredSetComplete: boolean, requiredRunEvidence: object|null,
 *   redHeadRuns: object[] }>} `requiredStatus` is absent without a required
 *   set; `requiredSetComplete`: the set also names checks yet to report.
 */
export async function readCheckGate({
  view,
  prNumber,
  gh,
  timeoutMs,
  everyRed = false,
  readFn = readRequiredCheckNames,
  discountFn = createCancelledRunDiscount({ api: gh.api, timeoutMs }),
}) {
  const reported = Array.isArray(view?.statusCheckRollup)
    ? view.statusCheckRollup
    : [];
  const checksStatus = deriveChecksStatus(reported);
  const transport = await prTransportOf(gh);
  const needed =
    (everyRed && checksStatus === 'failure') ||
    needsRequiredNames({ view: view ?? {}, checksStatus, transport });
  if (!needed) {
    return everyCheckGate(reported);
  }
  const names = await readFn({
    prNodeId: view.id,
    headSha: view.headRefOid,
    rollup: reported,
    transport,
    prNumber,
    gh,
    timeoutMs,
  });
  const required = names?.size > 0 ? names : null;
  const rollup = await discountFn(
    reported,
    (name) => required?.has(name) ?? true,
  );
  if (required) {
    const complete = transport === 'rest';
    return requiredGate({ rollup, names: required, complete });
  }
  // Every check counts for a green, but none of them fails a merge fast.
  const nothingRequired = names && rollup.length > 0;
  return {
    ...everyCheckGate(rollup),
    ...(nothingRequired
      ? { requiredRunEvidence: deriveAttributedEvidence(rollup, names) }
      : {}),
  };
}

/** No required set: every check counts. */
function everyCheckGate(rollup) {
  return {
    checksStatus: deriveChecksStatus(rollup),
    requiredSetComplete: false,
    requiredRunEvidence: deriveUnscopedEvidence(rollup),
    redHeadRuns: deriveRedHeadRuns(rollup),
  };
}

function requiredGate({ rollup, names, complete }) {
  const current = currentRequiredRuns(rollup, names);
  return {
    checksStatus: deriveChecksStatus(rollup),
    requiredStatus: requiredStatusOf(current, names),
    requiredSetComplete: complete,
    requiredRunEvidence:
      rollup.length > 0 ? deriveAttributedEvidence(rollup, names) : null,
    redHeadRuns: deriveRedHeadRuns(current),
  };
}

/** The unscoped rule: any run in flight may be the re-run, so none may be. */
function deriveUnscopedEvidence(rollup) {
  const evidence = deriveRequiredRunEvidence(rollup);
  if (!evidence) return null;
  return {
    ...evidence,
    requiredRunInfraConclusion: evidence.requiredRunInFlight
      ? null
      : deriveSettledInfraConclusion(rollup, () => true),
  };
}

/**
 * In-process Story-scope code review:
 * load the configured review adapter (default `native`), collect its
 * `Finding[]`, render and post the `verification-results` comment (adapters
 * never post), and report `halted` on any surviving critical finding or,
 * under `onNoVerdict: "block"`, a missing verdict (`haltCause`).
 */

import { hasSurvivingCritical } from '../audit-suite/findings.js';
import { diffNameOnly, remoteBaseRef } from '../changed-files.js';
import { resolveConfig } from '../config-resolver.js';
import { gitSpawn } from '../git-utils.js';
import { PROJECT_ROOT } from '../project-root.js';
import { readDeclaredWeakenings } from '../test-weakening.js';
import { globMatcher } from '../util/glob-match.js';
import { computeChangeSet } from './change-set.js';
import {
  deriveChangeLevel,
  resolveDepth,
  resolveReviewEffort,
} from './review-depth.js';
import {
  appendReviewRun,
  earlierCriticals,
  markRepeats,
  raisedAgain,
  readReviewHistory,
} from './review-history.js';
import {
  applyOwnedRules,
  resolveOwnedRules,
  settleOwned,
} from './review-owned-rules.js';
import { reviewWithAcceptance } from './review-providers/acceptance-check.js';
import { sweepClasses } from './review-providers/class-sweep.js';
import {
  recheckCriticals,
  vetFindings,
} from './review-providers/critical-verifier.js';
import {
  collectProviderDegradations,
  degradationEnvelope,
  resolveNoVerdictHalt,
} from './review-providers/degraded-gates.js';
import { mergeFamilies } from './review-providers/finding-families.js';
import {
  findingId,
  findingInstances,
  isAcceptance,
} from './review-providers/finding-identity.js';
import {
  countBySeverity,
  renderFindings,
} from './review-providers/findings-renderer.js';
import { stubbedPaths } from './review-providers/generated-diff.js';
import { loadReviewGuidance } from './review-providers/review-guidance.js';
import { withReviewHost } from './review-providers/review-host.js';
import { createReviewProvider } from './review-providers/review-provider-factory.js';
import { upsertStructuredComment } from './ticketing.js';

/**
 * @typedef {import('./review-depth.js').ReviewDepth} ReviewDepth
 */

/**
 * Default base is remote-qualified so it cannot inherit local-ref drift; an
 * unfetched remote yields an unenumerable diff, which consumers fail safe on.
 */
function resolveConfigBase(config) {
  return remoteBaseRef(config?.project?.baseBranch ?? 'main');
}

function resolveCommentTargetId(commentTargetId, fallback) {
  return Number.isInteger(commentTargetId) && commentTargetId > 0
    ? commentTargetId
    : fallback;
}

/**
 * @returns {{
 *   scope: 'story',
 *   ticketId: number,
 *   baseRef: string,
 *   headRef: string,
 *   commentTargetId: number,
 * }}
 */
function resolveStoryScope(opts, config) {
  if (!Number.isInteger(opts.ticketId) || opts.ticketId <= 0) {
    throw new TypeError(
      'runCodeReview: ticketId is required (positive integer) when scope="story".',
    );
  }
  if (typeof opts.headRef !== 'string' || opts.headRef.length === 0) {
    throw new TypeError(
      'runCodeReview: headRef is required (non-empty string) when scope="story".',
    );
  }
  return {
    scope: 'story',
    ticketId: opts.ticketId,
    baseRef: opts.baseRef ?? resolveConfigBase(config),
    headRef: opts.headRef,
    commentTargetId: resolveCommentTargetId(
      opts.commentTargetId,
      opts.ticketId,
    ),
  };
}

/**
 * Run a Story-scope review. `headRef` is required; `baseRef` defaults to
 * the remote base branch; `commentTargetId` (e.g. a PR number) overrides
 * the post target while `ticketId` still labels the header. `cwd` is the
 * reviewed repository the diff and claim grounding run in; unset, they fall
 * back to `process.cwd()`.
 *
 * @param {{
 *   scope?: 'story',
 *   ticketId: number,
 *   cwd?: string,
 *   baseRef?: string|null,
 *   headRef?: string|null,
 *   commentTargetId?: number|null,
 *   provider: object,
 *   logger?: { info?: Function, warn?: Function, error?: Function, fatal?: Function, createProgress?: Function },
 *   changedFiles?: string[]|null,
 *   changedFileCount?: number|null,
 *   storyId?: number|null,
 *   reviewProvider?: { runReview: Function },
 *   gitSpawnFn?: import('./change-set.js').GitSpawnFn,
 *   resolveConfigFn?: typeof resolveConfig,
 *   createReviewProviderFn?: typeof createReviewProvider,
 *   upsertCommentFn?: typeof upsertStructuredComment,
 *   renderFindingsFn?: typeof renderFindings,
 *   verifier?: { host?: 'claude'|'codex', spawnFn?: Function, probeFn?: Function, gitSpawnFn?: Function, platform?: string, tempRoot?: string },
 *   acceptance?: import('./review-providers/acceptance-check.js').AcceptanceInput,
 *   historyDeps?: { config?: object, fsImpl?: object },
 *   deferPost?: boolean,
 * }} opts
 * @returns {Promise<{
 *   status: 'ok'|'no-changes'|'invalid',
 *   severity: { critical: number, high: number, medium: number, suggestion: number },
 *   findings?: Array<object>,
 *   providerName?: string,
 *   report?: string,
 *   posted: boolean,
 *   postedCommentId: number|null,
 *   commentTargetId: number,
 *   halted: boolean,
 *   haltCause: 'critical'|'no-verdict'|null,
 *   criticalByProvider?: Record<string, number>,
 *   degraded: boolean, degradations: Array<object>,
 *   blockerReason: string|null,
 * }>}
 */
/**
 * Display name: the single entry's name, `chain[a,b]`, or `'native'`. An
 * unset chain names the entries the factory actually built, so a skipped
 * optional provider is not reported as having run.
 */
function resolveProviderName(codeReviewConfig, reviewProvider) {
  const configured = Array.isArray(codeReviewConfig?.providers)
    ? codeReviewConfig.providers
    : [];
  const providers =
    configured.length > 0 ? configured : (reviewProvider?.chain?.inline ?? []);
  if (providers.length === 1) {
    return providers[0]?.name ?? 'native';
  }
  if (providers.length > 1) {
    return `chain[${providers.map((p) => p?.name ?? '?').join(',')}]`;
  }
  return 'native';
}

/**
 * `opts.changedFiles` has three states: an array is used verbatim; `null`
 * means the caller already found the diff unenumerable (fail-safe tier, no
 * retry); absent means enumerate here. The close path always injects the
 * change set it derived, so the review scores the same files close routed.
 */
function resolveInjectedChangedFiles({ opts, baseRef, headRef }) {
  if (opts.changedFiles === undefined) {
    return computeChangeSet({
      baseRef,
      headRef,
      cwd: opts.cwd,
      gitSpawnFn: opts.gitSpawnFn,
    }).files;
  }
  return Array.isArray(opts.changedFiles) ? opts.changedFiles : null;
}

/**
 * Build the `runReview` input with its depth; an unenumerable diff yields
 * `standard`. A first pass is always `deep` and `exhaustive`.
 */
function buildReviewInput({
  opts,
  scope,
  ticketId,
  baseRef,
  headRef,
  firstPass,
}) {
  const changedFiles = resolveInjectedChangedFiles({ opts, baseRef, headRef });
  const changedFileCount =
    typeof opts.changedFileCount === 'number'
      ? opts.changedFileCount
      : (changedFiles?.length ?? null);
  const { level } = deriveChangeLevel({ changedFiles });
  const depth = resolveDepth({
    derivedLevel: level,
    changedFileCount,
  });
  return {
    scope,
    ticketId,
    baseRef,
    headRef,
    labels: Array.isArray(opts.ticketLabels) ? opts.ticketLabels : [],
    ...depthFields(firstPass, depth),
  };
}

const depthFields = (firstPass, depth) =>
  firstPass ? { depth: 'deep', exhaustive: true } : { depth };

async function resolvePromptMessages(reviewProvider, reviewInput, logger) {
  if (typeof reviewProvider.getPromptMessages !== 'function') return [];
  try {
    const out = await reviewProvider.getPromptMessages(reviewInput);
    return Array.isArray(out) ? out : [];
  } catch (err) {
    logger?.warn?.(
      `[code-review] getPromptMessages threw; treating as empty. ${
        err?.message ?? err
      }`,
    );
    return [];
  }
}

/**
 * Posting failure is non-fatal and surfaces as `posted: false`. Also posts a
 * `deferPost` review's held report.
 */
export async function postReviewComment({
  upsertCommentFn,
  provider,
  commentTargetId,
  report,
  logger,
}) {
  try {
    const postResult = await upsertCommentFn(
      provider,
      commentTargetId,
      'verification-results',
      report,
    );
    const postedCommentId =
      typeof postResult?.commentId === 'number'
        ? postResult.commentId
        : typeof postResult?.id === 'number'
          ? postResult.id
          : null;
    logger?.info?.(
      `[code-review] Posted structured comment to #${commentTargetId}.`,
    );
    return { posted: true, postedCommentId };
  } catch (err) {
    logger?.warn?.(
      `[code-review] Failed to upsert structured comment on #${commentTargetId}: ${err?.message ?? err}`,
    );
    return { posted: false, postedCommentId: null };
  }
}

async function postUnlessDeferred(opts, post) {
  if (opts.deferPost) return { posted: false, postedCommentId: null };
  return postReviewComment(post);
}

/**
 * Which review provider(s) raised the critical findings left after
 * grounding. Findings a chain stamped with `provider` are tallied per entry;
 * otherwise the one provider owns every critical.
 *
 * @param {{ findings: Array<object>, providerName: string,
 *   severity: { critical: number } }} args
 * @returns {Record<string, number>}
 */
function resolveCriticalByProvider({ findings, providerName, severity }) {
  if (!findings.some((f) => typeof f?.provider === 'string')) {
    return severity.critical > 0 ? { [providerName]: severity.critical } : {};
  }
  const tally = {};
  for (const f of findings) {
    if (f?.severity !== 'critical') continue;
    const name = f.provider ?? providerName;
    tally[name] = (tally[name] ?? 0) + 1;
  }
  return tally;
}

function scoreFindings(findings, providerName, haltContext) {
  const severity = countBySeverity(findings);
  const halted = hasSurvivingCritical(severity);
  return {
    severity,
    criticalByProvider: resolveCriticalByProvider({
      findings,
      providerName,
      severity,
    }),
    ...resolveHalt(halted, severity, haltContext),
  };
}

/**
 * A surviving critical halts first; else `onNoVerdict: "block"` halts a
 * review with a verdict-missing or coverage-partial degradation.
 */
function resolveHalt(
  critical,
  severity,
  { degradations, codeReviewConfig, ticketId },
) {
  if (critical) {
    return {
      halted: true,
      haltCause: 'critical',
      blockerReason: `code-review reported ${severity.critical} critical blocker(s)`,
    };
  }
  const noVerdict = resolveNoVerdictHalt({
    degradations,
    onNoVerdict: codeReviewConfig?.onNoVerdict,
    storyId: ticketId,
  });
  return noVerdict ?? { halted: false, haltCause: null, blockerReason: null };
}

/**
 * Drop findings whose file, or every instance file, matches a `skipPaths`
 * glob. An unmet criterion is the Story's, not its file's, so it always stays.
 * Config only: guidance prose cannot reach this.
 */
function applySkipPaths(findings, skipPaths) {
  if (!Array.isArray(skipPaths) || skipPaths.length === 0) {
    return { findings, skipped: 0 };
  }
  const isSkipped = globMatcher(skipPaths, { dot: true });
  const kept = findings.filter((f) => {
    if (isAcceptance(f)) return true;
    const files = findingInstances(f).map((i) => i.file);
    return !(files.length > 0 && files.every((file) => isSkipped(file)));
  });
  return { findings: kept, skipped: findings.length - kept.length };
}

/**
 * The Story's review history seam. An injected review provider runs without
 * one unless `opts.historyDeps` is given, so tests never share a history.
 */
function resolveHistoryDeps(opts, config) {
  if (opts.historyDeps) return opts.historyDeps;
  return opts.reviewProvider ? null : { config };
}

const isFirstPass = (history) => history?.runs.length === 0;

function readHistory(ticketId, historyDeps) {
  return historyDeps ? readReviewHistory(ticketId, historyDeps) : null;
}

/** An unmet criterion is judged whole, so a raise at any place settles it. */
const settles = (finding, entry) =>
  isAcceptance(entry.finding)
    ? findingId(finding) === entry.id
    : raisedAgain(finding, entry.finding);

/** How the current run settles an earlier CRITICAL it raised again, if it did. */
function settleInRun(entry, findings, reviewInput, opts) {
  const again = findings.filter((f) => settles(f, entry));
  if (again.some((f) => f.severity === 'critical')) {
    return { status: 'still-open' };
  }
  const flagged = again.find((f) => f.unverified || f.ungrounded);
  if (!flagged) return null;
  return {
    status: isAcceptance(entry.finding)
      ? goneStatus(entry, reviewInput, opts)
      : 'refuted',
    reason: flagged.unverified || flagged.ungrounded,
  };
}

/** A stored history record as a CRITICAL the verifier can re-check. */
function storedCritical({ id, finding: f }) {
  const optional = Object.entries({
    file: f.file ?? f.instances?.[0]?.file,
    line: f.line,
    claim: f.claim,
    class: f.class,
    provider: f.provider,
    category: f.category,
  }).filter(([, v]) => v != null);
  return {
    severity: 'critical',
    title: f.title ?? `Earlier CRITICAL ${id}`,
    body: f.body ?? '',
    ...Object.fromEntries(optional),
    instances: f.instances ?? [],
    carriedId: id,
  };
}

/** Reporting only: did the instance files change since the raising head? */
function instanceFilesChanged({ finding, headSha }, headRef, opts) {
  const files = (finding.instances ?? []).map((i) => i.file);
  if (files.length === 0) return false;
  try {
    const out = (opts.gitSpawnFn ?? gitSpawn)(
      opts.cwd ?? PROJECT_ROOT,
      'diff',
      '--name-only',
      headSha,
      headRef,
      '--',
      ...files,
    );
    return out?.status === 0 && String(out.stdout ?? '').trim() !== '';
  } catch {
    return false;
  }
}

/**
 * Did a non-generated file of the Story's own diff change since the raising
 * head? The diff is read at both heads, so undoing a file's change counts, and
 * a base merge counts only for a file the Story changes too.
 */
function storyFilesChanged({ headSha }, { baseRef, headRef }, opts) {
  const cwd = opts.cwd ?? PROJECT_ROOT;
  const gitSpawnFn = opts.gitSpawnFn ?? gitSpawn;
  const names = (range) => diffNameOnly({ range, cwd, gitSpawn: gitSpawnFn });
  try {
    const own = new Set(
      [headSha, headRef].flatMap((head) => names(`${baseRef}...${head}`)),
    );
    const changed = names(`${headSha}..${headRef}`).filter((f) => own.has(f));
    const deps = { cwd, gitSpawnFn, headRef };
    return stubbedPaths(changed, deps).size < changed.length;
  } catch {
    return false;
  }
}

/** How an earlier CRITICAL that is gone ended: by a change, or never real. */
function goneStatus(entry, reviewInput, opts) {
  const changed = isAcceptance(entry.finding)
    ? storyFilesChanged(entry, reviewInput, opts)
    : instanceFilesChanged(entry, reviewInput.headRef, opts);
  return changed ? 'fixed' : 'refuted';
}

/**
 * Settle every open earlier CRITICAL: re-raised, refuted in this run, or else
 * re-verified at the current head. Only a verifier refutation resolves an
 * absent one; anything else carries it into this run's findings as blocking.
 */
async function carryForward({ findings, history, reviewInput, opts, owned }) {
  const outcomes = [];
  const absent = [];
  for (const entry of earlierCriticals(history)) {
    if (entry.status !== 'open') continue;
    const inRun =
      settleOwned(entry, owned) ??
      settleInRun(entry, findings, reviewInput, opts);
    if (inRun) outcomes.push({ id: entry.id, ...inRun });
    else absent.push(entry);
  }
  const stored = absent.map(storedCritical);
  const checked = await recheckCriticals({
    findings: stored,
    reviewInput,
    opts,
  });
  const carried = [];
  absent.forEach((entry, i) => {
    const { outcome, reason } = checked.results[i];
    if (outcome === 'refuted') {
      const status = goneStatus(entry, reviewInput, opts);
      outcomes.push({ id: entry.id, status, reason });
      return;
    }
    carried.push({ ...stored[i], carried: reason, recheck: outcome });
    outcomes.push({ id: entry.id, status: 'still-open', reason });
  });
  return { ...checked, findings: [...findings, ...carried], outcomes };
}

/** A criterion this run raises is listed as its finding, not here as well. */
function earlierSection(history, outcomes, findings) {
  const now = new Map(outcomes.map((o) => [o.id, o]));
  const raised = new Set(
    findings
      .filter((f) => isAcceptance(f) && f.severity === 'critical' && !f.carried)
      .map(findingId),
  );
  const earlier = earlierCriticals(history).filter((e) => !raised.has(e.id));
  return earlier.map((e) => {
    const settled = now.get(e.id) ?? e;
    return {
      id: e.id,
      title: e.finding.title ?? null,
      instances: e.finding.instances ?? [],
      headSha: e.headSha,
      status: settled.status,
      ...(settled.reason ? { reason: settled.reason } : {}),
    };
  });
}

/**
 * Mark repeats, then carry forward the open earlier CRITICALs. Without a
 * history seam (`history` null) the findings pass through unchanged.
 */
async function applyHistory({ findings, history, reviewInput, opts, owned }) {
  if (!history) {
    return { findings, outcomes: null, earlier: [], degradations: [] };
  }
  const carry = await carryForward({
    findings: markRepeats(findings, history),
    history,
    reviewInput,
    opts,
    owned,
  });
  return {
    ...carry,
    earlier: earlierSection(history, carry.outcomes, carry.findings),
  };
}

const addVerification = (a, b = {}) =>
  Object.fromEntries(Object.entries(a).map(([k, n]) => [k, n + (b[k] ?? 0)]));

/** Best-effort: a history write failure never fails the review. */
function recordRun({
  ticketId,
  headRef,
  findings,
  outcomes,
  exhaustive,
  record,
  historyDeps,
  logger,
}) {
  if (!historyDeps) return;
  try {
    appendReviewRun(
      ticketId,
      {
        headSha: headRef,
        findings,
        earlierCriticals: outcomes,
        exhaustive,
        ...record,
      },
      historyDeps,
    );
  } catch (err) {
    logger?.warn?.(
      `[code-review] Could not record the review history: ${err?.message ?? err}`,
    );
  }
}

/**
 * The Story's recorded llm-review selection steers every round, so a retry
 * from another host's shell still reviews through the same CLI.
 */
function storyChainOpts(storyId, config, logger) {
  return { providerOpts: { 'llm-review': { storyId, config, logger } } };
}

/** The injected review provider, else the configured chain. */
function buildReviewProvider(opts, { codeReviewConfig, config, ticketId }) {
  const { createReviewProviderFn = createReviewProvider, logger } = opts;
  return (
    opts.reviewProvider ??
    createReviewProviderFn(
      codeReviewConfig,
      storyChainOpts(ticketId, config, logger),
    )
  );
}

async function executeReviewPipeline({ opts, config, envelope }) {
  const {
    provider,
    logger,
    upsertCommentFn = upsertStructuredComment,
    renderFindingsFn = renderFindings,
  } = opts;
  const { scope, ticketId, baseRef, headRef, commentTargetId } = envelope;

  const codeReviewConfig = config?.delivery?.codeReview ?? null;
  const reviewProvider = buildReviewProvider(opts, {
    codeReviewConfig,
    config,
    ticketId,
  });
  const providerName = resolveProviderName(codeReviewConfig, reviewProvider);
  // One host for the verifier, the sweep and the recheck.
  opts = withReviewHost(opts, reviewProvider);

  logger?.info?.(
    `[code-review] Running ${providerName} adapter for Story #${ticketId} (${baseRef}...${headRef})...`,
  );

  const guidance = loadReviewGuidance({
    codeReviewConfig,
    root: opts.cwd ?? PROJECT_ROOT,
  });
  // One history snapshot drives both the first-pass decision and carry-forward.
  const historyDeps = resolveHistoryDeps(opts, config);
  const history = readHistory(ticketId, historyDeps);
  const baseInput = buildReviewInput({
    opts,
    scope,
    ticketId,
    baseRef,
    headRef,
    firstPass: isFirstPass(history),
  });
  const owned = resolveOwnedRules({ config, opts, baseRef, headRef });
  const reviewInput = {
    ...baseInput,
    ...owned.input,
    effort: resolveReviewEffort(
      baseInput.depth,
      codeReviewConfig?.effortByDepth,
    ),
    guidance: guidance.guidance,
    declaredWeakenings: readDeclaredWeakenings(
      opts.cwd ?? PROJECT_ROOT,
      baseRef,
      headRef,
    ),
    invokeTimeoutMs: codeReviewConfig?.invokeTimeoutMs,
    maxChunkChars: codeReviewConfig?.maxChunkChars,
  };

  const { rawFindings, accepted } = await reviewWithAcceptance({
    review: () => reviewProvider.runReview(reviewInput),
    reviewInput,
    opts,
  });
  if (!Array.isArray(rawFindings)) {
    throw new TypeError(
      `[code-review] Review provider "${providerName}" returned a non-array; expected Finding[].`,
    );
  }

  const promptMessages = await resolvePromptMessages(
    reviewProvider,
    reviewInput,
    logger,
  );

  // Degraded gates ride beside the findings, never inside them.
  const vetted = await vetFindings({
    findings: [...mergeFamilies(rawFindings), ...accepted.findings],
    reviewInput,
    opts,
    degradations: [
      ...(await collectProviderDegradations(reviewProvider, logger)),
      ...accepted.degradations,
      ...(guidance.degradation ? [guidance.degradation] : []),
    ],
  });
  const skip = applySkipPaths(vetted.findings, codeReviewConfig?.skipPaths);
  const checked = applyOwnedRules(skip.findings, owned);
  const swept = await sweepClasses({
    findings: checked.findings,
    reviewInput,
    opts,
    config,
  });
  const carry = await applyHistory({
    findings: swept.findings,
    history,
    reviewInput,
    opts,
    owned,
  });
  const { findings } = carry;
  const degradations = [
    ...vetted.degradations,
    ...swept.degradations,
    ...carry.degradations,
  ];
  const verification = addVerification(vetted.verification, carry.verification);
  const scored = scoreFindings(findings, providerName, {
    degradations,
    codeReviewConfig,
    ticketId,
  });
  const report = renderFindingsFn({
    scope,
    ticketId,
    baseRef,
    headRef,
    findings,
    provider: providerName,
    promptMessages,
    degradations,
    verification,
    acceptance: accepted.tally,
    skipped: skip.skipped,
    ownedByChecker: checked.owned,
    earlierCriticals: carry.earlier,
  });
  recordRun({
    ticketId,
    headRef,
    findings,
    outcomes: carry.outcomes,
    exhaustive: reviewInput.exhaustive,
    record: owned.record,
    historyDeps,
    logger,
  });

  const { posted, postedCommentId } = await postUnlessDeferred(opts, {
    upsertCommentFn,
    provider,
    commentTargetId,
    report,
    logger,
  });

  return {
    status: 'ok',
    severity: scored.severity,
    findings,
    providerName,
    report,
    posted,
    postedCommentId,
    commentTargetId,
    halted: scored.halted,
    haltCause: scored.haltCause,
    criticalByProvider: scored.criticalByProvider,
    ...degradationEnvelope(degradations),
    verification,
    acceptance: accepted.tally,
    blockerReason: scored.blockerReason,
    ...owned.record,
  };
}

export async function runCodeReview(opts = {}) {
  const { resolveConfigFn = resolveConfig } = opts;

  const config = resolveConfigFn();
  const envelope = resolveStoryScope(opts, config);

  return executeReviewPipeline({ opts, config, envelope });
}

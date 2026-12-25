/**
 * The Story-scope review as close posts it, once the pull request exists: the
 * review the handoff held when its diff digest is the pushed diff's — a
 * base-sync merge that moves only offsets keeps the digest — and it judged the
 * Story's current acceptance items, else one computed
 * here over the pushed SHA. Every non-degraded review close computes is
 * deposited before it posts, so a retry on the same diff adopts it.
 */

import { postReviewComment } from '../code-review.js';
import {
  buildReviewDeposit,
  depositAsComputedReview,
  probeHeldReviewDiff,
  resolveRefSha,
  writeReviewDeposit,
} from '../review-deposit.js';
import { readStoryContract } from '../story-contract.js';
import { upsertStructuredComment } from '../ticketing.js';
import {
  computeStoryScopeReview,
  runStoryScopeReview,
  settleStoryScopeReview,
} from './phases/code-review.js';

function resolveBranchSha({ cwd, storyBranch, gitSpawnFn }) {
  return resolveRefSha({ cwd, ref: storyBranch, gitSpawnFn });
}

/** Deposit a computed result; a failed write is a warning, never a failure. */
function depositReview(args, held, result) {
  if (!result || result.degraded || !held.diffDigest) return;
  const { writeDepositFn = writeReviewDeposit, progress } = args;
  try {
    const deposit = buildReviewDeposit({
      storyId: Number(args.storyId),
      headSha: held.sha,
      baseRef: held.baseRef,
      diffDigest: held.diffDigest,
      result,
    });
    writeDepositFn(deposit, { config: args.config });
  } catch (err) {
    progress(
      'REVIEW',
      `⚠️ Could not deposit the Story-scope review: ${err?.message ?? err}`,
    );
  }
}

/**
 * The held review of `sha`, adopted or computed, unposted.
 *
 * @returns {Promise<object>}
 */
async function reviewOf(args, sha) {
  const contract = await readStoryContract(args);
  const { baseRef, diffDigest, deposit } = probeHeldReviewDiff({
    ...args,
    sha,
    acceptanceItems: contract?.acceptance,
  });
  if (deposit) {
    args.progress('REVIEW', '♻️ Adopting the deposited review; none computed.');
    return depositAsComputedReview(deposit);
  }
  const computed = await computeStoryScopeReview({
    ...args,
    contract,
    headRef: sha,
    deferPost: true,
  });
  depositReview(args, { sha, baseRef, diffDigest }, computed.result);
  return computed;
}

const postDeferred = (post) =>
  postReviewComment({ ...post, upsertCommentFn: upsertStructuredComment });

/**
 * Review the pushed SHA on its open pull request; the branch name only when no
 * SHA or PR number is known.
 *
 * @param {{ cwd: string, storyId: number, storyBranch: string,
 *   baseBranch: string, prUrl: string, prNumber: number|null, provider: object,
 *   runCodeReviewFn: Function, gitSpawnFn: Function, progress: Function,
 *   config?: object, readDepositFn?: Function, writeDepositFn?: Function,
 *   postReportFn?: Function }} args
 */
export async function reviewAfterPrOpen(args) {
  const { storyId, prUrl, prNumber, provider, progress } = args;
  const sha = resolveBranchSha(args);
  if (prNumber == null || !sha) return await runStoryScopeReview(args);
  return await settleStoryScopeReview({
    computed: await reviewOf(args, sha),
    storyId,
    prUrl,
    prNumber,
    provider,
    progress,
    postReportFn: args.postReportFn ?? postDeferred,
  });
}

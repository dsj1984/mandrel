import { recordStoryBlock } from './story-block.js';

/**
 * Fail closed when the repository remote cannot be verified. The Story is
 * blocked before lease/branch/worktree mutation so a host that misses the
 * result envelope cannot strand an executing Story.
 */
export async function handleRemoteVerificationFailure({
  provider,
  storyId,
  remote,
  dryRun = false,
}) {
  if (remote?.remoteVerified) return;
  const message =
    `[single-story-init] remote verification failed for Story #${storyId}: ` +
    `${remote?.detail ?? 'origin is unavailable'}`;
  if (!dryRun) await recordRemoteBlock(provider, storyId, message);
  throw new Error(message);
}

async function recordRemoteBlock(provider, storyId, message) {
  await recordStoryBlock({
    provider,
    storyId,
    source: 'single-story-init',
    heading: 'Remote verification blocked delivery',
    message,
    block: { reason: 'remote verification failed', phase: 'init' },
  });
}

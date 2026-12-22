/**
 * Story authoring guidance the story-author prompt cites — prose on how to
 * think about a slice, deliberately not a number that scores it. Stated once
 * so no second copy drifts.
 */

/** Cohesion, not size, is the only sizing test. */
export const DELIVERABLE_GRANULARITY_GUIDANCE = Object.freeze({
  definition:
    'A Story is a **capability slice a frontier model delivers and self-verifies in one pass**: one coherent change with one reason to exist, not one module or file. A remediation sweep over one subsystem is one Story, and so is a broad cutover whose sites all change for the same reason. File count, Spec length and acceptance count never decide a split.',
  singleConsumerRule:
    'A Story that only feeds one sibling and earns no slot **merges into that sibling**. Each Story costs a branch, a PR, a review and a CI run.',
});

export const AUTHORING_ALTITUDE_GUIDANCE = Object.freeze({
  altitude:
    '`acceptance[]` and `verify[]` are the **binding contract**. `changes[]` and `references[]` are a sketch the deliverer may revise, so an acceptance item asserts observable behavior, never an internal helper name or a private path.',
  newFileContract:
    'A path named in `goal`, `acceptance` or `verify` that does not exist on the base branch also goes in `changes[]`.',
});

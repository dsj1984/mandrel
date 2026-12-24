// The base lookup `resolveRunScope` makes before any baseline is read, answered
// for a suite that fakes git: `origin/main` resolves, and its merge base with
// HEAD is `mergeBase`. `null` for any other command, so the suite's own fake
// keeps deciding what `show` and `log` return.

export function answerBaseLookup(args, mergeBase = 'main') {
  if (args?.[0] === 'merge-base') {
    return { status: 0, stdout: `${mergeBase}\n`, stderr: '' };
  }
  if (args?.[0] === 'rev-parse' && args.includes('--verify')) {
    return { status: 0, stdout: `${mergeBase}\n`, stderr: '' };
  }
  return null;
}

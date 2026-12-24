# ADR 20261224-maintainability-gate-retired: The maintainability index gates nothing; each remaining gate measures one clear thing

**Status:** Accepted
**Date:** 2026-12-24
**Surface:** `lib/migrations/steps/retire-maintainability-gate.js`
**Story:** #6451
**Supersedes:** [`20260424-596a`](20260424-596a.md)

### Context

The maintainability index of a file is an average over its functions, so
removing a small clean function lowers the score although nothing got worse.
Measured on this repository on 2026-12-24:

- On a one-in-three sample of its files, deleting one top-level function would
  have failed the gate in 568 of 2,194 cases.
- Appending five functions that only `return 1` raised the score in 313 of 316
  files.
- In a replay of the last 41 merges, the 4 that failed the baseline comparison
  all failed on this index, and 3 of them mostly deleted code.
- The baseline file was edited in 31 of those 41 merges.

The gate cost a commit on most Stories, stopped the changes that were wanted
most, and could be passed by padding a file.

### Decision

- **The index is no longer a gate, a floor, a baseline, a preview, a close
  write-back or a nightly re-score.** Nothing prints it in its place.
- **The cyclomatic ceiling, CRAP, duplication and coverage stay.** Each measures
  one thing a reader can act on.
- **CRAP is its own gate.** That part of `20260424-596a` still holds: it has its
  own baseline and config block, tracked methods ratchet, and a new method must
  stay under `newMethodCeiling`.
- **The cyclomatic check scans what the CRAP gate scans**, through
  `delivery.quality.gates.crap.targetDirs` and `ignoreGlobs`. It used to borrow
  the retired gate's. A committed `baselines/cyclomatic.json` over a scope that
  matches no file fails, because it would otherwise pass every change.
- **The scoring kernel stays** ([`20260426-829a`](20260426-829a.md)): CRAP and
  the cyclomatic check read it.
- **A base sync removes a baseline file the base branch removed**, so a branch
  that was open when a baseline is retired merges without help.

### Consequences

Deleting well-scoring functions needs no maintainability edit or acceptance,
because nothing scores it any more. The gates that stay may still judge the
deletion and update their own rows: the handoff drops the CRAP rows of the
methods that are gone, and the row of a dead export that was deleted goes too;
in a file that holds a clone the duplication percentage can be re-recorded,
because the clone is now a larger share of the file; and in a partly covered
file the coverage percentage can fall, which that gate's `tolerance` judges.

A file can now drift towards many mediocre functions without a gate saying so.
Review and the clean-code audit are where that is judged.

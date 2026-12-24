# ADR 20261224-duplication-scored-from-git: The duplication gate scans the branch and its merge base, and commits no rows

**Status:** Accepted
**Date:** 2026-12-24
**Surface:** `.agents/scripts/lib/baselines/duplication-two-sided.js`
**Story:** #6474

### Context

The gate compared committed rows with the base's committed rows, so somebody
had to keep them true. Measured on this repository on 2026-12-24:

- 40 of the 59 committed rows had a wrong line count, although every handoff
  re-scored and committed them, close scanned again, and a nightly job
  re-scored the whole tree.
- With jscpd 5 one scan takes 0.3 s and 59 MB, and laying out the base tree
  takes 0.1 s. With jscpd 4 a scan took 10 to 12 s and over 550 MB, which is
  why the rows were committed in the first place.
- Replaying the last 41 merges with the rule below would have failed none.

### Decision

- **One run scans both trees**: the files in the checkout, and the merge base
  of `HEAD` with the base branch, laid out in a temp folder. The rule compares
  duplicated lines per file, as
  [`20261017-5755b`](20261017-5755b.md) set it.
- **The base tree is laid out under the names its files have at `HEAD`.** jscpd
  pairs every copy with the first file in path order, so a rename alone can move
  a count; with one set of names it cannot.
- **A branch that only deletes lines passes the per-file rule**, because
  deleting the file others were paired with, or the lines between two fragments,
  can make a count rise although nothing was copied.
- **A file the branch adds is held to the floor alone.** The file it was copied
  from gains a clone and is judged.
- **The gate fails closed**: no merge base, an unreadable base tree or no jscpd
  5 exits 3 and names the fix.
- **A commit body line accepts a rise.** There is no file whose refresh could
  carry the acknowledgement of
  [`20260906-5160b`](20260906-5160b.md), so
  `Baseline-refresh: duplication` in a branch commit body accepts the rises that
  commit's own tree holds.
- **jscpd 5 only.** The forked child, its heap key, the baseline file with its
  updater, the handoff and close re-scores, the scan beside preflight and the
  nightly re-score are gone.

### Alternatives considered

- **Keep the rows and fix them more often.** Rejected: three writers already
  did, and every one of their commits had to be merged, carried and re-checked.
- **jscpd's own `--baseline-from-ref`.** Rejected: it reports new clone pairs,
  not lines per file, so an existing copy that grows, the tolerance and the
  floor have no place in it.
- **`git archive` for the base tree.** Rejected: it honours `export-ignore`, so
  a project could hide files from the base side only, and it fails on a folder
  the base does not have.

### Consequences

- The check needs full history and installed dependencies wherever it runs.
- The floor stays at 5.9 % while the tree measures 5.1 %. The ratio also goes up
  when clone-free lines are deleted, and the per-file rule now catches a rise
  below the floor.
- CRAP and coverage keep their committed rows: measuring them needs a suite run.

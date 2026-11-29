# Archived design patterns — 2026-11

Retired narrative relocated verbatim out of [`docs/patterns.md`](../patterns.md)
by Story #6182. It describes the in-process Epic runner, which the repository
no longer implements.

**Archived, not deleted.** The text below is word-for-word as it stood in
`docs/patterns.md` § Coordinator-plus-Phases Decomposition at
`mandrel-v2.130.0`. No prose was rewritten, summarized, or reordered.

**Still-live guidance stays in the live doc.** The coordinator-plus-phases
convention itself — the uniform phase signature, the sibling `phases/`
directory and its exemplars — is stated in
§ Coordinator-plus-Phases Decomposition of [`docs/patterns.md`](../patterns.md).
Read the live doc for what applies; read this file for the record of what
motivated it.

---

## Coordinator-plus-Phases Decomposition: the epic-runner origin (retired)

### Problem

`.agents/scripts/lib/orchestration/epic-runner.js` was a 600+ line
monolith. It composed the collaborator factory **and** implemented five
sequential workflow steps (smoke-test, snapshot, build-wave-dag,
iterate-waves, finalize) in-place. Any change to one step meant editing
a single long function; the surface was hostile to unit-testing each
step independently, and the cyclomatic complexity made new conditional
branches risky.

The in-process epic-runner coordinator that motivated the pattern was
deleted wholesale (PR #3936 — the host-LLM-drives-CLIs model superseded it),
and nothing survives under `lib/orchestration/epic-runner/`. The decomposition
layout it established is the live convention: the working exemplars are
`lib/orchestration/single-story-close/phases/` and
`lib/orchestration/git-cleanup/phases/`.

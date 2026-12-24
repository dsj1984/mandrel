---
description: >-
  The deliver path's one bundled framework read: dispatch decision, engine
  invariants, review depth, the one handoff command, the credited full-suite
  run, and the terminal envelope contract.
---

# Deliver digest (read once per session)

> **Bundle, not a procedure.** [`deliver-story.md`](deliver-story.md) is still
> the steps; this file bundles the material they reference. Situational
> material stays on demand in
> [`deliver-story-reference.md`](deliver-story-reference.md) and
> [`deliver-reference.md`](deliver-reference.md), read only when routed.

## 1. Dispatch — where the engine runs

Read `stories[].dispatchMode` from the `resolve-stories.js` envelope. One
rule produces it:

1. **Run topology.** A one-Story run is `inline` (the router's own session)
   whatever its shape — isolation only matters against a *concurrent*
   sibling.
2. **Every other run is `subagent`**, whatever each Story's shape.

`inline` drops only the `story-worker` boot. **`subagent` and `inline` run the same engine**: same gates,
same PR to `main`, same envelope.

## 2. Engine invariants

| Trait | Contract |
| --- | --- |
| Ticket type | `type::story` only — `resolve-stories.js` validates it |
| Branch | `story-<id>`, seeded from `project.baseBranch` (`main`) |
| Merge target | `main` via PR (squash + required checks) — never a direct push |
| Gates | Run in one place, the handoff (§ 5), whatever the route; close trusts a `ready` one and else runs it itself |
| State | Only via `update-ticket-state.js --ticket <id> --state <state>` |
| Paths | Prefix every path-based tool with the absolute `workCwd` — `cd` does not scope them |

**Land or block.** Worktree → `story-<id>` → handoff → PR to `main` is
the only sanctioned landing.

## 3. Review depth — read off the diff

A Story's first held review is always **deep**. A later round's depth comes
from its own three-dot change set (`review-depth.js`): a sensitive
`audit-rules.json` path → deep, else by size. No ticket or dispatch mode moves
it.

## 4. Who judges the Story

The worker does not grade its own work. The handoff runs the Story's scoped
`verify[]` entries, and the held review judges every `acceptance[]` item in
one fresh, read-only call beside the bug review: given the criteria, the refs
and any waivers, never the worker's account. An unmet item is a CRITICAL
naming it, verified, capped (`delivery.codeReview.maxRounds`, default 2) and
overridden like any other.

- **Waiver.** `Verify-waiver: <command> — <reason>` on a line of a branch
  commit skips an entry that cannot pass for a reason outside the change. The
  envelope lists it; the reviewer reads it as a claim.
- **App check.** A project shipping `.claude/skills/verify/SKILL.md` whose
  screens the change touches needs `--app-check checked|not-possible
  --app-evidence "<text>"`, refused at once without them.

## 5. The one credited run — `story-handoff.js`

After the last implementation commit the worker runs **one** command:

`node <main-repo>/.agents/scripts/story-handoff.js --story <storyId> --cwd <workCwd>`

`ready` (exit 0) → hand off. `fix-required` (exit 2) → a finding, a red or
deferred suite, a red `verify[]` entry, a base-merge conflict, a push to fix
or a CRITICAL: fix, commit, re-run; labels untouched. `blocked` (exit 1) → only a remote-refused
push, an unreachable remote, an unconfirmed base branch, an unregistered
merge driver, `review-cap`, `light-scope` or `host-resources` (exit 77): it flips
`agent::blocked` and posts `friction`. `light-scope` is a light-path receipt
whose committed diff outgrew the light path, measured first on every run: run
the envelope's `nextCommand` (`/mandrel-plan <id>`), not the handoff again. A re-run skips every check that already passed over this content with this command. Past the sync ceiling → **background**, explicit timeout: parallel-tooling Rule 2.

1. **Base merge:** merge `origin/<baseBranch>` into the Story branch
   **first**, ahead of every check: close's base-sync then no-ops. A config
   naming another base than init did is refused before it.
2. **Preflight — blocking.** Fast lane: test-weakening, `delivery.handoff.firstChecks`,
   `check-baselines`; a finding stops there. Then `typecheck`/`lint`/`format`
   (a push hook replays them), `quality-preview.js --crap-floor` (a floor breach
   stops before the suite; a same-HEAD re-run accepts it), each ratchet; one
   `fix-required` lists all: [`deliver-reference.md`](deliver-reference.md) § Preflight.
   Then one `baseline-refresh:` commit **banks** what the branch lowered
   (context-budget, dead exports, cyclomatic), ahead of the suite; a later
   round that needs a row again gets it back, up to the base's.
3. **`verify[]`**, scoped entries only: one `fix-required` names every
   failure.
4. **One depositor** (`suiteOfRecord: ci`: CI's), by one predicate — coverage or CRAP gate on **and** a `captureScript`:
   - **Capture-active** →
     `node <main-repo>/.agents/scripts/coverage-capture.js --cwd <workCwd>`,
     behind the full-suite lock. Signal: `Wrote content-digest capture
     stamp`. No second `npm test`.
   - **Otherwise** → `node <main-repo>/.agents/scripts/evidence-gate.js
     --standalone --scope-id <storyId> --gate test --worktree <workCwd> -- npm test`;
     a predicted capture skip runs `testChanged --changed-since` the
     merge-base, else says why. Signal: `✓ test passed`.
5. **Seat.** `--seat-missing` (`seated: N`): CRAP and capture-path coverage
   here (stale CRAP rows go before step 2), committed `chore(baselines): baseline-refresh:
   …`; then post-capture checks: `quality-preview-crap` and `check-baselines`,
   then `delivery.handoff.postSeatChecks`. Children get `MANDREL_HANDOFF_STEP`.
6. **Push** `story-<id>`; the remote ref must equal HEAD.
7. **Held review**, after a clean preflight: a CRITICAL skips or aborts 3–4.
   Fix, commit, re-run: the next review runs **beside** preflight, and a
   repeat CRITICAL ends the run at once; `blocked` (`review-cap`) once a CRITICAL repeats
   `maxRounds` times, or at 2× — [`deliver-reference.md`](deliver-reference.md) § Held review.

A pass is keyed on content and command, never a commit: a commit of only
baseline rows voids none. It
reads the **output**, not the exit code: no signal deposits nothing. Seat order, runner shapes:
[`deliver-reference.md`](deliver-reference.md) § Credited run.

`verify[]` is scoped entries **plus** this one run: an entry that is a
full-suite command is reported credited against the same record, never
respawned.

## 6. Terminal envelope — the return contract

`single-story-close.js` emits exactly one envelope on stdout between
`--- STORY DELIVER TERMINAL ---` markers, schema-validated against
[`story-deliver-terminal.schema.json`](../../schemas/story-deliver-terminal.schema.json)
— the SSOT; relay it verbatim.

| `status` | Exit | Meaning | You do |
| --- | --- | --- | --- |
| `landed` | 0 | PR merged, `agent::done`, tail ran (`tail.*: false` degrades the report, not the land) | Relay it. |
| `pending` | 3 | **Resumable, not a failure** — the bounded wait expired healthy, or a human owns the merge. Nothing was mutated. | Run `nextCommand`. Each beat: run every `confirm[]` verbatim. |
| `blocked` | 1 | `blocked.blockClass` names it, `blocked.recovery` who clears it | `agent` (stays `agent::closing`) → fix, push, resume; `operator` → relay, pause (`handoff-blocked`: the handoff blocked, § 5) |
| `failed` | 1 | A phase crashed; `phase` names which | Diagnose, fix, re-run close. `close-validation`: every handoff finding; fix, commit, run `nextCommand` (the handoff). `base-sync` conflict (files in `failure.reason`): resolve in `workCwd`, commit, run `nextCommand`; block only if you cannot |

Required fields: `kind` (`story-deliver-terminal`), `storyId`, `status`,
`phase` (where it stopped), `elapsedSeconds`, `nextCommand`. `gates`
reports every gate as `passed` / `failed` / `skipped` / `deferred` — a skipped gate is
never omitted, so a missing gate never reads as passing.

## 7. When to leave this file

Unclear state / a re-run refusal → `deliver-recover.js --story <id>` (boot
runs it on stalled Stories).
Lease, worktree scope; sequencing → [`deliver-story-reference.md`](deliver-story-reference.md) and
[`deliver-reference.md`](deliver-reference.md). After the PR opens, loop to
`landed`: [`deliver-story.md` § Drive to merge](deliver-story.md#drive-to-merge).

# ADR 20261224-coordination-channel-removed: Parallel Stories are kept apart by the dispatch guards, not by a channel of event comments

**Status:** Accepted
**Date:** 2026-12-24
**Surface:** `.agents/scripts/lib/wave-runner/footprint.js`
**Story:** #6456
**Supersedes:** [`20261128-6183b`](20261128-6183b.md)

### Context

The coordination channel posted typed events as issue comments, and init, the
handoff and close each read the repository's recent comments for events that
concerned their Story. Nothing gated on what they read. Measured in this
repository:

- In the 31 days to 2026-12-24 it carried 117 events: 113 automatic `landed`
  notices, 3 `decision` and 1 `plan-change`. The base-health and freeze kinds
  were never used.
- With the channel switched off, 8 of the 66 `gh` calls of a simulated
  delivery go away. A busier repository saves more, because each read pages
  through every recent comment.

Almost nobody wrote to the channel and nothing acted on it, while every
delivery paid for it.

### Decision

- **The channel is removed whole:** the command, the library, the schema, the
  inbox reads, the automatic events, the config block, the label and the
  webhook event. `mandrel update` takes the config out.
- **What keeps parallel Stories apart stays as it was.** Dependency edges order
  Stories; the footprint guard at dispatch holds back a Story whose files an
  in-flight one is changing; the assignee lease stops two clones from
  delivering one Story; and the handoff and close merge the base branch, which
  brings in what a sibling landed.
- **`/mandrel-orchestrate` tells owners directly.** It messages the sessions on
  its host about a red base and again when the fix lands, and reports an owner
  it cannot reach. The inventory reports each base change once.

### Consequences

- An operator on another machine is not told that the base is red. The base
  branch's checks and the Story's PR show it.
- Event comments already on issues stay, and nothing reads them.
- A new channel between deliveries needs a reader that acts on it, and a record
  that supersedes this one.

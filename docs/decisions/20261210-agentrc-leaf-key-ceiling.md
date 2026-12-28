# ADR 20261210-agentrc-leaf-key-ceiling: The agentrc leaf-key ceiling is a brake, and each raise names what the key could not be derived from

**Status:** Accepted
**Date:** 2026-12-10
**Surface:** `scripts/lib/agentrc-key-ceiling.js`
**Story:** #6342
**Supersedes:** the ten per-raise entries from `20261108-6031` to `20261201-6229`.

### Context

From 160 onward every raise of the `.agentrc` leaf-key ceiling became its own
ADR. Each restated the rule and named the new ceiling in its heading, so a
figure went stale as soon as the next raise or removal landed
(`20261201-6229` still said 178 after the ceiling fell to 177), and the index
filled with rows that differed only by key.

### Decision

- **The rule.** The ceiling is a brake, not a ledger. A change that adds a leaf
  key removes a key it displaces or raises the ceiling, and the raise names the
  existing source of truth the new key could not be derived from: a tool's own
  config, the scorable-extension list, the package manifest, an existing gate
  key. A value that derives from one of those is derived, never declared
  ([`20260918-5382`](20260918-5382.md)).
- **The live value** is `AGENTRC_LEAF_KEY_CEILING` in
  `scripts/lib/agentrc-key-ceiling.js`. This entry states no ceiling in its
  heading or index row; the figure after each line below is the ceiling that
  change set.
- **One ledger.** The next raise or removal adds a line below instead of a new
  entry. Raises up to 159 stay as notes in `20260918-5382`.

### Keys from 160 onward

- `delivery.quality.gates.crap.previewScope` (Story #6031, 160): who answers
  for row drift outside the diff; the diff, the baseline, `tolerance` and
  `newMethodCeiling` cannot say.
- `delivery.orchestrate.requeueCommand`, `releaseVeto` (Story #6040, 165,
  recorded in [`20261110-6040`](20261110-6040.md)): how this repository re-queues a PR and which label
  and command veto a release.
- `delivery.close.revalidateAfterBaseSync`, `revalidateCiChecks`,
  `revalidateAlwaysPaths` (Story #6050, 168):
  `github.branchProtection.requiredChecks` always resolves to a non-empty
  default and carries local argv, so it cannot say which checks the consumer
  named; the always-revalidate set is a consumer judgement about whole-repo
  invariants.
- `delivery.quality.gates.crap.untestableWiringGlobs` (Story #6068, 169): which
  files no test can load is a consumer judgement; `ignoreGlobs` drops a file
  from scoring altogether.
- `delivery.handoff.firstChecks` (Story #6099, 170): which checks are cheap and
  deterministic is the consumer's judgement; `postSeatChecks` runs after the
  seat by design.
- `delivery.environments` (Story #6108, 171; an open map counts once): which
  machines an operator delivers on, their capacity and their launch argv are
  operator facts.
- `delivery.routing.sessionTitles` (Story #6119, 172): whether an operator
  wants their session renamed is a per-operator preference no repository,
  manifest or host setting records.
- `delivery.dispatchModels` (Story #6137, 173): a model alias no environment
  uses as its default is in no environment entry, the manifest or Claude Code,
  which publishes no alias list.
- `delivery.codeReview.invokeTimeoutMs`, `maxChunkChars` (Story #6156, 175):
  how long a review call takes depends on the consumer's model, account tier
  and diff shape, which no CLI config, manifest or gate key holds. Defaults are
  600000 ms and 80000 characters (down from 200,000), and a timed-out slice of
  two or more files is re-reviewed once as two halves whose no-verdict reason
  names both keys.
- `github.coordination.enabled`, `trustedAuthors` (Story #6157, 177):
  `github.notifications.webhookEvents` governs only the webhook mirror and
  `MANDREL_COORDINATION_DISABLED` is per-process; `author_association` is not
  always the right trust set, and `github.operatorHandle` holds one handle. The
  channel is recorded by [`20261128-6183b`](20261128-6183b.md).
- `delivery.quality.ratchets.coveredByCi` (Story #6229, 178): whether a
  required CI job runs a ratchet lives behind workflow and task-runner
  indirection, and the preflight cannot observe CI the way `coveredByLint`
  observes lint.
- Removed `delivery.codeReview.autoFixSeverity` (Story #6263, 177): it had no
  reader but its own default ([`20261204-6263`](20261204-6263.md)).
- `delivery.handoff.earlyReview` (Story #6351, 178): whether fewer handoff
  runs are worth extra review computations is a consumer cost preference that
  no gate, review or routing key records.
- `planning.guidanceFile` (Story #6358, 179): which file holds a project's
  planning rules is consumer layout, and `project.docsContextFiles` is docs
  context read digest-first, which never reaches the story-author prompt.
- `github.notifications.blockedCommand.cmd`/`args` (Story #6384, 181): how a
  consumer wants to hear that a Story is blocked is its own choice, and no
  existing key or tool config records it; the webhook channel cannot stand in,
  because its URL is a secret that some hosts, such as a cloud session, must
  not hold.
- `delivery.quality.gates.coverage.newFileMinimum` (Story #6402, 182): the bar
  a new file must meet is a per-component policy distinct from the rollup
  floor; `floors["*"]` is a repo-wide average and cannot express it.
- Removed `delivery.acceptanceEval.maxRounds` and
  `delivery.routing.ceremonyProfile`, added `delivery.codeReview.maxRounds`
  (Story #6410, 181): the round cap moved to the review it bounds
  ([`20261221-6410`](20261221-6410.md)).
- Removed `delivery.quality.gates.maintainability` and its nine leaf keys
  (Story #6451, 172): the gate is retired
  ([`20261224-maintainability-gate-retired`](20261224-maintainability-gate-retired.md)).
- Removed `delivery.quality.autoRefresh.enabled` (Story #6452, 171): it had no
  reader, so it switched nothing.
- Removed `delivery.environments` and `delivery.dispatchModels` (Story #6455,
  169): the dispatch command and board that read them are gone
  ([`20261128-6183a`](20261128-6183a.md)).
- Removed `github.coordination.enabled` and `trustedAuthors` (Story #6456,
  167): the channel they configured is gone
  ([`20261224-coordination-channel-removed`](20261224-coordination-channel-removed.md)).
- Removed `delivery.feedbackLoop.retroProposals` (Story #6457, 166): the filer
  it switched is gone
  ([`20261224-friction-stays-local`](20261224-friction-stays-local.md)).
- Removed `delivery.quality.gates.duplication.scanHeapMb` and `baselinePath`
  (Story #6474, 164): jscpd 5 scans outside Node, and no rows are committed
  ([`20261224-duplication-scored-from-git`](20261224-duplication-scored-from-git.md)).
- Removed `delivery.ci.blockOnAdvisoryFailure`, `advisoryAllowlist` and
  `rerunAdvisory` (Story #6469, 161): required checks are the only merge gate
  ([`20261206-ci-gates-only-protection`](20261206-ci-gates-only-protection.md)).
- Removed `delivery.close.revalidateAfterBaseSync`, `revalidateCiChecks` and
  `revalidateAlwaysPaths` (Story #6476, 158): what close does after a base merge
  is one rule, and GitHub names the required checks.
- Removed `delivery.refactorStage.enabled` (Story #6532, 157): it had no
  reader, so it switched nothing.
- `delivery.deliverRunner.cloudConcurrencyCap` (Story #6543, 158): how many
  cloud sessions one run may keep busy is a limit of the operator's account.
  `concurrencyCap` cannot supply it, because it is sized to one machine that
  every worker shares
  ([`20261228-cloud-session-workers`](20261228-cloud-session-workers.md)).

### Consequences

A raise costs one line here, and a reviewer reads every earlier reason in one
place. The ten superseded entries keep their identifiers, collapsed, with
their full text at `mandrel-v2.140.0`.

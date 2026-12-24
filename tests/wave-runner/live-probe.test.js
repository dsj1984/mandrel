/**
 * Probe mode exists to delete hand-maintained accounting from the `/mandrel-deliver`
 * beat: the host LLM used to re-seed `--done` and count `--in-flight` by
 * following prose, and every one of those transcriptions was a chance to
 * silently wedge a run or double-dispatch a Story.
 *
 * These tests pin the properties that make the footgun structurally
 * impossible rather than merely documented:
 *
 *   1. `done` and `inFlight` are DERIVED from live labels / issue state, with
 *      no `--done` / `--in-flight` supplied.
 *   2. A foreign blocker that already landed lands in `done[]` (the cross-run
 *      resolution), while an open one keeps gating (`dropForeign: false`).
 *   3. `epilogueDue` is true exactly when every listed Story is done.
 *   4. Probe mode feeds the SAME cycle (2) / wedge (3) exits as flag mode —
 *      one kernel, two adapters.
 *   5. A **dispatched-but-unlabelled** Story holds its slot and is not handed
 *      back.
 *   6. An **`agent::blocked`** Story ends the loop (exit 4) instead of being
 *      polled forever.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createProbeContext,
  probeLiveState,
  validateProbeFlags,
} from '../../.agents/scripts/lib/wave-runner/live-probe.js';
import { GitHubProvider } from '../../.agents/scripts/providers/github.js';
import {
  runProbedStoriesWaveTick,
  runStoriesWaveTick,
} from '../../.agents/scripts/stories-wave-tick.js';
import '../helpers/local-session-env.js';

const CONFIG = { delivery: { deliverRunner: { concurrencyCap: 3 } } };

function storyBody({ changes = [], blockedBy = null } = {}) {
  const lines = [
    '## Goal',
    'Do the thing.',
    '',
    '## Changes',
    ...changes.map(
      (p) => `- {"path":"${p}","assumption":"refactors-existing"}`,
    ),
    '',
    '## Acceptance',
    '- [ ] it works',
    '',
    '## Verify',
    '- npm test (unit)',
  ];
  if (blockedBy) lines.push('', '---', `blocked by #${blockedBy}`);
  return lines.join('\n');
}

/**
 * Build a stub provider over a plain `{ id: issue }` map.
 *
 * `native: []` keeps the dependencies API out of the way so each test states
 * its edges in exactly one place (the body footer) unless it is specifically
 * exercising native-edge union.
 */
function stubProvider(issues, { native = {} } = {}) {
  return {
    getTicket: async (id) => issues[id] ?? null,
    _gh: {
      api: async ({ endpoint }) => {
        const match = endpoint.match(/\/issues\/(\d+)\/dependencies/);
        const edges = native[match?.[1]] ?? [];
        return { stdout: JSON.stringify(edges) };
      },
    },
  };
}

function issue(
  id,
  { labels = [], state = 'open', assignees = [], ...bodyArgs } = {},
) {
  return {
    number: id,
    title: `Story ${id}`,
    body: storyBody(bodyArgs),
    labels: [{ name: 'type::story' }, ...labels.map((name) => ({ name }))],
    state,
    assignees,
  };
}

function tick(issues, { ids, native, concurrency, dispatched, self } = {}) {
  const provider = stubProvider(issues, { native });
  return runProbedStoriesWaveTick({
    stories: ids ?? Object.keys(issues).join(','),
    concurrency,
    dispatched,
    config: CONFIG,
    context: () => ({ provider, owner: 'dsj1984', repo: 'mandrel', self }),
  });
}

describe('probeLiveState — done and in-flight come from live state', () => {
  it('passes each Story title through, reading each ticket once', async () => {
    const issues = { 101: issue(101), 102: issue(102, { state: 'closed' }) };
    const reads = [];
    const provider = stubProvider(issues);
    const { nodes } = await probeLiveState({
      ids: [101, 102],
      provider: {
        ...provider,
        getTicket: (id) => {
          reads.push(id);
          return provider.getTicket(id);
        },
      },
      owner: 'dsj1984',
      repo: 'mandrel',
    });
    assert.deepEqual(
      nodes.map((n) => n.title),
      ['Story 101', 'Story 102'],
    );
    assert.deepEqual(reads, [101, 102]);
  });

  it('derives done from an agent::done label and from a closed issue', async () => {
    const provider = stubProvider({
      101: issue(101, { labels: ['agent::done'] }),
      102: issue(102, { state: 'closed' }),
      103: issue(103),
    });

    const { doneIds, inFlight } = await probeLiveState({
      ids: [101, 102, 103],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
    });

    assert.deepEqual(
      [...doneIds].sort((a, b) => a - b),
      [101, 102],
    );
    assert.equal(inFlight, 0);
  });

  it('counts agent::executing and agent::closing as in-flight', async () => {
    const provider = stubProvider({
      101: issue(101, { labels: ['agent::executing'] }),
      102: issue(102, { labels: ['agent::closing'] }),
      103: issue(103),
    });

    const { inFlight, doneIds } = await probeLiveState({
      ids: [101, 102, 103],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
    });

    assert.equal(inFlight, 2);
    assert.equal(doneIds.size, 0);
  });

  it('counts a dispatched-but-unlabelled Story as in-flight (the init window)', async () => {
    // #101 was spawned this beat but its init has not yet published
    // agent::executing, so live state still reads agent::ready.
    const provider = stubProvider({ 101: issue(101), 102: issue(102) });

    const { inFlight, nodes } = await probeLiveState({
      ids: [101, 102],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      dispatched: [101],
    });

    assert.equal(inFlight, 1);

    // The count alone only reserves a slot — eligibility is decided per-record
    // from labels, so the node must carry the executing label or the kernel
    // re-admits it to the same beat that reserved capacity for it.
    const byId = new Map(nodes.map((n) => [n.id, n]));
    assert.equal(byId.get(101).labels.includes('agent::executing'), true);
    assert.equal(byId.get(102).labels.includes('agent::executing'), false);
  });

  it('does not double-count a dispatched id that has since picked up its label', async () => {
    // The host appends monotonically and never removes, so it re-passes #101
    // after the label lands. A union cannot double-count; a counter would.
    const provider = stubProvider({
      101: issue(101, { labels: ['agent::executing'] }),
    });

    const { inFlight } = await probeLiveState({
      ids: [101],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      dispatched: [101],
    });

    assert.equal(inFlight, 1);
  });

  it('drops a stale dispatched id once live state says it is done', async () => {
    // Without this, a host that never prunes its --dispatched list would hold
    // a slot forever and starve the run — the failure mode that would make
    // --dispatched just another --done.
    const provider = stubProvider({
      101: issue(101, { labels: ['agent::done'] }),
      102: issue(102, { state: 'closed' }),
    });

    const { inFlight } = await probeLiveState({
      ids: [101, 102],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      dispatched: [101, 102],
    });

    assert.equal(inFlight, 0);
  });

  it('names a dispatched id live state still reports as ready (Story #5363)', async () => {
    // The same observation covers a live init window and a spawn that died
    // before reaching init. The probe cannot tell them apart, so it reports
    // the fact and withholds the id either way.
    const provider = stubProvider({
      101: issue(101),
      102: issue(102, { labels: ['agent::executing'] }),
      103: issue(103, { labels: ['agent::closing'] }),
      104: issue(104, { labels: ['agent::done'] }),
      105: issue(105),
    });

    const { stalledDispatch, inFlight } = await probeLiveState({
      ids: [101, 102, 103, 104, 105],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      dispatched: [101, 102, 103, 104],
    });

    assert.deepEqual(
      stalledDispatch,
      [101],
      'only the claimed id whose live label never arrived',
    );
    assert.equal(inFlight, 3, '#104 is done; #105 was never claimed');
  });

  it('reports a foreign lease under its own reason, never as a stalled dispatch', async () => {
    const provider = stubProvider({
      101: issue(101, { assignees: ['bob'] }),
    });

    const { stalledDispatch, foreignHeld } = await probeLiveState({
      ids: [101],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      dispatched: [101],
      self: 'dsj1984',
    });

    assert.deepEqual(stalledDispatch, []);
    assert.deepEqual(foreignHeld, [{ id: 101, holder: 'bob' }]);
  });

  it('ignores a dispatched id outside the probed set', async () => {
    const provider = stubProvider({ 101: issue(101) });

    const { inFlight } = await probeLiveState({
      ids: [101],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      dispatched: [999],
    });

    assert.equal(inFlight, 0);
  });

  it('surfaces agent::blocked ids on blockedIds, counting them neither done nor in-flight', async () => {
    const provider = stubProvider({
      101: issue(101, { labels: ['agent::blocked'] }),
      102: issue(102),
    });

    const { blockedIds, doneIds, inFlight } = await probeLiveState({
      ids: [101, 102],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
    });

    assert.deepEqual(blockedIds, [101]);
    assert.equal(doneIds.size, 0);
    assert.equal(inFlight, 0);
  });

  it('unions body edges with native blocked_by edges', async () => {
    const provider = stubProvider(
      {
        101: issue(101),
        102: issue(102, { blockedBy: 101 }),
        103: issue(103),
      },
      { native: { 103: [{ number: 101 }] } },
    );

    const { nodes } = await probeLiveState({
      ids: [101, 102, 103],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
    });

    const byId = new Map(nodes.map((n) => [n.id, n]));
    assert.deepEqual(byId.get(102).dependsOn, [101], 'body edge');
    assert.deepEqual(byId.get(103).dependsOn, [101], 'native edge');
  });

  it('threads the declared files[] footprint through to the kernel', async () => {
    const provider = stubProvider({
      101: issue(101, { changes: ['.agents/scripts/a.js'] }),
    });

    const { nodes } = await probeLiveState({
      ids: [101],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
    });

    assert.deepEqual(nodes[0].files, ['.agents/scripts/a.js']);
  });
});

describe('runProbedStoriesWaveTick — the flag-free beat', () => {
  it('emits a stories-ready-set envelope with no --done/--in-flight supplied', async () => {
    const { envelope, exitCode } = await tick({
      101: issue(101),
      102: issue(102, { blockedBy: 101 }),
    });

    assert.equal(exitCode, 0);
    assert.equal(envelope.kind, 'stories-ready-set');
    // #102 is gated by #101, which is not done: only #101 dispatches.
    assert.deepEqual(envelope.ready, [101]);
    assert.equal(envelope.totalStories, 2);
    assert.equal(envelope.concurrencyCap, 3);
    assert.equal(envelope.inFlight, 0);
    assert.deepEqual(envelope.done, []);
    assert.equal(envelope.cycleError, null);
    assert.equal(envelope.wedged, null);
  });

  it('opens a dependent the instant its blocker reads done, and never re-dispatches the blocker', async () => {
    const { envelope, exitCode } = await tick({
      101: issue(101, { labels: ['agent::done'] }),
      102: issue(102, { blockedBy: 101 }),
    });

    assert.equal(exitCode, 0);
    assert.deepEqual(envelope.ready, [102]);
    assert.deepEqual(envelope.done, [101]);
    assert.equal(envelope.epilogueDue, false);
  });

  it('subtracts live in-flight Stories from the cap', async () => {
    const { envelope } = await tick(
      {
        101: issue(101, { labels: ['agent::executing'] }),
        102: issue(102),
        103: issue(103),
      },
      { concurrency: '2' },
    );

    // Cap 2 − 1 in-flight = 1 slot; #101 is in-flight so only #102 admits.
    assert.equal(envelope.inFlight, 1);
    assert.deepEqual(envelope.ready, [102]);
  });

  it('reports epilogueDue exactly when every listed Story is done', async () => {
    const partial = await tick({
      101: issue(101, { labels: ['agent::done'] }),
      102: issue(102),
    });
    assert.equal(partial.envelope.epilogueDue, false);

    const complete = await tick({
      101: issue(101, { labels: ['agent::done'] }),
      102: issue(102, { state: 'closed' }),
    });
    assert.equal(complete.envelope.epilogueDue, true);
    assert.equal(complete.exitCode, 0);
    assert.deepEqual(complete.envelope.ready, []);
    assert.deepEqual(complete.envelope.done, [101, 102]);
  });

  it('does not re-emit a dispatched Story on the next beat while init is still running', async () => {
    // The double-dispatch window (Story #4601), as the loop actually meets it.
    // Beat 1 hands back #101; the host spawns it. single-story-init.js flips
    // agent::executing at step 6 of 6, so for the next 3-6 minutes live state
    // still reads agent::ready — and beat 2 lands squarely inside that window.
    const issues = { 101: issue(101), 102: issue(102) };

    const beat1 = await tick(issues, { concurrency: '1' });
    assert.deepEqual(beat1.envelope.ready, [101], 'beat 1 offers #101');

    // Beat 2: labels are unchanged (init has not reached step 6), and the host
    // reports what it spawned. Without that, #101 comes back and a second
    // sub-agent joins it on story-101 and .worktrees/story-101/.
    const beat2 = await tick(issues, { concurrency: '1', dispatched: '101' });

    assert.equal(beat2.envelope.inFlight, 1, '#101 holds its slot');
    assert.deepEqual(
      beat2.envelope.ready,
      [],
      '#101 must not be dispatched twice, and the cap has no room for #102',
    );
    assert.equal(beat2.exitCode, 0, 'in-flight work means waiting, not wedged');
  });

  it('keeps filling the remaining slots around a dispatched Story', async () => {
    // The counterpart risk: --dispatched must hold exactly one slot, not stall
    // the run. Cap 2 − 1 dispatched = 1 slot, so #102 still goes out.
    const { envelope } = await tick(
      { 101: issue(101), 102: issue(102), 103: issue(103) },
      { concurrency: '2', dispatched: '101' },
    );

    assert.equal(envelope.inFlight, 1);
    assert.deepEqual(envelope.ready, [102]);
  });

  it('exits 4 and names the Story when one carries agent::blocked', async () => {
    const { envelope, exitCode } = await tick({
      101: issue(101, { labels: ['agent::blocked'] }),
      102: issue(102, { blockedBy: 101 }),
    });

    assert.equal(exitCode, 4);
    assert.deepEqual(envelope.blocked, [101]);
    assert.match(envelope.blockedReason, /#101/);
    assert.match(envelope.blockedReason, /HITL pause/);
    assert.match(envelope.blockedReason, /update-ticket-state\.js/);
    assert.deepEqual(envelope.ready, []);
    assert.equal(envelope.epilogueDue, false);
  });

  it('reports blocked: [] and exit 0 on a healthy beat', async () => {
    const { envelope, exitCode } = await tick({ 101: issue(101) });

    assert.equal(exitCode, 0);
    assert.deepEqual(envelope.blocked, []);
    assert.equal(envelope.blockedReason, null);
  });

  it('lets a blocked Story outrank a wedge, but never a cycle', async () => {
    // A wedge's named blockers are moot while a human owes a decision, so
    // blocked wins. A cycle is a malformed graph that must be fixed before any
    // of this run's state means anything, so it does not yield.
    const wedgeAndBlock = await tick(
      {
        101: issue(101, { labels: ['agent::blocked'] }),
        102: issue(102, { blockedBy: 999 }),
        999: issue(999),
      },
      { ids: '101,102' },
    );
    assert.equal(wedgeAndBlock.exitCode, 4);
    assert.deepEqual(wedgeAndBlock.envelope.blocked, [101]);

    const cycleAndBlock = await tick({
      101: issue(101, { blockedBy: 102 }),
      102: issue(102, { blockedBy: 101 }),
      103: issue(103, { labels: ['agent::blocked'] }),
    });
    assert.equal(cycleAndBlock.exitCode, 2);
    assert.match(cycleAndBlock.envelope.cycleError, /Dependency cycle/);
  });

  it('rejects a malformed --dispatched list', async () => {
    const { envelope, exitCode } = await runProbedStoriesWaveTick({
      stories: '101',
      dispatched: '101,nope',
      config: CONFIG,
      context: () => ({ provider: {}, owner: 'o', repo: 'r' }),
    });

    assert.equal(exitCode, 1);
    assert.match(envelope.inputError, /--dispatched must be a comma-separated/);
  });

  it('exits 2 on a dependency cycle, matching flag-mode semantics', async () => {
    const { envelope, exitCode } = await tick({
      101: issue(101, { blockedBy: 102 }),
      102: issue(102, { blockedBy: 101 }),
    });

    assert.equal(exitCode, 2);
    assert.match(envelope.cycleError, /Dependency cycle detected/);
    assert.deepEqual(envelope.ready, []);
  });

  it('exits 3 on a wedge — an open foreign blocker keeps gating', async () => {
    // #999 is foreign (not in --stories) and OPEN, so it must keep gating:
    // dropForeign is false. Nothing is ready, nothing is in flight → wedge.
    const { envelope, exitCode } = await tick(
      {
        101: issue(101, { blockedBy: 999 }),
        999: issue(999),
      },
      { ids: '101' },
    );

    assert.equal(exitCode, 3);
    assert.equal(envelope.wedged.reason.includes('#101'), true);
    assert.deepEqual(envelope.wedged.stories, [
      { id: 101, unmetBlockers: [999] },
    ]);
  });

  it('resolves a landed foreign blocker into done[] rather than wedging', async () => {
    // The cross-run case: #999 merged weeks ago in another run. Probing it
    // live is what makes #101 simply ready.
    const { envelope, exitCode } = await tick(
      {
        101: issue(101, { blockedBy: 999 }),
        999: issue(999, { state: 'closed' }),
      },
      { ids: '101' },
    );

    assert.equal(exitCode, 0);
    assert.deepEqual(envelope.ready, [101]);
    assert.deepEqual(envelope.done, [999]);
    assert.equal(envelope.wedged, null);
  });

  it('fails loud rather than degrading a broken probe into an empty ready set', async () => {
    const { envelope, exitCode } = await runProbedStoriesWaveTick({
      stories: '101',
      config: CONFIG,
      context: () => ({ provider: {}, owner: 'o', repo: 'r' }),
      probe: async () => {
        throw new Error('dependencies API disabled');
      },
    });

    assert.equal(exitCode, 1);
    assert.match(envelope.inputError, /Could not probe live state/);
    assert.match(envelope.inputError, /dependencies API disabled/);
  });

  it('rejects a malformed --stories list', async () => {
    const { envelope, exitCode } = await runProbedStoriesWaveTick({
      stories: 'not-an-id',
      config: CONFIG,
      context: () => ({ provider: {}, owner: 'o', repo: 'r' }),
    });

    assert.equal(exitCode, 1);
    assert.match(envelope.inputError, /positive issue numbers/);
  });
});

describe('validateProbeFlags — the modes stay mutually exclusive', () => {
  it('accepts each mode on its own', () => {
    assert.equal(validateProbeFlags({ probeLive: true, stories: '1,2' }), null);
    assert.equal(validateProbeFlags({ dag: '[]', done: '1' }), null);
  });

  it('rejects hand-maintained accounting alongside --probe-live', () => {
    // The whole point: a supplied --done under --probe-live would silently
    // reintroduce the state probe mode exists to retire.
    for (const conflict of [
      { dag: '[]' },
      { dagFile: '/tmp/d.json' },
      { done: '101' },
      { inFlight: '1' },
    ]) {
      const err = validateProbeFlags({
        probeLive: true,
        stories: '1',
        ...conflict,
      });
      assert.match(err, /mutually exclusive/);
    }
  });

  it('requires --stories under --probe-live, and --probe-live under --stories', () => {
    assert.match(validateProbeFlags({ probeLive: true }), /requires --stories/);
    assert.match(
      validateProbeFlags({ stories: '1,2' }),
      /--stories requires --probe-live/,
    );
  });

  it('admits --dispatched under --probe-live but not alongside flag mode', () => {
    // --dispatched is additive and live-state-filtered, so it does not
    // reintroduce authoritative hand-maintained accounting the way --in-flight
    // would — which is why --in-flight stays excluded and this does not.
    assert.equal(
      validateProbeFlags({ probeLive: true, stories: '1', dispatched: '1' }),
      null,
    );
    assert.match(
      validateProbeFlags({ dag: '[]', dispatched: '1' }),
      /--dispatched requires --probe-live/,
    );
    assert.match(
      validateProbeFlags({ probeLive: true, stories: '1', inFlight: '1' }),
      /mutually exclusive/,
    );
  });
});

describe('CLI wiring — the mode guard fires before any network read', () => {
  const SCRIPT = fileURLToPath(
    new URL('../../.agents/scripts/stories-wave-tick.js', import.meta.url),
  );

  it('refuses --probe-live alongside --done without touching GitHub', () => {
    const res = spawnSync(
      process.execPath,
      [SCRIPT, '--stories', '101', '--probe-live', '--done', '101'],
      { encoding: 'utf8' },
    );

    assert.equal(res.status, 1);
    const envelope = JSON.parse(res.stdout);
    assert.match(envelope.inputError, /mutually exclusive/);
    assert.equal(envelope.kind, 'stories-ready-set');
  });

  it('documents probe mode in --help', () => {
    const res = spawnSync(process.execPath, [SCRIPT, '--help'], {
      encoding: 'utf8',
    });

    assert.equal(res.status, 0);
    assert.match(res.stdout, /--probe-live/);
    assert.match(res.stdout, /--stories <csv>/);
    assert.match(res.stdout, /--dispatched <csv>/);
    assert.match(res.stdout, /4 - Blocked/);
  });
});

describe('createProbeContext — shares the resolver provider seam', () => {
  it('projects the provider and repo coordinates from resolved config', () => {
    const provider = { getTicket: async () => null };
    const ctx = createProbeContext({
      resolveProvider: () => ({
        provider,
        config: { github: { owner: 'dsj1984', repo: 'mandrel' } },
      }),
    });

    assert.equal(ctx.provider, provider);
    assert.equal(ctx.owner, 'dsj1984');
    assert.equal(ctx.repo, 'mandrel');
  });

  it('resolves `self` from operatorHandle, stripping @ and the placeholder', () => {
    const provider = { getTicket: async () => null };
    const withHandle = createProbeContext({
      resolveProvider: () => ({
        provider,
        config: { github: { operatorHandle: '@dsj1984' } },
      }),
    });
    assert.equal(withHandle.self, 'dsj1984');

    const placeholder = createProbeContext({
      resolveProvider: () => ({
        provider,
        config: { github: { operatorHandle: '@[USERNAME]' } },
      }),
    });
    assert.equal(placeholder.self, null);
  });
});

describe('probeLiveState — foreign-lease withholding (Story #4620)', () => {
  it('withholds a Story assigned to another operator and names the holder', async () => {
    // #101 is otherwise ready but bob holds its lease — his init flips the
    // label only after a multi-minute install, so live labels still read ready.
    const provider = stubProvider({
      101: issue(101, { assignees: ['bob'] }),
      102: issue(102),
    });

    const { nodes, inFlight, foreignHeld } = await probeLiveState({
      ids: [101, 102],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      self: 'dsj1984',
    });

    // Withheld via a projected executing label — not dispatched — and folded
    // into in-flight so it neither races nor triggers a false wedge.
    const byId = new Map(nodes.map((n) => [n.id, n]));
    assert.equal(byId.get(101).labels.includes('agent::executing'), true);
    assert.equal(byId.get(102).labels.includes('agent::executing'), false);
    assert.equal(inFlight, 1);
    assert.deepEqual(foreignHeld, [{ id: 101, holder: 'bob' }]);
  });

  it('does not withhold a Story this operator holds', async () => {
    const provider = stubProvider({
      101: issue(101, { assignees: ['dsj1984'] }),
    });

    const { nodes, inFlight, foreignHeld } = await probeLiveState({
      ids: [101],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      self: 'dsj1984',
    });

    assert.equal(nodes[0].labels.includes('agent::executing'), false);
    assert.equal(inFlight, 0);
    assert.deepEqual(foreignHeld, []);
  });

  it('degrades open with a warning when `self` is unresolved', async () => {
    const provider = stubProvider({ 101: issue(101, { assignees: ['bob'] }) });
    const warnings = [];

    const { nodes, foreignHeld } = await probeLiveState({
      ids: [101],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      // self omitted — operatorHandle unset / placeholder
      warn: (m) => warnings.push(m),
    });

    assert.equal(nodes[0].labels.includes('agent::executing'), false);
    assert.deepEqual(foreignHeld, []);
    assert.equal(
      warnings.some((m) => /operatorHandle/.test(m)),
      true,
    );
  });

  it('surfaces foreignHeld + reason through the probed tick envelope', async () => {
    const { envelope, exitCode } = await tick(
      {
        101: issue(101, { assignees: ['bob'] }),
        102: issue(102),
      },
      { self: 'dsj1984' },
    );

    assert.deepEqual(envelope.ready, [102]);
    assert.deepEqual(envelope.foreignHeld, [{ id: 101, holder: 'bob' }]);
    assert.match(envelope.foreignHeldReason, /#101 held by @bob/);
    assert.equal(exitCode, 0);
  });
});

describe('probeLiveState — inFlightRecords feed the footprint reservation', () => {
  it('returns the full record for every Story occupying a slot', async () => {
    const provider = stubProvider({
      101: issue(101, {
        labels: ['agent::executing'],
        changes: ['lib/shared.js'],
      }),
      102: issue(102, { labels: ['agent::closing'], changes: ['lib/b.js'] }),
      103: issue(103, { changes: ['lib/c.js'] }),
    });

    const { inFlightRecords, inFlight } = await probeLiveState({
      ids: [101, 102, 103],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
    });

    assert.equal(inFlight, 2);
    assert.deepEqual(
      inFlightRecords.map((r) => r.id),
      [101, 102],
      'executing AND closing both hold a slot',
    );
    // The footprint is what makes reservation possible — a count cannot
    // de-conflict anything.
    assert.deepEqual(inFlightRecords[0].files, ['lib/shared.js']);
    assert.equal(typeof inFlightRecords[0].body, 'string');
  });

  it('includes a dispatched-but-unlabelled Story, so the init window reserves too', async () => {
    const provider = stubProvider({
      101: issue(101, { changes: ['lib/shared.js'] }),
      102: issue(102, { changes: ['lib/b.js'] }),
    });

    const { inFlightRecords } = await probeLiveState({
      ids: [101, 102],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
      dispatched: [101],
    });

    assert.deepEqual(
      inFlightRecords.map((r) => r.id),
      [101],
    );
  });

  it('excludes done Stories — a landed footprint reserves nothing', async () => {
    const provider = stubProvider({
      101: issue(101, { labels: ['agent::done'], changes: ['lib/shared.js'] }),
      102: issue(102, { changes: ['lib/shared.js'] }),
    });

    const { inFlightRecords } = await probeLiveState({
      ids: [101, 102],
      provider,
      owner: 'dsj1984',
      repo: 'mandrel',
    });

    assert.deepEqual(inFlightRecords, []);
  });

  it('withholds a ready Story that races an in-flight one, end to end', async () => {
    // The whole point, through the real probe + kernel path: #102 declares the
    // same file as the already-executing #101, so it must not be dispatched
    // onto a parallel branch this beat.
    const { envelope, exitCode } = await tick({
      101: issue(101, {
        labels: ['agent::executing'],
        changes: ['lib/shared.js'],
      }),
      102: issue(102, { changes: ['lib/shared.js'] }),
      103: issue(103, { changes: ['lib/other.js'] }),
    });

    assert.equal(exitCode, 0);
    assert.deepEqual(envelope.ready, [103]);
    assert.equal(envelope.inFlightReservation.available, true);
    assert.deepEqual(envelope.inFlightReservation.withheld, [
      {
        id: 102,
        blockedBy: 101,
        reason: 'in-flight-earlier-beat',
        source: 'declared-overlap',
        paths: ['lib/shared.js'],
      },
    ]);
  });

  it('re-admits the withheld Story on the next beat, once its blocker lands', async () => {
    const { envelope } = await tick({
      101: issue(101, { labels: ['agent::done'], changes: ['lib/shared.js'] }),
      102: issue(102, { changes: ['lib/shared.js'] }),
      103: issue(103, { changes: ['lib/other.js'] }),
    });

    assert.deepEqual(envelope.ready, [102, 103]);
    assert.deepEqual(envelope.inFlightReservation.withheld, []);
  });

  it('names a foreign-lease blocker as such, not as an earlier beat (Story #4960)', async () => {
    // #101 is held by another operator's lease, so the probe folds it into the
    // in-flight set and it reserves lib/shared.js — sound, and it stays. But
    // THIS run never dispatched it and no later beat of this run clears it, so
    // reporting #102 as racing "a Story still in flight from an earlier beat"
    // was simply false.
    const { envelope } = await tick(
      {
        101: issue(101, { assignees: ['bob'], changes: ['lib/shared.js'] }),
        102: issue(102, { changes: ['lib/shared.js'] }),
        103: issue(103, { changes: ['lib/other.js'] }),
      },
      { self: 'dsj1984' },
    );

    assert.deepEqual(envelope.ready, [103]);
    assert.deepEqual(envelope.foreignHeld, [{ id: 101, holder: 'bob' }]);
    assert.deepEqual(envelope.inFlightReservation.withheld, [
      {
        id: 102,
        blockedBy: 101,
        reason: 'foreign-lease',
        source: 'declared-overlap',
        paths: ['lib/shared.js'],
      },
    ]);
    assert.match(
      envelope.inFlightReservation.note,
      /another operator's lease holds/,
    );
    assert.doesNotMatch(
      envelope.inFlightReservation.note,
      /still in flight from an earlier beat/,
      'the earlier-beat wording must not be applied to a foreign lease',
    );
  });

  it('keeps the two reasons apart when one beat has both', async () => {
    const { envelope } = await tick(
      {
        101: issue(101, { assignees: ['bob'], changes: ['lib/shared.js'] }),
        102: issue(102, {
          labels: ['agent::executing'],
          changes: ['lib/other.js'],
        }),
        103: issue(103, { changes: ['lib/shared.js'] }),
        104: issue(104, { changes: ['lib/other.js'] }),
      },
      { self: 'dsj1984' },
    );

    assert.deepEqual(envelope.ready, []);
    assert.deepEqual(envelope.inFlightReservation.withheld, [
      {
        id: 103,
        blockedBy: 101,
        reason: 'foreign-lease',
        source: 'declared-overlap',
        paths: ['lib/shared.js'],
      },
      {
        id: 104,
        blockedBy: 102,
        reason: 'in-flight-earlier-beat',
        source: 'declared-overlap',
        paths: ['lib/other.js'],
      },
    ]);
    assert.match(envelope.inFlightReservation.note, /#103 ← #101/);
    assert.match(envelope.inFlightReservation.note, /#104 ← #102/);
    assert.match(
      envelope.inFlightReservation.note,
      /still in flight from an earlier beat/,
    );
    assert.match(
      envelope.inFlightReservation.note,
      /another operator's lease holds/,
    );
  });
});

describe('probeLiveState — cross-session overlap advisory (Story #5488)', () => {
  /** An open Story as `listTicketsByLabel` returns it (mapped, not raw). */
  function outside(
    id,
    { labels = ['agent::executing'], assignees = [], changes },
  ) {
    return {
      id,
      body: storyBody({ changes }),
      labels: ['type::story', ...labels],
      assignees,
      state: 'open',
    };
  }

  async function crossTick(issues, listing, { ids } = {}) {
    const provider = {
      ...stubProvider(issues),
      listTicketsByLabel: async (opts) => {
        calls.push(opts);
        if (listing instanceof Error) throw listing;
        return listing;
      },
    };
    const calls = [];
    const warnings = [];
    const result = await runProbedStoriesWaveTick({
      stories: ids ?? Object.keys(issues).join(','),
      config: CONFIG,
      context: () => ({ provider, owner: 'dsj1984', repo: 'mandrel' }),
      warn: (m) => warnings.push(m),
    });
    return { ...result, warnings, calls };
  }

  /** The envelope minus the advisory fields — what dispatch depends on. */
  function withoutAdvisory(envelope) {
    const {
      crossRunOverlaps: _o,
      crossRunOverlapProbe: _p,
      crossRunOverlapProbeReason: _r,
      ...rest
    } = envelope;
    return rest;
  }

  const probedSet = () => ({
    101: issue(101, { changes: ['lib/a.js', 'lib/c.js'] }),
    102: issue(102, { changes: ['lib/z.js'] }),
  });

  it('AC-1: names both ids, the shared paths and the holder, with one stderr line per pair', async () => {
    const { envelope, warnings, calls } = await crossTick(probedSet(), [
      outside(900, { changes: ['lib/a.js', 'lib/q.js'], assignees: ['alice'] }),
    ]);

    assert.deepEqual(envelope.crossRunOverlaps, [
      { id: 101, otherId: 900, holder: 'alice', paths: ['lib/a.js'] },
    ]);
    assert.equal(envelope.crossRunOverlapProbe, undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /#101 overlaps #900/);
    assert.match(warnings[0], /@alice/);
    assert.match(warnings[0], /lib\/a\.js/);
    assert.deepEqual(calls, [{ state: 'open', labels: 'type::story' }]);
  });

  it('AC-1: keeps the record when no lease holder is readable', async () => {
    const { envelope } = await crossTick(probedSet(), [
      outside(900, { changes: ['lib/a.js'] }),
    ]);
    assert.deepEqual(envelope.crossRunOverlaps, [
      { id: 101, otherId: 900, holder: null, paths: ['lib/a.js'] },
    ]);
  });

  it('AC-1: counts agent::closing as in flight, and skips outside Stories not in flight', async () => {
    const { envelope } = await crossTick(probedSet(), [
      outside(900, { labels: ['agent::closing'], changes: ['lib/a.js'] }),
      outside(901, { labels: ['agent::ready'], changes: ['lib/a.js'] }),
      outside(902, { labels: ['agent::blocked'], changes: ['lib/a.js'] }),
    ]);
    assert.deepEqual(
      envelope.crossRunOverlaps.map((o) => o.otherId),
      [900],
    );
  });

  it('AC-2: ready set, dispatch order and exit code match a run without the outside Story', async () => {
    const withOverlap = await crossTick(probedSet(), [
      outside(900, { changes: ['lib/a.js'], assignees: ['alice'] }),
    ]);
    const without = await crossTick(probedSet(), []);

    assert.deepEqual(withOverlap.envelope.ready, [101, 102]);
    assert.deepEqual(
      withoutAdvisory(withOverlap.envelope),
      withoutAdvisory(without.envelope),
    );
    assert.equal(withOverlap.exitCode, without.exitCode);
    assert.equal(withOverlap.exitCode, 0);
    assert.deepEqual(without.envelope.crossRunOverlaps, []);
  });

  it('AC-3: no entry for a disjoint footprint or a glob that covers none of the probed paths', async () => {
    const { envelope, warnings } = await crossTick(probedSet(), [
      outside(900, { changes: ['lib/other.js'] }),
      outside(901, { changes: ['docs/**'] }),
    ]);
    assert.deepEqual(envelope.crossRunOverlaps, []);
    assert.deepEqual(warnings, []);
  });

  it('AC-3: an unparseable outside body (the UNKNOWN glob) reserves nothing, like the guard', async () => {
    const { envelope } = await crossTick(probedSet(), [
      {
        ...outside(900, { changes: ['lib/a.js'] }),
        body: '## Changes\n- {not json',
      },
    ]);
    assert.deepEqual(envelope.crossRunOverlaps, []);
  });

  it('AC-4: a failed outside query reports unavailable with a reason, and the beat proceeds', async () => {
    const failed = await crossTick(probedSet(), new Error('HTTP 502'));
    const healthy = await crossTick(probedSet(), []);

    assert.equal(failed.envelope.crossRunOverlapProbe, 'unavailable');
    assert.match(failed.envelope.crossRunOverlapProbeReason, /HTTP 502/);
    assert.equal('crossRunOverlaps' in failed.envelope, false);
    assert.deepEqual(
      withoutAdvisory(failed.envelope),
      withoutAdvisory(healthy.envelope),
    );
    assert.equal(failed.exitCode, 0);
  });

  it('AC-4: a provider that cannot list by label is unavailable, never an empty list', async () => {
    const { envelope, exitCode } = await tick(probedSet());
    assert.equal(envelope.crossRunOverlapProbe, 'unavailable');
    assert.match(envelope.crossRunOverlapProbeReason, /cannot list/);
    assert.equal('crossRunOverlaps' in envelope, false);
    assert.equal(exitCode, 0);
  });

  it('AC-5: a Story inside the probed set never appears, even when the listing returns it', async () => {
    const issues = {
      101: issue(101, { changes: ['lib/a.js'] }),
      102: issue(102, { changes: ['lib/a.js'], labels: ['agent::executing'] }),
    };
    const { envelope } = await crossTick(issues, [
      outside(102, { changes: ['lib/a.js'] }),
    ]);
    assert.deepEqual(envelope.crossRunOverlaps, []);
  });

  it('AC-5: flag mode emits neither field', () => {
    const { envelope } = runStoriesWaveTick({
      dagJson: JSON.stringify([{ id: 1, dependsOn: [], files: ['lib/a.js'] }]),
      config: CONFIG,
    });
    assert.equal('crossRunOverlaps' in envelope, false);
    assert.equal('crossRunOverlapProbe' in envelope, false);
  });
});

describe('probe-mode tick — confirm[] for closed Stories missing agent::done (Story #5705)', () => {
  it('lists a closed Story without agent::done and excludes superseded closes', async () => {
    const { envelope } = await tick({
      101: issue(101, { state: 'closed', labels: ['agent::closing'] }),
      102: issue(102, { state: 'closed', labels: ['agent::blocked'] }),
      103: { ...issue(103, { state: 'closed' }), state_reason: 'not_planned' },
      104: { ...issue(104, { state: 'closed' }), stateReason: 'duplicate' },
      105: issue(105, { state: 'closed', labels: ['agent::done'] }),
    });
    assert.deepEqual(envelope.confirm, [101, 102]);
  });

  it('is empty once every closed Story carries agent::done', async () => {
    const { envelope } = await tick({
      101: issue(101, { state: 'closed', labels: ['agent::done'] }),
    });
    assert.deepEqual(envelope.confirm, []);
    assert.equal(envelope.epilogueDue, true);
  });

  it('never wedges the run: a closed blocker still unblocks its dependent and the run reaches its epilogue', async () => {
    const pending = await tick({
      101: issue(101, { state: 'closed', labels: ['agent::closing'] }),
      102: issue(102, { labels: ['agent::ready'], blockedBy: 101 }),
    });
    assert.deepEqual(pending.envelope.confirm, [101]);
    assert.deepEqual(
      pending.envelope.ready,
      [102],
      'the dependent is eligible',
    );
    assert.equal(pending.envelope.epilogueDue, false);

    const finished = await tick({
      101: issue(101, { state: 'closed', labels: ['agent::closing'] }),
      102: issue(102, { state: 'closed', labels: ['agent::closing'] }),
    });
    assert.deepEqual(finished.envelope.confirm, [101, 102]);
    assert.equal(finished.envelope.epilogueDue, true);
    assert.equal(finished.exitCode, 0);
  });
});

describe('probe-mode tick — what one beat asks GitHub', () => {
  /** A REST issue as GitHub sends it. `totalBlockedBy: null` omits the count. */
  function restIssue(id, { totalBlockedBy = 0, ...over } = {}) {
    const { assignees, ...rest } = issue(id, over);
    return {
      ...rest,
      id: id + 900_000,
      node_id: `N${id}`,
      assignees: assignees.map((login) => ({ login })),
      ...(totalBlockedBy === null
        ? {}
        : { issue_dependencies_summary: { total_blocked_by: totalBlockedBy } }),
    };
  }

  /**
   * A beat through the real provider over a fake GitHub that counts requests.
   *
   * @param {object[]} issues
   * @param {(endpoint: string) => boolean} [refuse] Requests answered 403.
   */
  async function countedTick(
    issues,
    { ids, native = {}, refuse = () => false } = {},
  ) {
    const requests = [];
    const answer = (endpoint) => {
      const { pathname, searchParams } = new URL(endpoint, 'https://gh.test');
      const [, number, dependencies] =
        pathname.match(/\/issues(?:\/(\d+))?(\/dependencies)?/) ?? [];
      if (dependencies) return native[number] ?? [];
      if (number) return issues.find((i) => i.number === Number(number));
      return issues.filter((i) => i.state === searchParams.get('state'));
    };
    const provider = new GitHubProvider(
      { owner: 'dsj1984', repo: 'mandrel' },
      {
        token: 'test-token',
        gh: {
          api: async ({ endpoint }) => {
            requests.push(endpoint);
            if (refuse(endpoint)) throw new Error('HTTP 403: refused');
            return { stdout: JSON.stringify(answer(endpoint)) };
          },
        },
      },
    );
    const result = await runProbedStoriesWaveTick({
      stories: ids ?? issues.map((i) => i.number).join(','),
      config: CONFIG,
      context: () => ({ provider, owner: 'dsj1984', repo: 'mandrel' }),
    });
    return { ...result, requests };
  }

  const tenOpen = () =>
    Array.from({ length: 10 }, (_, i) => restIssue(101 + i));

  it('is one listing for 10 open Stories without native blockers', async () => {
    const { requests, envelope, exitCode } = await countedTick(tenOpen());
    assert.equal(exitCode, 0);
    assert.deepEqual(envelope.ready, [101, 102, 103]);
    assert.equal(requests.length, 1, requests.join('\n'));
  });

  it('adds one request for one closed Story in the set', async () => {
    const [first, ...rest] = tenOpen();
    const { requests, envelope } = await countedTick([
      { ...first, state: 'closed' },
      ...rest,
    ]);
    assert.equal(requests.length, 2, requests.join('\n'));
    assert.match(requests[1], /\/issues\/101$/);
    assert.deepEqual(envelope.done, [101]);
  });

  it('reads the dependencies of a Story whose blocker total is above zero or missing', async () => {
    const { requests, envelope } = await countedTick(
      [
        restIssue(101),
        restIssue(102, { totalBlockedBy: 1 }),
        restIssue(103, { totalBlockedBy: null }),
      ],
      { native: { 102: [{ number: 101 }] } },
    );
    assert.deepEqual(
      requests
        .map((r) => r.match(/issues\/(\d+)\/dependencies/)?.[1])
        .filter(Boolean),
      ['102', '103'],
    );
    assert.deepEqual(envelope.ready, [101, 103]);
  });

  it('stops on a failed dependency read, naming the Story', async () => {
    const { envelope, exitCode } = await countedTick(
      [restIssue(101), restIssue(102, { totalBlockedBy: 1 })],
      { refuse: (endpoint) => endpoint.includes('/dependencies') },
    );
    assert.equal(exitCode, 1);
    assert.match(envelope.inputError, /blocked_by edges for #102/);
    assert.deepEqual(envelope.ready, []);
  });

  it('a failed listing changes neither the ready set nor the exit code', async () => {
    const listed = await countedTick(tenOpen());
    const failed = await countedTick(tenOpen(), {
      refuse: (endpoint) => endpoint.includes('state=open'),
    });
    assert.equal(failed.exitCode, listed.exitCode);
    assert.deepEqual(failed.envelope.ready, listed.envelope.ready);
    assert.equal(failed.envelope.crossRunOverlapProbe, 'unavailable');
  });
});

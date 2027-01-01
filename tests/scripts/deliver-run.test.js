/**
 * `deliver-run.js` is the multi-Story delivery beat: tick, dispatch prompts,
 * run ledger, close commands. The tests drive the real beat over an injected
 * probe, so the scheduling kernel, the ledger round-trip and the prompt writer
 * are all exercised together — only the GitHub read is stubbed.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  deriveRunId,
  extractBodySections,
  readLedgerDispatched,
  renderCloseCommand,
  renderDispatchPrompt,
  renderStalledDispatchReason,
  resolveRunIds,
  runDeliverRunBeat,
  runDeliverRunPeek,
} from '../../.agents/scripts/deliver-run.js';
import { resolveStoryWorkerModel } from '../../.agents/scripts/lib/config/agent-models.js';
import { noteRefusedLimit } from '../../.agents/scripts/lib/gh-rate-limit.js';
import {
  emitRuntimeFriction,
  RUNTIME_FRICTION_CATEGORIES,
} from '../../.agents/scripts/lib/observability/runtime-friction.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { classifyStory } from '../../.agents/scripts/lib/wave-runner/ready-set.js';
import '../helpers/local-session-env.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(REPO_ROOT, '.agents', 'scripts', 'deliver-run.js');

const CONFIG = {
  project: { paths: { tempRoot: 'temp', docsRoot: 'docs' } },
  delivery: { deliverRunner: { concurrencyCap: 3 } },
};

/** A Story body the parser accepts, declaring one changed path. */
const bodyFor = (id, changePath) =>
  [
    '## Goal',
    `Story ${id}.`,
    '',
    '## Changes',
    `- \`${changePath}\` — refactors-existing`,
    '',
    '## Acceptance',
    '- [ ] AC-1: it works.',
    '',
    '## Verify',
    '- npm test',
  ].join('\n');

/** The title object a beat carries for a stage glyph and its id group. */
const titled = (title) => ({ title, apply: true });

/** A probed node with live labels, shaped as live-probe.js returns them. */
const node = (id, { dependsOn = [], files = [], labels = [] } = {}) => ({
  id,
  dependsOn,
  files,
  title: `feat: Story ${id} title (refs #${id})`,
  body: bodyFor(id, files[0] ?? `lib/story-${id}.js`),
  labels,
});

/**
 * Run one beat against an injected probe result inside a temp checkout.
 *
 * The stub mirrors the one behaviour of `live-probe.js` the ledger depends on:
 * a dispatched id is projected as `agent::executing` and counted in flight,
 * which is how a Story handed out on an earlier beat stays withheld while its
 * real label is still landing.
 */
const beat = (probed, overrides, deps) =>
  drive(runDeliverRunBeat, probed, overrides, deps);

/** The same run through `--peek`. */
const peek = (probed, overrides, deps) =>
  drive(runDeliverRunPeek, probed, overrides, deps);

const drive = async (run, probed, overrides = {}, deps = {}) =>
  run(
    {
      cwd: overrides.cwd ?? makeTempDir('deliver-run-'),
      config: CONFIG,
      context: () => ({ provider: {}, owner: 'o', repo: 'r', self: null }),
      probe: async ({ dispatched = [] }) => {
        const inFlight = new Set(dispatched);
        const base = {
          inFlightRecords: [],
          doneIds: new Set(),
          blockedIds: [],
          foreignHeld: [],
          ...probed,
        };
        const raw = base.nodes ?? [];
        // Derived from the RAW labels, before the projection below hides them,
        // exactly as live-probe.js does: a claimed id still classifying
        // `ready` is one the label has not reached — a live init window, or a
        // spawn that never started one.
        const stalledDispatch =
          base.stalledDispatch ??
          raw
            .filter((n) => inFlight.has(n.id) && classifyStory(n) === 'ready')
            .map((n) => n.id)
            .sort((a, b) => a - b);
        const nodes = raw.map((n) =>
          inFlight.has(n.id)
            ? { ...n, labels: [...n.labels, 'agent::executing'] }
            : n,
        );
        return {
          ...base,
          nodes,
          stalledDispatch,
          inFlightRecords: nodes.filter((n) => inFlight.has(n.id)),
          inFlight: base.inFlight ?? inFlight.size,
        };
      },
      ...overrides,
    },
    deps,
  );

describe('deliver-run — one beat, one envelope (AC-1)', () => {
  it('lists each ready Story with its dispatch prompt path', async () => {
    const { envelope, exitCode } = await beat(
      { nodes: [node(101), node(102)] },
      { stories: '101,102' },
    );

    assert.strictEqual(exitCode, 0);
    assert.strictEqual(envelope.kind, 'deliver-run-beat');
    assert.deepEqual(
      envelope.ready.map((r) => r.id),
      [101, 102],
    );
    for (const entry of envelope.ready) {
      assert.strictEqual(
        path.basename(entry.promptPath),
        `dispatch-${entry.id}.md`,
      );
      assert.ok(readFileSync(entry.promptPath, 'utf8').length > 0);
    }
    assert.deepEqual(envelope.stories, [101, 102]);
    assert.strictEqual(envelope.done, false);
    assert.strictEqual(envelope.sessionTitle, null);
  });

  it('fails on a used-up limit before it records a Story as handed out', async () => {
    const cwd = makeTempDir('deliver-run-');
    const nodes = [node(101)];
    noteRefusedLimit({ resource: 'core', resetAtMs: Date.now() + 60_000 });
    await assert.rejects(
      beat({ nodes }, { stories: '101', cwd }),
      /rate limit exceeded \(core\): it resets at/,
    );

    const { envelope } = await beat({ nodes }, { stories: '101', cwd });
    assert.deepEqual(
      envelope.ready.map((r) => r.id),
      [101],
    );
  });

  it('reports the run done when every Story is done', async () => {
    const { envelope, exitCode } = await beat(
      {
        nodes: [node(101, { labels: ['agent::done'] })],
        doneIds: new Set([101]),
      },
      { stories: '101' },
    );

    assert.strictEqual(exitCode, 0);
    assert.strictEqual(envelope.done, true);
    assert.deepEqual(envelope.doneStories, [101]);
    assert.deepEqual(envelope.ready, []);
    assert.deepEqual(envelope.sessionTitle, titled('● #101: Story 101 title'));
  });

  it('preserves the tick exit code 2 for a dependency cycle', async () => {
    const { envelope, exitCode } = await beat(
      {
        nodes: [
          { ...node(101), dependsOn: [102] },
          { ...node(102), dependsOn: [101] },
        ],
      },
      { stories: '101,102' },
    );

    assert.strictEqual(exitCode, 2);
    assert.ok(envelope.cycleError);
  });

  it('preserves the tick exit code 3 for a wedged run', async () => {
    const { envelope, exitCode } = await beat(
      { nodes: [{ ...node(101), dependsOn: [999] }] },
      { stories: '101' },
    );

    assert.strictEqual(exitCode, 3);
    assert.ok(envelope.wedged);
  });

  it('preserves the tick exit code 4 for a blocked Story', async () => {
    const { envelope, exitCode } = await beat(
      {
        nodes: [node(101, { labels: ['agent::blocked'] })],
        blockedIds: [101],
      },
      { stories: '101' },
    );

    assert.strictEqual(exitCode, 4);
    assert.deepEqual(envelope.blocked, [101]);
    assert.ok(envelope.blockedReason);
    assert.deepEqual(envelope.sessionTitle, titled('⊗ #101: Story 101 title'));
  });

  it('keeps a Story resting at agent::closing after an agent-recovery block in flight, not blocked', async () => {
    const closing = node(101, { labels: ['agent::closing'] });
    assert.notEqual(classifyStory(closing), 'blocked');
    const { envelope, exitCode } = await beat(
      { nodes: [closing] },
      { stories: '101' },
    );

    assert.strictEqual(exitCode, 0);
    assert.ok(!envelope.blocked?.length);
    assert.notEqual(envelope.done, true);
  });

  it('reports an input error as exit 1 without ticking', async () => {
    const { envelope, exitCode } = await runDeliverRunBeat({
      stories: '',
      cwd: makeTempDir('deliver-run-'),
      config: CONFIG,
    });

    assert.strictEqual(exitCode, 1);
    assert.match(envelope.inputError, /--stories is required/);
  });
});

describe('deliver-run — --peek shows the next beat and changes nothing', () => {
  const FOREIGN = 999;
  const inFlight = node(103, {
    files: ['lib/held.js'],
    labels: ['agent::executing'],
  });
  const CASES = {
    'ready and in-flight Stories, with both kinds of withhold': {
      nodes: [
        node(101, { files: ['lib/a.js'] }),
        node(102, { files: ['lib/a.js'] }),
        inFlight,
        node(104, { files: ['lib/held.js'] }),
      ],
      inFlightRecords: [inFlight],
      inFlight: 1,
      exit: 0,
    },
    'a blocked sibling beside movable work': {
      nodes: [node(101, { labels: ['agent::blocked'] }), node(102)],
      blockedIds: [101],
      exit: 0,
    },
    'a run paused on a block': {
      nodes: [node(101, { labels: ['agent::blocked'] })],
      blockedIds: [101],
      exit: 4,
    },
    'a wedge on a blocker outside the set': {
      nodes: [node(101, { dependsOn: [FOREIGN] })],
      exit: 3,
    },
    'a dependency cycle': {
      nodes: [node(101, { dependsOn: [102] }), node(102, { dependsOn: [101] })],
      exit: 2,
    },
    'a finished run': {
      nodes: [node(101, { labels: ['agent::done'] })],
      doneIds: new Set([101]),
      exit: 0,
    },
  };

  /** The withheld rows of a peek, in the shape a beat reports them. */
  const withheldOf = (envelope) =>
    [
      ...envelope.inFlightReservation.withheld,
      ...envelope.footprintGuard.withheld.map((w) => ({
        ...w,
        reason: 'beat-peer',
      })),
    ].map(({ id, blockedBy, reason, paths }) => ({
      id,
      blockedBy,
      reason,
      paths,
    }));

  /** Every path under the checkout with its content, directories included. */
  const snapshot = (cwd) =>
    readdirSync(cwd, { recursive: true, withFileTypes: true })
      .map((entry) => {
        const full = path.join(entry.parentPath, entry.name);
        return [full, entry.isFile() ? readFileSync(full, 'utf8') : null];
      })
      .sort(([a], [b]) => (a < b ? -1 : 1));

  for (const [label, { exit, ...probed }] of Object.entries(CASES)) {
    it(`agrees with the beat that follows: ${label}`, async () => {
      const cwd = makeTempDir('deliver-run-');
      const args = {
        stories: probed.nodes.map((n) => n.id).join(','),
        cwd,
        // The fixture states its in-flight records; the stub would empty them.
        ...(probed.inFlightRecords
          ? {
              probe: async () => ({
                doneIds: new Set(),
                blockedIds: [],
                foreignHeld: [],
                ...probed,
              }),
            }
          : {}),
      };
      const seen = await peek(probed, args);
      assert.deepEqual(snapshot(cwd), [], 'no run folder is created');
      const next = await beat(probed, args);

      assert.strictEqual(seen.exitCode, exit);
      assert.strictEqual(next.exitCode, exit);
      assert.strictEqual(seen.envelope.kind, 'stories-ready-set');
      assert.deepEqual(
        seen.envelope.ready,
        next.envelope.ready.map((r) => r.id),
      );
      assert.deepEqual(withheldOf(seen.envelope), next.envelope.withheld);
      for (const key of [
        'inFlight',
        'concurrencyCap',
        'blocked',
        'blockedReason',
        'wedged',
        'cycleError',
        'foreignHeld',
        'stalledDispatch',
      ]) {
        assert.deepEqual(seen.envelope[key], next.envelope[key], key);
      }
      assert.strictEqual(seen.envelope.epilogueDue, next.envelope.done);
    });
  }

  it('covers both withhold kinds in the first case', async () => {
    const { exit: _exit, ...probed } = Object.values(CASES)[0];
    const { envelope } = await peek(probed, {
      stories: '101,102,103,104',
      probe: async () => ({
        doneIds: new Set(),
        blockedIds: [],
        foreignHeld: [],
        ...probed,
      }),
    });
    assert.deepEqual(
      withheldOf(envelope).map(({ id, reason }) => [id, reason]),
      [
        [104, 'in-flight-earlier-beat'],
        [102, 'beat-peer'],
      ],
    );
  });

  it('reads the ledger: a handed-out Story is not ready, and no file changes', async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = { nodes: [node(101), node(102)] };
    const args = { stories: '101,102', cwd };
    const first = await beat({ nodes: [node(101)] }, args);
    assert.deepEqual(
      first.envelope.ready.map((r) => r.id),
      [101],
    );
    const before = snapshot(cwd);

    const { envelope, exitCode } = await peek(probed, args);
    assert.strictEqual(exitCode, 0);
    assert.deepEqual(envelope.ready, [102]);
    assert.strictEqual(envelope.inFlight, 1);
    assert.deepEqual(envelope.stalledDispatch, [101]);
    assert.deepEqual(snapshot(cwd), before);

    const next = await beat(probed, args);
    assert.deepEqual(
      next.envelope.ready.map((r) => r.id),
      [102],
    );
  });

  it('writes no docs digest or title state where a beat would write both', async () => {
    const cwd = makeTempDir('deliver-run-');
    writeFileSync(path.join(cwd, 'guide.md'), '# Guide\n\n## One\n\nText.\n');
    const args = {
      stories: '101',
      cwd,
      config: {
        ...CONFIG,
        project: {
          paths: { tempRoot: 'temp', docsRoot: cwd },
          docsContextFiles: ['guide.md'],
        },
      },
    };
    const probed = {
      nodes: [node(101, { labels: ['agent::blocked'] })],
      blockedIds: [101],
    };
    const before = snapshot(cwd);
    await peek(probed, args);
    assert.deepEqual(snapshot(cwd), before);

    const { envelope } = await beat(probed, args);
    assert.ok(existsSync(envelope.docsDigestPath));
    assert.ok(existsSync(path.join(envelope.runTempDir, 'session-title.json')));
  });

  it('honours --run-id when it looks for the ledger', async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = { nodes: [node(101)] };
    await beat(probed, { stories: '101', cwd, runId: 'pinned' });
    const pinned = await peek(probed, {
      stories: '101',
      cwd,
      runId: 'pinned',
    });
    assert.deepEqual(pinned.envelope.ready, []);
    const derived = await peek(probed, { stories: '101', cwd });
    assert.deepEqual(derived.envelope.ready, [101]);
  });

  it('refuses --handoff and a missing --stories without ticking', async () => {
    const tickFn = () => assert.fail('must not tick');
    const both = await runDeliverRunPeek(
      { stories: '101', handoff: ['101'], config: CONFIG },
      { tickFn },
    );
    assert.strictEqual(both.exitCode, 1);
    assert.match(both.envelope.inputError, /--peek .*--handoff/);

    const none = await runDeliverRunPeek({ config: CONFIG }, { tickFn });
    assert.strictEqual(none.exitCode, 1);
    assert.match(none.envelope.inputError, /--stories is required/);
  });

  it('fails on a used-up limit, as the beat does', async () => {
    noteRefusedLimit({ resource: 'core', resetAtMs: Date.now() + 60_000 });
    await assert.rejects(
      peek({ nodes: [node(101)] }, { stories: '101' }),
      /rate limit exceeded \(core\)/,
    );
  });
});

describe('deliver-run — the run ledger (AC-2)', () => {
  it('withholds on a repeat beat with no --dispatched from the caller', async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = { nodes: [node(101), node(102)] };

    const first = await beat(probed, { stories: '101,102', cwd });
    assert.deepEqual(
      first.envelope.ready.map((r) => r.id),
      [101, 102],
    );

    // The second beat sees the identical live state — nothing has been
    // labelled yet, which is exactly the init window --dispatched existed to
    // close — and must still hand out nothing.
    const second = await beat(probed, { stories: '101,102', cwd });
    assert.deepEqual(second.envelope.ready, []);
    assert.strictEqual(second.exitCode, 0, 'a waiting beat is not a wedge');
  });

  it('records the handed-out ids in the ledger under the run temp dir', async () => {
    const cwd = makeTempDir('deliver-run-');
    const { envelope } = await beat(
      { nodes: [node(101), node(102)] },
      { stories: '101,102', cwd },
    );

    const ledgerPath = path.join(envelope.runTempDir, 'ledger.json');
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.strictEqual(ledger.kind, 'deliver-run-ledger');
    assert.deepEqual(ledger.dispatched, [101, 102]);
    assert.deepEqual(readLedgerDispatched(ledgerPath), [101, 102]);
  });

  it('names the run folder after --run-id, and refuses one with a separator', async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = { nodes: [node(101)] };
    const { envelope } = await beat(probed, {
      stories: '101',
      cwd,
      runId: 'nightly',
    });
    assert.equal(envelope.runTempDir, path.join(cwd, 'temp', 'run-nightly'));

    for (const runId of ['../../escape', 'a/b', 'a\\b', '']) {
      const bare = makeTempDir('deliver-run-');
      const res = await beat(probed, { stories: '101', cwd: bare, runId });
      assert.strictEqual(res.exitCode, 1);
      assert.match(res.envelope.inputError, /^\[deliver-run\] --run-id: /);
      const seen = await peek(probed, { stories: '101', cwd: bare, runId });
      assert.strictEqual(seen.exitCode, 1);
      assert.match(seen.envelope.inputError, /^\[deliver-run\] --run-id: /);
      assert.equal(existsSync(path.join(bare, 'temp')), false);
    }
  });

  it('dates the ledger on a beat that hands nothing out, so the run reads as alive', async () => {
    const cwd = makeTempDir('deliver-run-');
    const first = await beat({ nodes: [node(101)] }, { stories: '101', cwd });
    const ledgerPath = path.join(first.envelope.runTempDir, 'ledger.json');
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    utimesSync(ledgerPath, old, old);
    const before = readFileSync(ledgerPath, 'utf8');
    await peek({ nodes: [node(101)] }, { stories: '101', cwd });
    assert.ok(
      Date.now() - statSync(ledgerPath).mtimeMs > 60_000,
      'a peek writes nothing, dates included',
    );

    const { exitCode } = await runDeliverRunBeat(
      { stories: '101', cwd, config: CONFIG },
      {
        tickFn: async () => ({
          envelope: { ready: [], blocked: [101], epilogueDue: false },
          exitCode: 4,
          records: [],
        }),
      },
    );
    assert.strictEqual(exitCode, 4);
    assert.strictEqual(readFileSync(ledgerPath, 'utf8'), before);
    assert.ok(Date.now() - statSync(ledgerPath).mtimeMs < 60_000);
  });

  it('derives one stable run id per Story set', () => {
    assert.strictEqual(deriveRunId([102, 101]), deriveRunId([101, 102]));
    assert.notStrictEqual(deriveRunId([101, 102]), deriveRunId([101, 103]));
    assert.match(deriveRunId([101]), /^[0-9a-f]{8}$/);
  });

  it('treats a missing or corrupt ledger as empty rather than fatal', () => {
    const dir = makeTempDir('deliver-run-');
    assert.deepEqual(readLedgerDispatched(path.join(dir, 'nope.json')), []);
    assert.deepEqual(
      readLedgerDispatched(path.join(dir, 'bad.json'), {
        readFileFn: () => 'not json',
      }),
      [],
    );
  });
});

describe('deliver-run — stage-transition session titles', () => {
  it('names landing on the beat a one-Story run hands back its close', async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = { nodes: [node(101)] };

    const handoff = await beat(probed, {
      stories: '101',
      handoff: ['101'],
      cwd,
    });
    assert.deepEqual(
      handoff.envelope.sessionTitle,
      titled('◕ #101: Story 101 title'),
    );
    const next = await beat(probed, { stories: '101', cwd });
    assert.strictEqual(next.envelope.sessionTitle, null);
    // A later session re-handing back the same close is retitled again.
    const again = await beat(probed, { stories: '101', handoff: ['101'], cwd });
    assert.deepEqual(
      again.envelope.sessionTitle,
      titled('◕ #101: Story 101 title'),
    );
  });

  it('never names landing on a multi-Story run', async () => {
    const { envelope } = await beat(
      { nodes: [node(101), node(102)] },
      { stories: '101,102', handoff: ['101'] },
    );
    assert.strictEqual(envelope.sessionTitle, null);
  });

  it('names deliver on the first beat after a block clears', async () => {
    const cwd = makeTempDir('deliver-run-');
    const args = { stories: '101,102', cwd };
    const blocked = await beat(
      {
        nodes: [
          node(101, { labels: ['agent::blocked'] }),
          node(102, { dependsOn: [101] }),
        ],
        blockedIds: [101],
      },
      args,
    );
    assert.strictEqual(blocked.exitCode, 4);
    assert.deepEqual(
      blocked.envelope.sessionTitle,
      titled('⊗ #101: Story 101 title'),
    );

    const probed = { nodes: [node(101), node(102)] };
    const resumed = await beat(probed, args);
    assert.deepEqual(
      resumed.envelope.sessionTitle,
      titled('◑ #101 #102: Story 101 title'),
    );
    const steady = await beat(probed, args);
    assert.strictEqual(steady.envelope.sessionTitle, null);
  });

  it('is not titled blocked while a sibling still moves, and still names the blocked Story', async () => {
    const { envelope, exitCode } = await beat(
      {
        nodes: [node(101, { labels: ['agent::blocked'] }), node(102)],
        blockedIds: [101],
      },
      { stories: '101,102' },
    );
    assert.strictEqual(exitCode, 0);
    assert.strictEqual(envelope.sessionTitle, null);
    assert.deepEqual(envelope.blocked, [101]);
  });

  it('titles a block by the first blocked Story, not the first of the run', async () => {
    const { envelope } = await beat(
      {
        nodes: [
          node(101, { labels: ['agent::done'] }),
          node(102, { labels: ['agent::blocked'] }),
        ],
        doneIds: new Set([101]),
        blockedIds: [102],
      },
      { stories: '101,102' },
    );
    assert.deepEqual(envelope.sessionTitle, titled('⊗ #102: Story 102 title'));
  });

  describe('a run started from one Epic', () => {
    const epicContext =
      (getTicket = async () => ({ title: 'Board', labels: ['type::epic'] })) =>
      () => ({ provider: { getTicket }, owner: 'o', repo: 'r', self: null });
    const blockedProbe = {
      nodes: [
        node(101, { labels: ['agent::blocked'] }),
        node(102, { dependsOn: [101] }),
      ],
      blockedIds: [101],
    };

    it('names the Epic while blocked, delivering again and delivered', async () => {
      const cwd = makeTempDir('deliver-run-');
      const args = {
        stories: '101,102',
        epic: '200',
        cwd,
        context: epicContext(),
      };
      const blocked = await beat(blockedProbe, args);
      assert.deepEqual(
        blocked.envelope.sessionTitle,
        titled('⊗ Epic #200: Board'),
      );
      assert.deepEqual(blocked.envelope.blocked, [101]);
      assert.strictEqual(blocked.envelope.runId, deriveRunId([101, 102]));

      const resumed = await beat({ nodes: [node(101), node(102)] }, args);
      assert.deepEqual(
        resumed.envelope.sessionTitle,
        titled('◑ Epic #200: Board'),
      );

      const done = await beat(
        {
          nodes: [101, 102].map((id) => node(id, { labels: ['agent::done'] })),
          doneIds: new Set([101, 102]),
        },
        args,
      );
      assert.deepEqual(
        done.envelope.sessionTitle,
        titled('● Epic #200: Board'),
      );
    });

    it('keeps the Epic id when its title cannot be read', async () => {
      const { envelope, exitCode } = await beat(blockedProbe, {
        stories: '101,102',
        epic: '#200',
        context: epicContext(async () => {
          throw new Error('network down');
        }),
      });
      assert.strictEqual(exitCode, 4);
      assert.deepEqual(envelope.sessionTitle, titled('⊗ Epic #200'));
    });

    it('refuses a value that is not one id', async () => {
      const { envelope, exitCode } = await beat(blockedProbe, {
        stories: '101,102',
        epic: '200,201',
      });
      assert.strictEqual(exitCode, 1);
      assert.match(envelope.inputError, /--epic takes one Epic id/);
    });
  });

  it('names nothing when delivery.routing.sessionTitles is false', async () => {
    const off = {
      ...CONFIG,
      delivery: { ...CONFIG.delivery, routing: { sessionTitles: false } },
    };
    const done = await beat(
      {
        nodes: [node(101, { labels: ['agent::done'] })],
        doneIds: new Set([101]),
      },
      { stories: '101', config: off },
    );
    assert.strictEqual(done.envelope.done, true);
    assert.strictEqual(done.envelope.sessionTitle, null);

    const handoff = await beat(
      { nodes: [node(101)] },
      { stories: '101', handoff: ['101'], config: off },
    );
    assert.strictEqual(handoff.envelope.sessionTitle, null);
  });

  it('reads an unreadable title state as no prior title', async () => {
    const cwd = makeTempDir('deliver-run-');
    const first = await beat({ nodes: [node(101)] }, { stories: '101', cwd });
    const statePath = path.join(
      first.envelope.runTempDir,
      'session-title.json',
    );
    writeFileSync(statePath, 'not json');

    const { envelope, exitCode } = await beat(
      { nodes: [node(101)] },
      { stories: '101', handoff: ['101'], cwd },
    );
    assert.strictEqual(exitCode, 0);
    assert.deepEqual(envelope.sessionTitle, titled('◕ #101: Story 101 title'));
  });
});

describe('deliver-run — the dispatch prompt (AC-3)', () => {
  it('carries what differs per Story and none of the worker procedure', async () => {
    const cwd = makeTempDir('deliver-run-');
    const { envelope } = await beat(
      { nodes: [node(101, { files: ['.agents/scripts/lib/Logger.js'] })] },
      { stories: '101', cwd },
    );

    const prompt = readFileSync(envelope.ready[0].promptPath, 'utf8');
    assert.match(prompt, /Deliver Story #101/);
    assert.match(prompt, /gh issue view 101/);
    assert.ok(prompt.includes(`Main checkout (\`<main-repo>\`): \`${cwd}\``));
    assert.match(prompt, /Docs digest: none/);
    assert.doesNotMatch(
      prompt,
      /self-eval|acceptance-eval|verdict|ceremony|critic/i,
    );
    assert.doesNotMatch(
      prompt,
      /story-handoff\.js|single-story-init\.js|workCwd/,
      'the boot context owns the procedure; a copy here is one more to drift',
    );
    assert.doesNotMatch(prompt, /checklist/i);
  });

  it('sends an agent booted as another type to the worker contract', () => {
    const mainRepo = path.resolve('/repo');
    const prompt = renderDispatchPrompt({
      storyId: 7,
      mainRepo,
      docsDigestPath: null,
    });
    const contract = path.join(
      mainRepo,
      '.agents',
      'agents',
      'story-worker.md',
    );
    assert.ok(prompt.includes(`\`${contract}\` first`), prompt);
  });

  it("embeds the Story's Context and References sections verbatim (Story #5518)", async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = node(101);
    probed.body = [
      probed.body,
      '',
      '## Context',
      'The probe found `foo()` at lib/a.js:12.',
      '',
      '## References',
      '- `lib/a.js` — exists',
      '',
      '## Non-Goals',
      '- nothing else',
    ].join('\n');
    const { envelope } = await beat(
      { nodes: [probed] },
      { stories: '101', cwd },
    );
    const prompt = readFileSync(envelope.ready[0].promptPath, 'utf8');
    assert.match(
      prompt,
      /## Context\n\nThe probe found `foo\(\)` at lib\/a\.js:12\./,
    );
    assert.match(prompt, /## References\n\n- `lib\/a\.js` — exists/);
    assert.doesNotMatch(prompt, /Non-Goals/, 'only the two sections embed');
  });

  it('embeds nothing when the body carries neither section', () => {
    assert.deepEqual(extractBodySections(bodyFor(1, 'lib/a.js')), []);
    assert.deepEqual(extractBodySections('## Context\n\n## Goal\nx'), []);
  });

  it('names no workflow doc (Story #5518)', () => {
    const prompt = renderDispatchPrompt({
      storyId: 7,
      mainRepo: '/repo',
      docsDigestPath: null,
    });
    assert.doesNotMatch(prompt, /workflows|deliver-story|deliver-run/);
    assert.doesNotMatch(prompt, /Steps 0 through 2\.5/);
  });
});

describe('deliver-run — workers in their own cloud sessions', () => {
  const CLOUD = { env: { CLAUDE_CODE_REMOTE: 'true' } };
  const WORKERS = { ...CLOUD, cloudWorkers: true };
  const IDS = [101, 102, 103, 104, 105, 106, 107, 108, 109];
  const stories = IDS.join(',');
  const nodes = IDS.map((id) => node(id));
  const readyIds = (envelope) => envelope.ready.map((r) => r.id);

  it('hands out up to the cloud cap in one beat, and --peek names its key', async () => {
    const { envelope } = await beat({ nodes }, { stories, ...WORKERS });
    assert.deepEqual(readyIds(envelope), IDS.slice(0, 8));
    assert.strictEqual(envelope.concurrencyCap, 8);

    const { envelope: next } = await peek({ nodes }, { stories, ...WORKERS });
    assert.strictEqual(next.capPrecedence.source, 'cloud-config');
    assert.match(next.capPrecedence.note, /cloudConcurrencyCap/);
  });

  it('lets --concurrency win', async () => {
    const { envelope } = await beat(
      { nodes },
      { stories, ...WORKERS, concurrency: '2' },
    );
    assert.deepEqual(readyIds(envelope), [101, 102]);
  });

  it('hands out one Story in a cloud session without the flag', async () => {
    const { envelope } = await beat({ nodes }, { stories, ...CLOUD });
    assert.deepEqual(readyIds(envelope), [101]);
  });

  it('still withholds a shared file, a dependent and a foreign lease', async () => {
    const { envelope } = await beat(
      {
        nodes: [
          node(101, { files: ['lib/a.js'] }),
          node(102, { files: ['lib/a.js'] }),
          node(103, { dependsOn: [101] }),
          node(104, { labels: ['agent::executing'] }),
          node(105),
        ],
        foreignHeld: [{ id: 104, holder: 'someone-else' }],
        inFlight: 1,
      },
      { stories: '101-105', ...WORKERS },
    );
    assert.deepEqual(readyIds(envelope), [101, 105]);
    assert.deepEqual(envelope.foreignHeld, [
      { id: 104, holder: 'someone-else' },
    ]);
  });

  it('writes a prompt that stands alone in another clone', async () => {
    const cwd = makeTempDir('deliver-run-');
    const { envelope } = await beat(
      { nodes: [node(101)] },
      { stories: '101', cwd, ...WORKERS },
    );
    const prompt = readFileSync(envelope.ready[0].promptPath, 'utf8');
    assert.ok(!prompt.includes(cwd), prompt);
    assert.doesNotMatch(prompt, /main-repo|docs digest|story-worker/i);
    assert.match(prompt, /\/mandrel-deliver 101 --yes/);
    const [workflow] = prompt.match(/\.agents\/workflows\/[\w-]+\.md/);
    assert.ok(existsSync(path.join(REPO_ROOT, workflow)), workflow);
    assert.match(prompt, /until its pull request merges/);
    assert.match(prompt, /Nobody is at the keyboard/);
  });

  it('refuses the flag outside a cloud session, on a beat and a peek', async () => {
    for (const run of [beat, peek]) {
      const { envelope, exitCode } = await run(
        { nodes },
        { stories, cloudWorkers: true, env: {} },
      );
      assert.strictEqual(exitCode, 1);
      assert.match(
        envelope.inputError,
        /--cloud-workers needs .*cloud session/,
      );
    }
  });

  it('refuses the flag with --handoff', async () => {
    const { envelope, exitCode } = await beat(
      { nodes },
      { stories, ...WORKERS, handoff: ['101'] },
    );
    assert.strictEqual(exitCode, 1);
    assert.match(envelope.inputError, /--cloud-workers .* --handoff/);
  });

  it('reads the flag from the command line', () => {
    const result = spawnSync(
      process.execPath,
      [CLI, '--stories', '101', '--cloud-workers', '--handoff', '101'],
      { cwd: makeTempDir('deliver-run-'), encoding: 'utf8' },
    );
    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /--cloud-workers cannot be combined/);
  });
});

describe('deliver-run — the close command (AC-4)', () => {
  it('adds --merge-watch-mode async on a multi-Story run', async () => {
    const { envelope } = await beat(
      { nodes: [node(101), node(102)] },
      { stories: '101,102', handoff: ['101'] },
    );

    assert.deepEqual(
      envelope.close.map((c) => c.id),
      [101],
    );
    assert.match(envelope.close[0].command, /single-story-close\.js/);
    assert.match(envelope.close[0].command, /--story 101/);
    assert.match(envelope.close[0].command, /--merge-watch-mode async/);
  });

  it('omits the async flag for a run of one', async () => {
    const { envelope } = await beat(
      { nodes: [node(101)] },
      { stories: '101', handoff: ['101'] },
    );

    assert.doesNotMatch(envelope.close[0].command, /merge-watch-mode/);
  });

  it('renders one close entry per --handoff', async () => {
    const { envelope } = await beat(
      { nodes: [node(101), node(102), node(103)] },
      { stories: '101,102,103', handoff: ['101', '102'] },
    );

    assert.deepEqual(
      envelope.close.map((c) => c.id),
      [101, 102],
    );
  });

  it('pins the close command at the main checkout', () => {
    const command = renderCloseCommand({
      storyId: 5,
      mainRepo: '/main/repo',
      storyCount: 1,
    });
    // `renderCloseCommand` builds the script path with `path.join`, so the
    // separator is the host's. Deriving the expectation the same way keeps the
    // assertion true on Windows, where the literal would read `\main\repo\...`.
    const closeScript = path.join(
      '/main/repo',
      '.agents',
      'scripts',
      'single-story-close.js',
    );
    assert.strictEqual(
      command,
      `node ${closeScript} --story 5 --cwd /main/repo`,
    );
  });
});

describe('deliver-run — the worker model on the close command (#5519)', () => {
  it('a multi-Story close carries the resolved story-worker model', async () => {
    const { envelope } = await beat(
      { nodes: [node(101), node(102)] },
      { stories: '101,102', handoff: ['101'] },
    );
    // The temp checkout ships no role file, so the default resolves to inherit.
    assert.match(envelope.close[0].command, /--worker-model inherit$/);
  });

  it('renders async only for a multi-Story close; the worker model for every close', () => {
    const render = (storyCount) =>
      renderCloseCommand({
        storyId: 5,
        mainRepo: '/r',
        storyCount,
        workerModel: 'sonnet',
      });
    assert.match(render(2), /--merge-watch-mode async --worker-model sonnet$/);
    assert.match(render(1), /--cwd \/r --worker-model sonnet$/);
  });

  it('resolves the shipped role default, then an agentModels override', () => {
    assert.equal(
      resolveStoryWorkerModel({ config: CONFIG, mainRepo: REPO_ROOT }),
      'inherit',
    );
    const overridden = {
      ...CONFIG,
      delivery: { routing: { agentModels: { 'story-worker': 'sonnet' } } },
    };
    assert.equal(
      resolveStoryWorkerModel({ config: overridden, mainRepo: REPO_ROOT }),
      'sonnet',
    );
  });

  it('reads the frontmatter default and falls to inherit without a role file', () => {
    const readFileFn = () =>
      '---\nname: story-worker\nmodel: haiku\n---\nbody\n';
    assert.equal(
      resolveStoryWorkerModel(
        { config: CONFIG, mainRepo: '/r' },
        { readFileFn },
      ),
      'haiku',
    );
    const missing = () => {
      throw Object.assign(new Error('nope'), { code: 'ENOENT' });
    };
    assert.equal(
      resolveStoryWorkerModel(
        { config: CONFIG, mainRepo: '/r' },
        { readFileFn: missing },
      ),
      'inherit',
    );
  });

  it('a general-purpose fallback worker runs on the session model', () => {
    const readFileFn = () => '---\nmodel: haiku\n---\n';
    const config = {
      ...CONFIG,
      delivery: { routing: { roleScopedAgents: false } },
    };
    assert.equal(
      resolveStoryWorkerModel({ config, mainRepo: '/r' }, { readFileFn }),
      'inherit',
    );
  });
});

describe('deliver-run — a dispatch that never reached init (#5363)', () => {
  it('names a ledgered id live state still reports as agent::ready', async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = { nodes: [node(101), node(102)] };

    await beat(probed, { stories: '101,102', cwd });
    // Nothing has moved: both ids are ledgered and both still read ready.
    const { envelope, exitCode } = await beat(probed, {
      stories: '101,102',
      cwd,
    });

    assert.strictEqual(exitCode, 0, 'a stalled dispatch is not a wedge');
    assert.deepEqual(envelope.stalledDispatch, [101, 102]);
    assert.ok(envelope.stalledDispatchReason);
    assert.match(envelope.stalledDispatchReason, /#101, #102/);
  });

  it('reports it as its own reason, not a footprint withhold or a foreign lease', async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = { nodes: [node(101)] };

    await beat(probed, { stories: '101', cwd });
    const { envelope } = await beat(probed, { stories: '101', cwd });

    assert.deepEqual(envelope.stalledDispatch, [101]);
    assert.deepEqual(
      envelope.withheld,
      [],
      'no peer blocks it and no paths collide — it is not a footprint withhold',
    );
    assert.deepEqual(envelope.foreignHeld, []);
  });

  it('states the recovery: the ledger path and the run-id flag (AC-2)', async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = { nodes: [node(101)] };

    await beat(probed, { stories: '101', cwd });
    const { envelope } = await beat(probed, { stories: '101', cwd });

    const ledgerPath = path.join(envelope.runTempDir, 'ledger.json');
    assert.ok(
      envelope.stalledDispatchReason.includes(ledgerPath),
      'the operator must not have to derive the ledger path',
    );
    assert.ok(
      envelope.stalledDispatchReason.includes(`--run-id ${envelope.runId}`),
      'and must be told which flag pins the same run directory',
    );
    assert.match(envelope.stalledDispatchReason, /agent::ready/);
  });

  it('does not report a ledgered id that has moved on (AC-3)', async () => {
    const cwd = makeTempDir('deliver-run-');
    await beat(
      { nodes: [node(101), node(102), node(103)] },
      {
        stories: '101,102,103',
        cwd,
      },
    );

    const { envelope } = await beat(
      {
        nodes: [
          node(101, { labels: ['agent::executing'] }),
          node(102, { labels: ['agent::closing'] }),
          node(103, { labels: ['agent::done'] }),
        ],
        doneIds: new Set([103]),
      },
      { stories: '101,102,103', cwd },
    );

    assert.deepEqual(envelope.stalledDispatch, []);
    assert.strictEqual(envelope.stalledDispatchReason, null);
  });

  it('leaves the ready set and the ledger untouched (AC-4)', async () => {
    const cwd = makeTempDir('deliver-run-');
    const probed = { nodes: [node(101), node(102)] };

    const first = await beat(probed, { stories: '101,102', cwd });
    assert.deepEqual(
      first.envelope.ready.map((r) => r.id),
      [101, 102],
      'a healthy first beat hands out both, exactly as before',
    );
    assert.deepEqual(first.envelope.stalledDispatch, []);

    const second = await beat(probed, { stories: '101,102', cwd });
    assert.deepEqual(second.envelope.ready, [], 'still withheld, not released');
    assert.strictEqual(second.envelope.inFlight, 2);
    const ledger = JSON.parse(
      readFileSync(
        path.join(second.envelope.runTempDir, 'ledger.json'),
        'utf8',
      ),
    );
    assert.deepEqual(ledger.dispatched, [101, 102], 'no id is dropped');
  });

  it('renders no reason when nothing is stalled', () => {
    assert.strictEqual(
      renderStalledDispatchReason([], {
        ledgerPath: '/t/ledger.json',
        runId: 'abc',
      }),
      null,
    );
    assert.strictEqual(
      renderStalledDispatchReason(undefined, {
        ledgerPath: '/t/ledger.json',
        runId: 'abc',
      }),
      null,
    );
  });
});

describe('deliver-run — id resolution', () => {
  it('expands ranges in --stories and --handoff', () => {
    const { ids, handoffIds, error } = resolveRunIds({
      stories: '101,103-105',
      handoff: ['103', '104'],
    });
    assert.strictEqual(error, null);
    assert.deepEqual(ids, [101, 103, 104, 105]);
    assert.deepEqual(handoffIds, [103, 104]);
  });

  it('refuses a backwards range rather than guessing', () => {
    const { error } = resolveRunIds({ stories: '105-101' });
    assert.match(error, /runs backwards/);
  });
});

describe('deliver-run — CLI', () => {
  it('prints usage for --help without ticking', () => {
    const out = spawnSync(process.execPath, [CLI, '--help'], {
      encoding: 'utf8',
    });
    assert.strictEqual(out.status, 0);
    assert.match(out.stdout, /deliver-run\.js --stories/);
    assert.match(out.stdout, /--handoff/);
    assert.match(out.stdout, /--merge-watch-mode async/);
    assert.match(out.stdout, /--peek/);
    assert.match(
      out.stdout,
      /crossRunOverlaps \(--peek envelope\) is ADVISORY/,
    );
    assert.match(out.stdout, /crossRunOverlapProbe: "unavailable"/);
  });

  it('exits 1 on --peek with --handoff and creates nothing', () => {
    const cwd = makeTempDir('deliver-run-');
    const out = spawnSync(
      process.execPath,
      [CLI, '--stories', '101', '--peek', '--handoff', '101', '--cwd', cwd],
      { encoding: 'utf8' },
    );
    assert.strictEqual(out.status, 1);
    assert.match(JSON.parse(out.stdout).inputError, /--peek .*--handoff/);
    assert.match(out.stderr, /deliver-run: .*--peek/);
    assert.deepEqual(readdirSync(cwd), []);
  });

  it('leaves --help to the CLI bootstrap, which never reaches main (AC-7)', () => {
    // `runAsCli` intercepts --help/-h before `main` runs
    const short = spawnSync(process.execPath, [CLI, '-h'], {
      encoding: 'utf8',
    });
    assert.strictEqual(short.status, 0);
    assert.match(short.stdout, /deliver-run\.js --stories/);
    const source = readFileSync(
      path.join(REPO_ROOT, '.agents', 'scripts', 'deliver-run.js'),
      'utf8',
    );
    assert.doesNotMatch(source, /help: \{ type: 'boolean'/);
  });

  it('exits 1 on a missing --stories', () => {
    const out = spawnSync(process.execPath, [CLI], { encoding: 'utf8' });
    assert.strictEqual(out.status, 1);
    assert.match(out.stdout, /--stories is required/);
  });
});

describe('deliver-run — a Story that blocked before', () => {
  it('gets the same ready entry and close command as any other', async () => {
    for (let i = 0; i < 2; i += 1) {
      await emitRuntimeFriction({
        storyId: 8802,
        category: RUNTIME_FRICTION_CATEGORIES.STORY_BLOCKED,
        tool: 'transitionTicketState',
        details: { toState: 'agent::blocked' },
        config: CONFIG,
      });
    }
    const { envelope } = await beat(
      { nodes: [node(8801), node(8802)] },
      { stories: '8801,8802', handoff: ['8802'] },
    );
    assert.deepEqual(
      envelope.ready.map((entry) => Object.keys(entry).sort()),
      envelope.ready.map(() => ['id', 'promptPath']),
    );
    assert.ok(envelope.ready.some((entry) => entry.id === 8802));
    assert.match(envelope.close[0].command, /--worker-model inherit$/);
  });
});

describe('deliver-run — confirm[] (Story #5705)', () => {
  it('renders a confirm-merge command per closed Story missing agent::done', async () => {
    const { envelope, exitCode } = await beat(
      {
        nodes: [
          node(101, { labels: ['agent::closing'] }),
          node(102, { dependsOn: [101], labels: ['agent::ready'] }),
        ],
        doneIds: new Set([101]),
        confirmIds: [101],
      },
      { stories: '101,102' },
    );

    assert.strictEqual(exitCode, 0);
    assert.deepEqual(envelope.confirm, [
      {
        id: 101,
        command:
          'node .agents/scripts/single-story-confirm-merge.js --story 101',
      },
    ]);
    assert.deepEqual(
      envelope.ready.map((r) => r.id),
      [102],
      'a pending confirm never withholds a dependent',
    );
  });

  it('keeps done true with a non-empty confirm[], and empties it once each is agent::done', async () => {
    const pending = await beat(
      {
        nodes: [node(101, { labels: ['agent::closing'] })],
        doneIds: new Set([101]),
        confirmIds: [101],
      },
      { stories: '101' },
    );
    assert.strictEqual(pending.envelope.done, true);
    assert.deepEqual(
      pending.envelope.confirm.map((c) => c.id),
      [101],
    );

    const settled = await beat(
      {
        nodes: [node(101, { labels: ['agent::done'] })],
        doneIds: new Set([101]),
        confirmIds: [],
      },
      { stories: '101' },
    );
    assert.deepEqual(settled.envelope.confirm, []);
  });

  it('defaults confirm[] to empty when the tick carries none', async () => {
    const { envelope } = await beat({ nodes: [node(101)] }, { stories: '101' });
    assert.deepEqual(envelope.confirm, []);
  });

  it('tolerates a tick envelope with no confirm field at all', async () => {
    const { envelope } = await runDeliverRunBeat(
      { stories: '101', cwd: makeTempDir('deliver-run-'), config: CONFIG },
      {
        tickFn: async () => ({
          envelope: { ready: [], done: [], epilogueDue: false },
          exitCode: 0,
          records: [],
        }),
      },
    );
    assert.deepEqual(envelope.confirm, []);
  });
});

describe('deliver-run — a blocked sibling does not stop the run', () => {
  const BLOCKED = { labels: ['agent::blocked'] };

  it('exits 0 with the dispatchable id ready and the blocked id reported', async () => {
    const { envelope, exitCode } = await beat(
      { nodes: [node(101, BLOCKED), node(102)], blockedIds: [101] },
      { stories: '101,102' },
    );
    assert.strictEqual(exitCode, 0);
    assert.deepEqual(
      envelope.ready.map((r) => r.id),
      [102],
    );
    assert.deepEqual(envelope.blocked, [101]);
    assert.ok(envelope.blockedReason);
    const ledger = JSON.parse(
      readFileSync(path.join(envelope.runTempDir, 'ledger.json'), 'utf8'),
    );
    assert.deepEqual(ledger.dispatched, [102]);
  });

  it('exits 0 while a handed-off Story awaits close', async () => {
    const { envelope, exitCode } = await runDeliverRunBeat(
      {
        stories: '101,102',
        handoff: ['102'],
        cwd: makeTempDir('deliver-run-'),
        config: CONFIG,
      },
      {
        tickFn: async () => ({
          envelope: { ready: [], blocked: [101], epilogueDue: false },
          exitCode: 4,
          records: [],
        }),
      },
    );
    assert.strictEqual(exitCode, 0);
    assert.deepEqual(
      envelope.close.map((c) => c.id),
      [102],
    );
  });

  it('reports done: false and exits 4 when every other Story has landed', async () => {
    const { envelope, exitCode } = await beat(
      {
        nodes: [node(101, BLOCKED), node(102, { labels: ['agent::done'] })],
        doneIds: new Set([102]),
        blockedIds: [101],
      },
      { stories: '101,102' },
    );
    assert.strictEqual(exitCode, 4);
    assert.strictEqual(envelope.done, false);
    assert.deepEqual(envelope.blocked, [101]);
  });

  it('leaves the ledger unchanged when the beat exits non-zero', async () => {
    const cwd = makeTempDir('deliver-run-');
    const first = await beat(
      { nodes: [node(101), node(102, BLOCKED)], blockedIds: [102] },
      { stories: '101,102', cwd },
    );
    const ledgerPath = path.join(first.envelope.runTempDir, 'ledger.json');
    const before = readFileSync(ledgerPath, 'utf8');

    const { exitCode } = await runDeliverRunBeat(
      { stories: '101,102', cwd, config: CONFIG },
      {
        tickFn: async () => ({
          envelope: { ready: [102], blocked: [102], epilogueDue: false },
          exitCode: 4,
          records: [],
        }),
      },
    );
    assert.strictEqual(exitCode, 4);
    assert.strictEqual(readFileSync(ledgerPath, 'utf8'), before);
  });
});

describe('deliver-run — a container Epic id', () => {
  const EPIC = 200;
  const labelled = (number, labels, over = {}) => ({
    number,
    title: `Issue ${number}`,
    body: bodyFor(number, `lib/story-${number}.js`),
    labels,
    state: 'open',
    blockedByTotal: 0,
    ...over,
  });

  /** One beat over the real probe; `closed` names the child Stories landed. */
  async function epicBeat({ stories, closed = [], cwd }) {
    const child = (id) =>
      labelled(
        id,
        ['type::story', closed.includes(id) ? 'agent::done' : 'agent::ready'],
        {
          state: closed.includes(id) ? 'closed' : 'open',
        },
      );
    const issues = {
      101: child(101),
      102: child(102),
      103: labelled(103, ['type::story', 'agent::ready']),
      [EPIC]: labelled(EPIC, ['type::epic'], {
        body: '- [ ] #102\n- [ ] #101\n',
      }),
    };
    return runDeliverRunBeat({
      stories,
      cwd,
      config: CONFIG,
      context: () => ({
        provider: { getTicket: async (id) => issues[id] ?? null },
        owner: 'o',
        repo: 'r',
        self: null,
      }),
    });
  }

  /** Every file a beat left under the checkout. */
  const filesUnder = (cwd) =>
    readdirSync(cwd, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);

  it('exits 1 with the --stories value to use, and hands nothing out', async () => {
    const cwd = makeTempDir('deliver-run-');
    const { envelope, exitCode } = await epicBeat({
      stories: `103,${EPIC}`,
      cwd,
    });
    assert.strictEqual(exitCode, 1);
    assert.match(envelope.inputError, /#200/);
    assert.match(envelope.inputError, /--stories 103,102,101$/);
    assert.strictEqual(envelope.ready, undefined);
    assert.deepEqual(filesUnder(cwd), []);
  });

  it('says so when every child has landed', async () => {
    const { envelope, exitCode } = await epicBeat({
      stories: String(EPIC),
      closed: [101, 102],
      cwd: makeTempDir('deliver-run-'),
    });
    assert.strictEqual(exitCode, 1);
    assert.match(envelope.inputError, /every one is closed or agent::done/);
  });

  it('reports done for the child ids once all of them have landed', async () => {
    const cwd = makeTempDir('deliver-run-');
    const first = await epicBeat({ stories: '102,101', cwd });
    assert.strictEqual(first.envelope.done, false);
    assert.deepEqual(
      first.envelope.ready.map((r) => r.id),
      [101, 102],
    );
    const last = await epicBeat({
      stories: '102,101',
      closed: [101, 102],
      cwd,
    });
    assert.strictEqual(last.exitCode, 0);
    assert.strictEqual(last.envelope.done, true);
  });
});

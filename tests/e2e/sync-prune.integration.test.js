/**
 * End-to-end (real-binary) coverage of `mandrel sync`'s copy + prune contract.
 *
 * Unlike `lib/cli/__tests__/sync.test.js`, which drives `runSync` through
 * injected fakes (in-memory fs, fake package resolver), this suite spawns the
 * **real** binary — `node bin/mandrel.js sync` — against a real `mkdtemp` temp
 * consumer directory via {@link module:tests/e2e/helpers/cli-harness}. It is
 * the only test that proves the prune path against actual disk state and a real
 * argv → dispatch → package-resolution → file-copy round trip.
 *
 * Tier: this file's `.integration.test.js` suffix auto-registers it in the
 * per-PR integration tier (`INTEGRATION_INCLUDE` glob in test-tiers.js), so no
 * test-tier wiring edit is required. It is deterministic and hermetic: no
 * network, no shared state, every temp dir torn down in `afterEach`.
 *
 * Asserted contract (the three pillars of sync-prune):
 *   1. Managed payload files are copied into ./.agents/.
 *   2. A stale managed file (no payload counterpart) is DELETED by prune.
 *   3. A `.agents/local/**` addition — and a `*.local.*` override — SURVIVE.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { LEDGER_SCHEMA_VERSION } from '../../.agents/scripts/lib/bootstrap/install-ledger.js';
import { GITIGNORE_BLOCKS } from '../../.agents/scripts/lib/bootstrap/project-bootstrap.js';
import {
  cleanupAll,
  makeTempConsumer,
  REPO_ROOT,
  runMandrel,
} from './helpers/cli-harness.js';

/**
 * A payload file known to ship in the package `.agents/` tree, used to prove a
 * real copy landed. `instructions.md` is the framework's primary system prompt
 * and is guaranteed to be present.
 */
const KNOWN_PAYLOAD_FILE = 'instructions.md';

/** A nested payload file, to prove the copy recurses into subdirectories. */
const KNOWN_NESTED_PAYLOAD_FILE = path.join('rules', 'security-baseline.md');

describe('mandrel sync — real-binary copy + prune (e2e)', () => {
  /** @type {{ dir: string, agentsDir: string, cleanup: () => void }} */
  let consumer;

  beforeEach(() => {
    consumer = makeTempConsumer();
  });

  afterEach(() => {
    cleanupAll();
  });

  it('copies managed payload files into ./.agents/', () => {
    const { status, stdout, stderr } = runMandrel(consumer.dir, ['sync']);

    assert.equal(
      status,
      0,
      `mandrel sync exited ${String(status)}\nstdout: ${stdout}\nstderr: ${stderr}`,
    );
    assert.match(stdout, /Installed \d+ file\(s\) into \.\/\.agents\//);

    assert.ok(
      fs.statSync(path.join(consumer.agentsDir, KNOWN_PAYLOAD_FILE)).isFile(),
      `expected ${KNOWN_PAYLOAD_FILE} to be copied into .agents/`,
    );
    assert.ok(
      fs
        .statSync(path.join(consumer.agentsDir, KNOWN_NESTED_PAYLOAD_FILE))
        .isFile(),
      `expected ${KNOWN_NESTED_PAYLOAD_FILE} to be copied into .agents/`,
    );
  });

  it('prunes a stale managed file but preserves .agents/local/** and *.local.* overrides', () => {
    // Arrange: pre-seed the destination .agents/ with three pre-existing files
    // BEFORE the first sync —
    //   (a) a stale managed file with no payload counterpart  → must be PRUNED
    //   (b) a hand-authored file under .agents/local/         → must SURVIVE
    //   (c) a top-level *.local.* override file               → must SURVIVE
    const staleManagedFile = path.join(
      consumer.agentsDir,
      'rules',
      'phantom-stale-rule.md',
    );
    const localAddition = path.join(
      consumer.agentsDir,
      'local',
      'team-notes.md',
    );
    const localOverride = path.join(
      consumer.agentsDir,
      'instructions.local.md',
    );

    fs.mkdirSync(path.dirname(staleManagedFile), { recursive: true });
    fs.writeFileSync(staleManagedFile, '# stale — not in payload\n');
    fs.mkdirSync(path.dirname(localAddition), { recursive: true });
    fs.writeFileSync(localAddition, '# consumer-owned, must survive\n');
    fs.writeFileSync(localOverride, '# local override, must survive\n');

    const { status, stdout, stderr } = runMandrel(consumer.dir, ['sync']);

    assert.equal(
      status,
      0,
      `mandrel sync exited ${String(status)}\nstdout: ${stdout}\nstderr: ${stderr}`,
    );
    assert.match(stdout, /pruned \d+ stale file\(s\)/);

    assert.ok(
      !fs.existsSync(staleManagedFile),
      'stale managed file should have been pruned',
    );

    assert.ok(
      fs.existsSync(localAddition),
      '.agents/local/** addition must survive sync',
    );
    assert.equal(
      fs.readFileSync(localAddition, 'utf8'),
      '# consumer-owned, must survive\n',
    );

    assert.ok(
      fs.existsSync(localOverride),
      'top-level *.local.* override must survive sync',
    );

    assert.ok(
      fs.existsSync(path.join(consumer.agentsDir, KNOWN_PAYLOAD_FILE)),
      'payload file must still be copied during the prune run',
    );
  });

  it('--dry-run plans the prune without writing or deleting anything', () => {
    const staleManagedFile = path.join(
      consumer.agentsDir,
      'rules',
      'phantom-stale-rule.md',
    );
    fs.mkdirSync(path.dirname(staleManagedFile), { recursive: true });
    fs.writeFileSync(staleManagedFile, '# stale\n');

    const { status, stdout, stderr } = runMandrel(consumer.dir, [
      'sync',
      '--dry-run',
    ]);

    assert.equal(
      status,
      0,
      `mandrel sync --dry-run exited ${String(status)}\nstderr: ${stderr}`,
    );
    assert.match(stdout, /Dry run:/);
    assert.match(stdout, /would prune .*phantom-stale-rule\.md/);

    assert.ok(
      !fs.existsSync(path.join(consumer.agentsDir, KNOWN_PAYLOAD_FILE)),
      'dry-run must not copy payload files',
    );
    assert.ok(
      fs.existsSync(staleManagedFile),
      'dry-run must not prune the stale file',
    );
  });

  it('writes .agents/.mandrel-version and it survives a second sync (Story #4530)', () => {
    const markerPath = path.join(consumer.agentsDir, '.mandrel-version');
    const pkgJson = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
    );

    const first = runMandrel(consumer.dir, ['sync']);
    assert.equal(first.status, 0, `first sync failed: ${first.stderr}`);
    assert.ok(fs.existsSync(markerPath), 'marker must exist after first sync');
    assert.equal(
      fs.readFileSync(markerPath, 'utf8').trim(),
      pkgJson.version,
      'marker must carry the real package version',
    );

    const second = runMandrel(consumer.dir, ['sync']);
    assert.equal(second.status, 0, `second sync failed: ${second.stderr}`);
    assert.ok(
      fs.existsSync(markerPath),
      'marker must survive a second sync — it must never be pruned',
    );
    assert.doesNotMatch(
      second.stdout,
      /pruned \d+ stale file\(s\)/,
      'the marker must not be reported as a stale prune candidate',
    );
  });

  it('a bootstrap-written .agents/.install-manifest.json survives two syncs (Story #4534)', () => {
    // The reproduced bug (#4532): the bootstrap writes the install ledger, and
    // the very next sync prunes it because it has no payload counterpart.
    const ledgerPath = path.join(consumer.agentsDir, '.install-manifest.json');
    const ledgerContent = `${JSON.stringify(
      {
        schemaVersion: LEDGER_SCHEMA_VERSION,
        appliedAt: '2026-01-01T00:00:00.000Z',
        repo: null,
        approvedGroups: ['ide-wiring'],
        entries: [
          {
            phaseGroup: 'ide-wiring',
            target: '.gitignore',
            action: 'merge',
            reversible: true,
          },
        ],
      },
      null,
      2,
    )}\n`;

    fs.mkdirSync(consumer.agentsDir, { recursive: true });
    fs.writeFileSync(ledgerPath, ledgerContent);

    const first = runMandrel(consumer.dir, ['sync']);
    assert.equal(first.status, 0, `first sync failed: ${first.stderr}`);
    assert.ok(
      fs.existsSync(ledgerPath),
      'ledger must survive the first sync — it is generated, not stale',
    );

    const second = runMandrel(consumer.dir, ['sync']);
    assert.equal(second.status, 0, `second sync failed: ${second.stderr}`);
    assert.equal(
      fs.readFileSync(ledgerPath, 'utf8'),
      ledgerContent,
      'ledger must survive a second sync byte-for-byte — sync never owns deleting it',
    );
    assert.doesNotMatch(
      second.stdout,
      /pruned \d+ stale file\(s\)/,
      'the ledger must not be reported as a stale prune candidate',
    );
  });

  it('bootstrap → sync → uninstall: uninstall finds its ledger and reverses (Story #4534)', () => {
    // The end-to-end chain the registry exists to protect. Before the fix,
    // sync pruned the ledger, and uninstall lost what only the ledger records.
    //
    // A `.gitignore` merge entry is used as the reversible mutation because it
    // is a pure local-file reversal: no network, no GitHub admin surface.
    const ledgerPath = path.join(consumer.agentsDir, '.install-manifest.json');
    const gitignorePath = path.join(consumer.dir, '.gitignore');

    const mandrelBlock = GITIGNORE_BLOCKS.mcp.block;
    fs.writeFileSync(gitignorePath, `node_modules/\n${mandrelBlock}`);
    fs.mkdirSync(consumer.agentsDir, { recursive: true });
    fs.writeFileSync(
      ledgerPath,
      `${JSON.stringify(
        {
          schemaVersion: LEDGER_SCHEMA_VERSION,
          appliedAt: '2026-01-01T00:00:00.000Z',
          repo: null,
          approvedGroups: ['ide-wiring'],
          entries: [
            {
              phaseGroup: 'ide-wiring',
              target: '.gitignore',
              action: 'merge',
              reversible: true,
            },
          ],
        },
        null,
        2,
      )}\n`,
    );

    const sync = runMandrel(consumer.dir, ['sync']);
    assert.equal(sync.status, 0, `sync failed: ${sync.stderr}`);

    const uninstall = runMandrel(consumer.dir, ['uninstall']);

    assert.match(
      uninstall.stdout,
      /reverted\s+\.agents\/\.install-manifest\.json/,
      'uninstall must find the ledger after a sync — this is the #4532 regression',
    );
    assert.equal(uninstall.status, 0, `uninstall failed: ${uninstall.stderr}`);
    assert.equal(
      fs.existsSync(consumer.agentsDir),
      false,
      'the synced payload must go with the ledger',
    );

    assert.match(uninstall.stdout, /reverted\s+\.gitignore/);
    const gitignoreAfter = fs.readFileSync(gitignorePath, 'utf8');
    assert.doesNotMatch(
      gitignoreAfter,
      /^\s*\.mcp\.json\s*$/m,
      'the recorded .gitignore mutation must be reversed',
    );
    assert.match(
      gitignoreAfter,
      /node_modules\//,
      'reversal must strip only the mandrel block, not the consumer’s own lines',
    );
  });

  it('is idempotent — a second sync re-copies cleanly and reports no stale prune', () => {
    const first = runMandrel(consumer.dir, ['sync']);
    assert.equal(first.status, 0, `first sync failed: ${first.stderr}`);

    const second = runMandrel(consumer.dir, ['sync']);
    assert.equal(second.status, 0, `second sync failed: ${second.stderr}`);
    // After a clean first sync the destination already matches the payload, so
    // the second run has nothing stale to prune (no "pruned N stale" suffix).
    assert.doesNotMatch(second.stdout, /pruned \d+ stale file\(s\)/);
    assert.ok(
      fs.existsSync(path.join(consumer.agentsDir, KNOWN_PAYLOAD_FILE)),
      'payload file must remain after a second sync',
    );
  });
});

/**
 * tests/cli/postinstall.test.js — unit tests for bin/postinstall.js
 *
 * The published-package `postinstall` hook MUST run
 * `mandrel sync` best-effort and exit 0 even when the sync fails, logging a
 * "run `mandrel sync`" hint so `--ignore-scripts` / sandboxed installs degrade
 * to the doctor-detected state instead of failing the consumer's install.
 *
 * The source-checkout guard adds a no-op short-circuit: when the
 * hook runs inside the Mandrel framework source repo, it MUST skip the
 * materializer entirely so `mandrel sync` never clobbers the committed
 * `.agents/` source — even under `npm install --ignore-scripts=false`.
 *
 * `isSourceCheckout` keys off two fail-safe signals — a `node_modules`
 * ancestor in the module path (→ consumer install) and, outside
 * `node_modules`, the `INIT_CWD`-rooted `package.json#name` (→ source repo).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { isSourceCheckout, runPostinstall } from '../../bin/postinstall.js';

// Consumer install: force the source-checkout guard off so these suites
// exercise the materializer path in isolation.
const consumer = { isSourceCheckout: () => false };

describe('postinstall hook — success path', () => {
  it('invokes the sync materializer', () => {
    let called = false;
    runPostinstall({
      ...consumer,
      sync: () => {
        called = true;
      },
      writeErr: () => {},
      exit: () => {},
    });
    assert.equal(called, true);
  });

  it('exits 0 when sync succeeds', () => {
    let exitCode;
    runPostinstall({
      ...consumer,
      sync: () => {},
      writeErr: () => {},
      exit: (code) => {
        exitCode = code;
      },
    });
    assert.equal(exitCode, 0);
  });

  it('does not log a hint when sync succeeds', () => {
    let hint = '';
    runPostinstall({
      ...consumer,
      sync: () => {},
      writeErr: (s) => {
        hint += s;
      },
      exit: () => {},
    });
    assert.equal(hint, '');
  });
});

describe('postinstall hook — destination root (Story #3584)', () => {
  // npm runs the postinstall lifecycle with cwd set to the package dir, not
  // the consumer root. runPostinstall must hand runSync a cwd resolving to
  // INIT_CWD (where `npm install` ran) so .agents/ lands in the consumer
  // project, not back onto node_modules/mandrel.
  it('passes sync a cwd resolving to INIT_CWD when it is set', () => {
    let received;
    runPostinstall({
      ...consumer,
      initCwd: '/home/dev/my-app',
      sync: ({ cwd }) => {
        received = cwd();
      },
      writeErr: () => {},
      exit: () => {},
    });
    assert.equal(received, '/home/dev/my-app');
  });

  it('falls back to process.cwd() when INIT_CWD is unset', () => {
    let received;
    runPostinstall({
      ...consumer,
      initCwd: undefined,
      sync: ({ cwd }) => {
        received = cwd();
      },
      writeErr: () => {},
      exit: () => {},
    });
    assert.equal(received, process.cwd());
  });
});

describe('postinstall hook — the real sync, over a project owing a migration', () => {
  it('changes no file outside .agents/, generates nothing and keeps the version migrations start from', (t) => {
    const root = makeTempDir('mandrel-postinstall-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const write = (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    write(
      'node_modules/mandrel/package.json',
      JSON.stringify({ name: 'mandrel', version: '2.200.0' }),
    );
    write('node_modules/mandrel/.agents/instructions.md', '# new\n');
    write('node_modules/mandrel/.agents/workflows/plan.md', '# plan\n');
    write('node_modules/mandrel/.agents/agents/worker.md', '# worker\n');
    write('.agents/.mandrel-version', '2.90.0\n');
    write('CLAUDE.md', '# rules\n');
    write(
      '.agentrc.json',
      '{"delivery":{"routing":{"ceremonyProfile":"strict"}}}',
    );
    const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
    const outside = () =>
      fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((ent) => ent.isFile())
        .map((ent) => path.relative(root, path.join(ent.parentPath, ent.name)))
        .filter((rel) => !rel.startsWith(`.agents${path.sep}`))
        .sort()
        .map((rel) => [rel, read(rel)]);
    const before = outside();
    t.mock.method(process.stdout, 'write', () => true);

    const result = runPostinstall({
      ...consumer,
      initCwd: root,
      writeErr: () => {},
      exit: () => {},
    });

    assert.equal(result.hinted, false);
    assert.deepEqual(outside(), before);
    assert.equal(read('.agents/instructions.md'), '# new\n');
    assert.equal(fs.existsSync(path.join(root, '.agents/skills')), false);
    assert.equal(read('.agents/.mandrel-version'), '2.200.0\n');
    assert.equal(read('.agents/.mandrel-migrated-version'), '2.90.0\n');
  });
});

describe('postinstall hook — sync reports non-zero exit (e.g. package missing)', () => {
  it('still exits 0 (best-effort: never fail the install)', () => {
    let exitCode;
    runPostinstall({
      ...consumer,
      // Mimic runSync's missing-package path, which calls its injected exit(1).
      sync: ({ exit }) => exit(1),
      writeErr: () => {},
      exit: (code) => {
        exitCode = code;
      },
    });
    assert.equal(exitCode, 0);
  });

  it('logs a "run `mandrel sync`" hint', () => {
    let hint = '';
    runPostinstall({
      ...consumer,
      sync: ({ exit }) => exit(1),
      writeErr: (s) => {
        hint += s;
      },
      exit: () => {},
    });
    assert.match(hint, /mandrel sync/);
  });
});

describe('postinstall hook — sync throws (e.g. mid-copy fault)', () => {
  it('swallows the throw and exits 0', () => {
    let exitCode;
    runPostinstall({
      ...consumer,
      sync: () => {
        throw new Error('boom');
      },
      writeErr: () => {},
      exit: (code) => {
        exitCode = code;
      },
    });
    assert.equal(exitCode, 0);
  });

  it('logs the remediation hint after a thrown error', () => {
    let hint = '';
    runPostinstall({
      ...consumer,
      sync: () => {
        throw new Error('boom');
      },
      writeErr: (s) => {
        hint += s;
      },
      exit: () => {},
    });
    assert.match(hint, /mandrel sync/);
  });
});

describe('postinstall hook — source-checkout guard (Story #3489)', () => {
  it('does NOT invoke the materializer in the framework source checkout', () => {
    let called = false;
    runPostinstall({
      isSourceCheckout: () => true,
      sync: () => {
        called = true;
      },
      writeErr: () => {},
      exit: () => {},
    });
    assert.equal(called, false);
  });

  it('exits 0 (clean no-op, never fails the install)', () => {
    let exitCode;
    runPostinstall({
      isSourceCheckout: () => true,
      sync: () => {},
      writeErr: () => {},
      exit: (code) => {
        exitCode = code;
      },
    });
    assert.equal(exitCode, 0);
  });

  it('does not log the degraded-state hint (the no-op is expected, not a failure)', () => {
    let hint = '';
    runPostinstall({
      isSourceCheckout: () => true,
      sync: () => {},
      writeErr: (s) => {
        hint += s;
      },
      exit: () => {},
    });
    assert.equal(hint, '');
  });

  it('reports skipped: true in the returned outcome', () => {
    const outcome = runPostinstall({
      isSourceCheckout: () => true,
      sync: () => {},
      writeErr: () => {},
      exit: () => {},
    });
    assert.deepEqual(outcome, { exitCode: 0, hinted: false, skipped: true });
  });
});

describe('isSourceCheckout — consumer vs. source-repo detection (Story #3580)', () => {
  // This test file's own URL sits OUTSIDE any node_modules segment, so the
  // primary `node_modules` guard passes through and the INIT_CWD-rooted name
  // check decides. We drive the root explicitly via `initCwd` so the result
  // never depends on the ambient INIT_CWD npm sets during the test run; the
  // fake fs keys off the package.json basename rather than the exact directory.
  const sourceModuleUrl = import.meta.url;

  // A path that mimics a dependency install:
  // <consumer>/node_modules/mandrel/bin/postinstall.js. Derived from
  // the test dir so `pathToFileURL` produces a host-valid URL on every OS.
  const consumerModuleUrl = pathToFileURL(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      'node_modules',
      'mandrel',
      'bin',
      'postinstall.js',
    ),
  ).href;

  const makeFs = (contents) => ({
    readFileSync: (p) => {
      const norm = String(p).replace(/\\/g, '/');
      if (norm.endsWith('package.json') && contents !== null) return contents;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  });

  it('returns true in the source repo (INIT_CWD root name is mandrel)', () => {
    const fs = makeFs(JSON.stringify({ name: 'mandrel' }));
    assert.equal(
      isSourceCheckout({ fs, initCwd: '/repo', moduleUrl: sourceModuleUrl }),
      true,
    );
  });

  it('returns false for a consumer install detected via the node_modules path guard', () => {
    // The fake fs would report mandrel (as the package's own
    // package.json does), proving the node_modules path guard wins and the
    // name check never runs.
    const fs = makeFs(JSON.stringify({ name: 'mandrel' }));
    assert.equal(
      isSourceCheckout({
        fs,
        initCwd: '/consumer',
        moduleUrl: consumerModuleUrl,
      }),
      false,
    );
  });

  it('returns false when the INIT_CWD root is a consumer project', () => {
    const fs = makeFs(JSON.stringify({ name: 'my-consumer-app' }));
    assert.equal(
      isSourceCheckout({
        fs,
        initCwd: '/consumer',
        moduleUrl: sourceModuleUrl,
      }),
      false,
    );
  });

  it('falls back to the module-relative root when INIT_CWD is unset', () => {
    const fs = makeFs(JSON.stringify({ name: 'mandrel' }));
    assert.equal(
      isSourceCheckout({ fs, initCwd: undefined, moduleUrl: sourceModuleUrl }),
      true,
    );
  });

  it('fails safe (false) when package.json is unreadable', () => {
    const fs = makeFs(null);
    assert.equal(
      isSourceCheckout({ fs, initCwd: '/repo', moduleUrl: sourceModuleUrl }),
      false,
    );
  });

  it('fails safe (false) when package.json is malformed JSON', () => {
    const fs = makeFs('{ not valid json');
    assert.equal(
      isSourceCheckout({ fs, initCwd: '/repo', moduleUrl: sourceModuleUrl }),
      false,
    );
  });
});

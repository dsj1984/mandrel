/**
 * When `mandrel sync` runs, after the copy pass it deletes any file inside the
 * managed `.agents/` zone (everything outside `.agents/local/`) that has no
 * counterpart in the package payload. Consumer additions under `.agents/local/`
 * are never touched.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';

import { LEDGER_RELATIVE_PATH } from '../../../.agents/scripts/lib/bootstrap/install-ledger.js';
import { CODEX_SKILLS_DIR } from '../../../.agents/scripts/lib/codex/skills-projection.js';
import { runAgentsDrift } from '../registry.js';
import {
  GENERATED_DIRS,
  GENERATED_FILES,
  runSync,
  VERSION_MARKER_RELATIVE_PATH,
} from '../sync.js';

/**
 * @param {Record<string,string>} seed - Absolute path → content.
 */
function makeFs(seed = {}) {
  const files = new Map(Object.entries(seed));
  const unlinked = [];

  function dirEntries(dir) {
    const norm = dir.endsWith(path.sep) ? dir.slice(0, -1) : dir;
    const children = new Map(); // name → isDir
    for (const abs of files.keys()) {
      if (!abs.startsWith(norm + path.sep)) continue;
      const rest = abs.slice(norm.length + 1);
      const segments = rest.split(path.sep);
      const name = segments[0];
      children.set(name, segments.length > 1);
    }
    return [...children.entries()].map(([name, isDir]) => ({
      name,
      isDirectory: () => isDir,
    }));
  }

  return {
    files,
    unlinked,
    readdirSync(dir, _opts) {
      return dirEntries(dir);
    },
    existsSync(p) {
      const norm = p.endsWith(path.sep) ? p.slice(0, -1) : p;
      if (files.has(norm)) return true;
      for (const abs of files.keys()) {
        if (abs.startsWith(norm + path.sep)) return true;
      }
      return false;
    },
    mkdirSync() {},
    copyFileSync(src, dest) {
      if (!files.has(src))
        throw new Error(`copyFileSync: source missing ${src}`);
      files.set(dest, files.get(src));
    },
    symlinkSync() {},
    unlinkSync(p) {
      unlinked.push(p);
      files.delete(p);
    },
    readFileSync(p, enc) {
      if (!files.has(p)) {
        const err = new Error(`ENOENT: no such file or directory, open '${p}'`);
        err.code = 'ENOENT';
        throw err;
      }
      return enc ? files.get(p) : Buffer.from(files.get(p));
    },
    statSync(p) {
      if (!files.has(p)) {
        const err = new Error(`ENOENT: no such file or directory, stat '${p}'`);
        err.code = 'ENOENT';
        throw err;
      }
      return { size: Buffer.byteLength(files.get(p)) };
    },
    renameSync(from, to) {
      files.set(to, files.get(from));
      files.delete(from);
    },
    writeFileSync(p, content) {
      files.set(p, content);
    },
  };
}

function makeCapture() {
  const out = [];
  const err = [];
  let exitCode = null;
  return {
    out,
    err,
    get exitCode() {
      return exitCode;
    },
    write: (s) => out.push(s),
    writeErr: (s) => err.push(s),
    exit: (code) => {
      exitCode = code;
    },
  };
}

const PROJECT = path.join(path.sep, 'proj');
const PKG_ROOT = path.join(PROJECT, 'node_modules', 'mandrel');
const SRC_AGENTS = path.join(PKG_ROOT, '.agents');
const DEST_AGENTS = path.join(PROJECT, '.agents');
/**
 * Absolute destination path of the install ledger, derived from the
 * generator's own exported constant (POSIX, project-root-relative) rather
 * than re-spelling the literal — the same SSOT discipline the registry
 * itself follows. `path.join(...segments)` keeps the fixture
 * key OS-correct so the in-memory fs fake matches on Windows too.
 */
const LEDGER_DEST_PATH = path.join(PROJECT, ...LEDGER_RELATIVE_PATH.split('/'));
const LEDGER_CONTENT = `${JSON.stringify({
  schemaVersion: 2,
  entries: [{ kind: 'gitignore', executedAction: 'seeded' }],
})}\n`;
const resolveToPkg = () => PKG_ROOT;

/** Seed a minimal payload: two files, plus the package's own package.json
 * (the version marker reads this). */
function seedPayload() {
  return {
    [path.join(PKG_ROOT, 'package.json')]: JSON.stringify({
      name: 'mandrel',
      version: '9.9.9',
    }),
    [path.join(SRC_AGENTS, 'instructions.md')]: '# instructions\n',
    [path.join(SRC_AGENTS, 'rules', 'security-baseline.md')]: '# security\n',
  };
}

describe('runSync — prune pass removes stale managed-zone files (A3)', () => {
  it('deletes a managed-zone file that has no payload counterpart', () => {
    const staleFile = path.join(DEST_AGENTS, 'workflows', 'old-workflow.md');
    const fs = makeFs({
      ...seedPayload(),
      [staleFile]: '# stale workflow\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(
      fs.files.has(staleFile),
      false,
      'stale file must be deleted after sync',
    );
    assert.equal(result.pruned, 1);
    assert.equal(result.copied, 2);
    assert.equal(cap.exitCode, null);
    assert.match(cap.out.join(''), /pruned 1 stale file/);
  });

  it('prunes multiple stale files in one pass', () => {
    const stale1 = path.join(DEST_AGENTS, 'workflows', 'old-a.md');
    const stale2 = path.join(DEST_AGENTS, 'workflows', 'old-b.md');
    const fs = makeFs({
      ...seedPayload(),
      [stale1]: '# old a\n',
      [stale2]: '# old b\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(fs.files.has(stale1), false);
    assert.equal(fs.files.has(stale2), false);
    assert.equal(result.pruned, 2);
  });

  it('result.pruned is 0 when no stale files exist', () => {
    const fs = makeFs(seedPayload());
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(result.pruned, 0);
    assert.doesNotMatch(cap.out.join(''), /pruned/);
  });
});

describe('runSync — .agents/local/ consumer additions are never pruned (A3)', () => {
  it('does not delete a consumer file in the local zone', () => {
    const localFile = path.join(DEST_AGENTS, 'local', 'my-custom.md');
    const fs = makeFs({
      ...seedPayload(),
      [localFile]: '# consumer local file\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(
      fs.files.get(localFile),
      '# consumer local file\n',
      '.agents/local/ addition must not be pruned',
    );
    assert.equal(result.pruned, 0);
  });

  it('prunes a stale managed-zone file while preserving a local-zone file', () => {
    const staleFile = path.join(DEST_AGENTS, 'workflows', 'deleted.md');
    const localFile = path.join(DEST_AGENTS, 'local', 'mine.md');
    const fs = makeFs({
      ...seedPayload(),
      [staleFile]: '# stale\n',
      [localFile]: '# mine\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(
      fs.files.has(staleFile),
      false,
      'stale managed-zone file pruned',
    );
    assert.equal(
      fs.files.get(localFile),
      '# mine\n',
      'local-zone file preserved',
    );
    assert.equal(result.pruned, 1);
  });
});

describe('runSync — *.local.* consumer overrides are never pruned', () => {
  it('does not delete .agents/instructions.local.md', () => {
    const localOverride = path.join(DEST_AGENTS, 'instructions.local.md');
    const fs = makeFs({
      ...seedPayload(),
      [localOverride]: '# my overrides\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(
      fs.files.get(localOverride),
      '# my overrides\n',
      'instructions.local.md must survive sync',
    );
    assert.equal(result.pruned, 0);
  });

  it('does not delete a nested *.local.* file but still prunes a stale sibling', () => {
    const nestedLocal = path.join(DEST_AGENTS, 'rules', 'foo.local.json');
    const staleFile = path.join(DEST_AGENTS, 'rules', 'stale.md');
    const fs = makeFs({
      ...seedPayload(),
      [nestedLocal]: '{"mine":true}\n',
      [staleFile]: '# stale\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(
      fs.files.get(nestedLocal),
      '{"mine":true}\n',
      'nested *.local.* file must survive sync',
    );
    assert.equal(fs.files.has(staleFile), false, 'stale sibling still pruned');
    assert.equal(result.pruned, 1);
  });
});

describe('runSync — --dry-run prune preview (A3)', () => {
  it('reports a stale file that would be pruned but does not delete it', () => {
    const staleFile = path.join(DEST_AGENTS, 'workflows', 'old.md');
    const fs = makeFs({
      ...seedPayload(),
      [staleFile]: '# stale\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: ['--dry-run'],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(
      fs.files.has(staleFile),
      true,
      'dry-run must not delete the file',
    );
    assert.equal(fs.unlinked.length, 0);

    const joined = cap.out.join('');
    assert.match(joined, /would prune/);
    assert.match(joined, /old\.md/);
    assert.match(joined, /1 stale file\(s\) would be pruned/);

    assert.equal(result.pruned, 0);
    assert.equal(result.planned, 2);
  });

  it('does not report a local-zone file as would-be pruned', () => {
    const localFile = path.join(DEST_AGENTS, 'local', 'mine.md');
    const fs = makeFs({
      ...seedPayload(),
      [localFile]: '# mine\n',
    });
    const cap = makeCapture();

    runSync({
      argv: ['--dry-run'],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.doesNotMatch(cap.out.join(''), /mine\.md/);
  });
});

describe('runSync — .agents/.mandrel-version survives the prune pass', () => {
  it('is present after the first sync and still present after a second (regression)', () => {
    const fs = makeFs(seedPayload());
    const markerPath = path.join(DEST_AGENTS, '.mandrel-version');
    const opts = {
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: () => {},
      writeErr: () => {},
      exit: () => {},
    };

    const r1 = runSync(opts);
    assert.equal(fs.files.get(markerPath), '9.9.9\n');
    assert.equal(r1.pruned, 0, 'writing the marker must not itself be pruned');

    const r2 = runSync(opts);
    assert.equal(
      fs.files.has(markerPath),
      true,
      'marker must survive a second sync — it is not stale, it is generated',
    );
    assert.equal(fs.files.get(markerPath), '9.9.9\n');
    assert.equal(r2.pruned, 0);
  });

  it('is not pruned even when it is the only pre-existing dest file with no payload counterpart', () => {
    const markerPath = path.join(DEST_AGENTS, '.mandrel-version');
    const fs = makeFs({
      ...seedPayload(),
      [markerPath]: '2.148.0\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(result.pruned, 0);
    assert.doesNotMatch(cap.out.join(''), /pruned/);
    assert.equal(fs.files.get(markerPath), '9.9.9\n');
  });
});

describe('runSync — the install ledger survives the prune pass', () => {
  it('leaves a bootstrap-written ledger present after two syncs (regression, #4532)', () => {
    // The reproduced bug: bootstrap writes the ledger, the very next sync
    // prunes it (it has no payload counterpart), and `mandrel uninstall` then
    // reports "No install ledger found" and exits 0 with every mutation still
    // applied.
    const fs = makeFs({
      ...seedPayload(),
      [LEDGER_DEST_PATH]: LEDGER_CONTENT,
    });
    const opts = {
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: () => {},
      writeErr: () => {},
      exit: () => {},
    };

    const r1 = runSync(opts);
    assert.equal(
      fs.files.get(LEDGER_DEST_PATH),
      LEDGER_CONTENT,
      'ledger must survive the first sync byte-identical',
    );
    assert.equal(r1.pruned, 0, 'the ledger is generated, not stale');

    const r2 = runSync(opts);
    assert.equal(
      fs.files.get(LEDGER_DEST_PATH),
      LEDGER_CONTENT,
      'ledger must survive a second sync — sync must never own deleting it',
    );
    assert.equal(r2.pruned, 0);
    assert.deepEqual(
      fs.unlinked,
      [],
      'no unlink may target the ledger across either pass',
    );
  });

  it('is not offered for pruning in the --dry-run plan', () => {
    // The dry-run plan and the real prune pass share listDestFiles, so a
    // ledger listed here would mean a ledger deleted there.
    const fs = makeFs({
      ...seedPayload(),
      [LEDGER_DEST_PATH]: LEDGER_CONTENT,
    });
    const cap = makeCapture();

    runSync({
      argv: ['--dry-run'],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.doesNotMatch(cap.out.join(''), /would prune .*install-manifest/);
    assert.match(cap.out.join(''), /0 stale file\(s\) would be pruned/);
  });
});

describe('runSync — the generated-files registry narrows, not disables, prune', () => {
  it('still prunes a stale dotfile that is not registered as generated', () => {
    // Guards the plausible over-correction: exempting generated dotfiles by
    // pattern (e.g. "skip every top-level dotfile") rather than by
    // registration. `.agents/.stale-cache.json` looks exactly like a
    // registered artifact and must still be pruned.
    const staleDotfile = path.join(DEST_AGENTS, '.stale-cache.json');
    const fs = makeFs({
      ...seedPayload(),
      [staleDotfile]: '{"cached":true}\n',
      [LEDGER_DEST_PATH]: LEDGER_CONTENT,
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(
      fs.files.has(staleDotfile),
      false,
      'an unregistered stale dotfile must still be pruned',
    );
    assert.equal(result.pruned, 1);
    assert.equal(
      fs.files.get(LEDGER_DEST_PATH),
      LEDGER_CONTENT,
      'the registered ledger survives the same pass that prunes its neighbour',
    );
  });

  it('registers the ledger under its real name — a lookalike basename elsewhere is still pruned', () => {
    // The registry is keyed on the `.agents/`-relative path, not a basename
    // match: a nested file that merely shares the ledger's name is stale.
    const lookalike = path.join(
      DEST_AGENTS,
      'scripts',
      '.install-manifest.json',
    );
    const fs = makeFs({
      ...seedPayload(),
      [lookalike]: '{}\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(
      fs.files.has(lookalike),
      false,
      'only the registered path is exempt, not every file sharing its basename',
    );
    assert.equal(result.pruned, 1);
  });
});

describe('runSync — the local/ prune skip is scoped to the top level', () => {
  it('still prunes a stale file under a NESTED dir named local/', () => {
    // The zone exemption is `.agents/local/`, not "any directory named
    // local". Guards the prune side of that scoping (the copy side is covered
    // in sync-local-zone.test.js): a nested `local/` is an ordinary
    // managed-zone directory and its stale files are still enumerated.
    const nestedLocalFile = path.join(
      DEST_AGENTS,
      'rules',
      'local',
      'stale-note.md',
    );
    const topLevelLocalFile = path.join(DEST_AGENTS, 'local', 'team-notes.md');
    const fs = makeFs({
      ...seedPayload(),
      [nestedLocalFile]: '# nested local — still managed\n',
      [topLevelLocalFile]: '# consumer-owned — exempt\n',
    });
    const cap = makeCapture();

    const result = runSync({
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: cap.write,
      writeErr: cap.writeErr,
      exit: cap.exit,
    });

    assert.equal(
      fs.files.has(nestedLocalFile),
      false,
      'a stale file under a nested local/ dir must still be pruned',
    );
    assert.equal(
      fs.files.has(topLevelLocalFile),
      true,
      'the top-level .agents/local/ zone stays exempt',
    );
    assert.equal(result.pruned, 1);
  });
});

describe('GENERATED_FILES registry', () => {
  it('registers the install ledger via install-ledger.js LEDGER_RELATIVE_PATH', () => {
    // Keying off the generator's own constant is what makes a rename move the
    // exemption with it. Asserting the derivation (not a literal) is what
    // makes this test fail if someone re-hardcodes the string.
    const expected = LEDGER_RELATIVE_PATH.split('/').slice(1).join(path.sep);
    assert.ok(
      GENERATED_FILES.includes(expected),
      `registry must contain ${expected} derived from LEDGER_RELATIVE_PATH`,
    );
  });

  it('registers the version marker', () => {
    assert.ok(GENERATED_FILES.includes(VERSION_MARKER_RELATIVE_PATH));
  });

  it('is frozen — the never-prune contract is not mutable at runtime', () => {
    assert.ok(Object.isFrozen(GENERATED_FILES));
  });
});

describe('runSync — idempotency with prune pass', () => {
  it('leaves the destination tree byte-identical after a second run', () => {
    const staleFile = path.join(DEST_AGENTS, 'workflows', 'old.md');
    const fs = makeFs({
      ...seedPayload(),
      [staleFile]: '# stale\n',
    });
    const opts = {
      argv: [],
      resolvePackageRoot: resolveToPkg,
      fs,
      cwd: () => PROJECT,
      write: () => {},
      writeErr: () => {},
      exit: () => {},
    };

    const r1 = runSync(opts);
    assert.equal(r1.pruned, 1);

    const destPrefix = DEST_AGENTS + path.sep;
    const snapshot = JSON.stringify(
      [...fs.files.entries()].filter(([k]) => k.startsWith(destPrefix)).sort(),
    );

    const r2 = runSync(opts);
    assert.equal(r2.pruned, 0);

    const after = JSON.stringify(
      [...fs.files.entries()].filter(([k]) => k.startsWith(destPrefix)).sort(),
    );

    assert.equal(
      after,
      snapshot,
      'tree must be byte-identical after second run',
    );
  });
});

describe('runSync — the Codex skill projection survives the prune pass', () => {
  const skillFile = path.join(
    PROJECT,
    ...CODEX_SKILLS_DIR.split('/'),
    'mandrel-plan',
    'SKILL.md',
  );
  const opts = (fs) => ({
    argv: [],
    resolvePackageRoot: resolveToPkg,
    fs,
    cwd: () => PROJECT,
    write: () => {},
    writeErr: () => {},
    exit: () => {},
  });

  it('registers the projection directory via its exported constant', () => {
    assert.deepEqual(GENERATED_DIRS, [
      CODEX_SKILLS_DIR.split('/').slice(1).join(path.sep),
    ]);
    assert.ok(Object.isFrozen(GENERATED_DIRS));
  });

  it('keeps every generated skill across two syncs', () => {
    const fs = makeFs({ ...seedPayload(), [skillFile]: '---\nname: x\n---\n' });
    assert.equal(runSync(opts(fs)).pruned, 0);
    assert.equal(runSync(opts(fs)).pruned, 0);
    assert.ok(fs.files.has(skillFile));
  });

  it('is not offered for pruning in the --dry-run plan', () => {
    const fs = makeFs({ ...seedPayload(), [skillFile]: 'x' });
    const cap = makeCapture();
    runSync({ ...opts(fs), argv: ['--dry-run'], write: cap.write });
    assert.ok(!cap.out.join('').includes('would prune'));
  });

  it('a sibling skill directory outside the projection is still pruned', () => {
    const stray = path.join(DEST_AGENTS, 'skills', 'workflows-old', 'SKILL.md');
    const fs = makeFs({ ...seedPayload(), [stray]: 'x' });
    assert.equal(runSync(opts(fs)).pruned, 1);
    assert.equal(fs.files.has(stray), false);
  });

  it('a payload that ships the directory neither copies it nor reports drift', () => {
    const shipped = path.join(
      SRC_AGENTS,
      'skills',
      'workflows',
      'leaked',
      'SKILL.md',
    );
    const fs = makeFs({ ...seedPayload(), [shipped]: 'x' });
    runSync(opts(fs));
    assert.equal(
      fs.files.has(
        path.join(DEST_AGENTS, 'skills', 'workflows', 'leaked', 'SKILL.md'),
      ),
      false,
    );
    fs.files.set(skillFile, 'consumer-side projection');
    const drift = runAgentsDrift({
      cwd: () => PROJECT,
      // agents-drift compares Buffers; the fake stores strings.
      fsImpl: { ...fs, readFileSync: (p) => Buffer.from(fs.readFileSync(p)) },
      resolvePackageRoot: resolveToPkg,
    });
    assert.equal(drift.ok, true, drift.detail);
    assert.match(drift.detail, /^2 materialized file/);
  });
});

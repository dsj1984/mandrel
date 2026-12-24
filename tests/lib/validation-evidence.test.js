import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';

import {
  contentDigests,
  digestFor,
  evidencePath,
  forceClear,
  hashCommandConfig,
  loadEvidence,
  recordAgain,
  recordPass,
  SCHEMA_VERSION,
  shouldSkip,
} from '../../.agents/scripts/lib/validation-evidence.js';

/**
 * Minimal in-memory fs adapter compatible with the synchronous surface that
 * validation-evidence.js consumes. Keeps tests independent from any real
 * temp/ directory and side-effect free.
 */
function makeFakeFs() {
  const files = new Map();
  return {
    files,
    existsSync: (p) => files.has(path.resolve(p)),
    mkdirSync: () => {},
    readFileSync: (p) => {
      const v = files.get(path.resolve(p));
      if (v == null) {
        const err = new Error(`ENOENT: ${p}`);
        err.code = 'ENOENT';
        throw err;
      }
      return v;
    },
    renameSync: (from, to) => {
      const src = path.resolve(from);
      if (!files.has(src)) {
        const err = new Error(`ENOENT: ${from}`);
        err.code = 'ENOENT';
        throw err;
      }
      files.set(path.resolve(to), files.get(src));
      files.delete(src);
    },
    unlinkSync: (p) => {
      files.delete(path.resolve(p));
    },
    rmSync: (p) => {
      files.delete(path.resolve(p));
    },
    linkSync: (from, to) => {
      if (files.has(path.resolve(to))) throw fsError('EEXIST', to);
      files.set(path.resolve(to), files.get(path.resolve(from)));
    },
    statSync: (p) => {
      if (!files.has(path.resolve(p))) throw fsError('ENOENT', p);
      return { mtimeMs: Date.now() };
    },
    writeFileSync: (p, data, options) => {
      const key = path.resolve(p);
      if (options?.flag === 'wx' && files.has(key)) throw fsError('EEXIST', p);
      files.set(key, String(data));
    },
  };
}

function fsError(code, p) {
  return Object.assign(new Error(`${code}: ${p}`), { code });
}

/** A well-formed content digest, one per name. */
const digestOf = (name) =>
  `sha256:${createHash('sha256').update(name).digest('hex')}`;

const FIXED_NOW = new Date('2026-04-25T20:00:00Z');
const fixedNow = () => FIXED_NOW;
const FAKE_CWD = path.resolve('/fake-worktree');

function baseOpts(extra = {}) {
  const fs = extra.fs ?? makeFakeFs();
  const { fs: _ignore, ...rest } = extra;
  return {
    cwd: FAKE_CWD,
    now: fixedNow,
    standalone: true,
    ...rest,
    fs,
  };
}

test('evidencePath() throws when standalone is not set', () => {
  assert.throws(
    () => evidencePath(901, { cwd: FAKE_CWD }),
    /requires opts\.standalone/,
  );
});

test('evidencePath() resolves a standalone storyId-anchored path (Story #4250)', () => {
  const expected = path.join(
    FAKE_CWD,
    'temp',
    'standalone',
    'stories',
    'story-4250',
    'validation-evidence.json',
  );
  assert.equal(
    evidencePath(4250, { cwd: FAKE_CWD, standalone: true }),
    expected,
  );
});

test('recordPass()/shouldSkip() round-trip via the standalone keyspace (Story #4250)', () => {
  const fs = makeFakeFs();
  const opts = { cwd: FAKE_CWD, now: fixedNow, standalone: true, fs };
  const cfg = hashCommandConfig({
    cmd: 'npm',
    args: ['run', 'lint'],
    cwd: FAKE_CWD,
  });
  recordPass(
    {
      storyId: 4250,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    opts,
  );
  const standalonePath = evidencePath(4250, {
    cwd: FAKE_CWD,
    standalone: true,
  });
  assert.ok(fs.files.has(path.resolve(standalonePath)));

  const verdict = shouldSkip(
    {
      storyId: 4250,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    opts,
  );
  assert.equal(verdict.skip, true);
  assert.equal(verdict.reason, 'evidence-match');
});

test('typecheck is a recordable evidence gate (Story #4250)', () => {
  const fs = makeFakeFs();
  const opts = { cwd: FAKE_CWD, now: fixedNow, standalone: true, fs };
  const cfg = hashCommandConfig({ cmd: 'node', args: ['--version'] });
  const record = recordPass(
    {
      storyId: 4250,
      gateName: 'typecheck',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    opts,
  );
  assert.equal(record.gateName, 'typecheck');
  const loaded = loadEvidence(4250, opts);
  assert.equal(loaded.records.length, 1);
  assert.equal(loaded.records[0].gateName, 'typecheck');
});

test('a delta pass records its scope and since note, and the record validates (Story #5880)', () => {
  const fs = makeFakeFs();
  const opts = { cwd: FAKE_CWD, now: fixedNow, standalone: true, fs };
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['test'] });
  const record = recordPass(
    {
      storyId: 5880,
      gateName: 'test',
      digest: digestOf('abcdef0'),
      configHash: cfg,
      scope: 'delta',
      since: 'c'.repeat(40),
    },
    opts,
  );
  assert.equal(record.scope, 'delta');
  assert.equal(record.since, 'c'.repeat(40));
  assert.equal(loadEvidence(5880, opts).records[0].scope, 'delta');
});

test('hashCommandConfig() is deterministic and shape-valid', () => {
  const a = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'], cwd: '/x' });
  const b = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'], cwd: '/x' });
  assert.equal(a, b);
  assert.match(a, /^sha256:[0-9a-f]{64}$/);
});

test('hashCommandConfig() differs when any input differs', () => {
  const base = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  assert.notEqual(
    base,
    hashCommandConfig({ cmd: 'npm', args: ['run', 'test'] }),
  );
  assert.notEqual(
    base,
    hashCommandConfig({ cmd: 'pnpm', args: ['run', 'lint'] }),
  );
  assert.notEqual(
    base,
    hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'], cwd: '/y' }),
  );
});

test('hashCommandConfig() throws on missing cmd', () => {
  assert.throws(() => hashCommandConfig({ args: ['x'] }), /non-empty `cmd`/);
});

test('loadEvidence() returns an empty doc when no file exists', () => {
  const opts = baseOpts();
  const doc = loadEvidence(901, opts);
  assert.deepEqual(doc, {
    storyId: 901,
    schemaVersion: SCHEMA_VERSION,
    records: [],
  });
});

test('recordPass() persists a record and round-trips via loadEvidence()', () => {
  const opts = baseOpts();
  const configHash = hashCommandConfig({
    cmd: 'npm',
    args: ['run', 'lint'],
    cwd: FAKE_CWD,
  });
  const record = recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abc1234'),
      configHash,
      exitCode: 0,
      durationMs: 12450,
    },
    opts,
  );
  assert.equal(record.gateName, 'lint');
  assert.equal(record.contentDigest, digestOf('abc1234'));
  assert.equal(record.commandConfigHash, configHash);
  assert.equal(record.exitCode, 0);
  assert.equal(record.durationMs, 12450);
  assert.equal(record.timestamp, FIXED_NOW.toISOString());

  const loaded = loadEvidence(901, opts);
  assert.equal(loaded.records.length, 1);
  assert.deepEqual(loaded.records[0], record);
});

test('recordPass() replaces a prior record for the same gateName', () => {
  const opts = baseOpts();
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('aaaaaaa'),
      configHash: cfg,
    },
    opts,
  );
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('bbbbbbb'),
      configHash: cfg,
    },
    opts,
  );
  const doc = loadEvidence(901, opts);
  assert.equal(doc.records.length, 1);
  assert.equal(doc.records[0].contentDigest, digestOf('bbbbbbb'));
});

test('recordPass() preserves records for sibling gates', () => {
  const opts = baseOpts();
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('1111111'),
      configHash: cfg,
    },
    opts,
  );
  recordPass(
    {
      storyId: 901,
      gateName: 'test',
      digest: digestOf('1111111'),
      configHash: hashCommandConfig({ cmd: 'npm', args: ['test'] }),
    },
    opts,
  );
  const doc = loadEvidence(901, opts);
  assert.equal(doc.records.length, 2);
  assert.deepEqual(doc.records.map((r) => r.gateName).sort(), ['lint', 'test']);
});

test('recordPass() throws when required input is missing', () => {
  assert.throws(
    () =>
      recordPass({
        gateName: 'lint',
        digest: digestOf('x'),
        configHash: 'sha256:y',
      }),
    /requires/,
  );
});

test('shouldSkip() returns no-record when nothing has been recorded', () => {
  const opts = baseOpts();
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  assert.deepEqual(
    shouldSkip(
      {
        storyId: 901,
        gateName: 'lint',
        digest: digestOf('abcdef0'),
        configHash: cfg,
      },
      opts,
    ),
    { skip: false, reason: 'no-record' },
  );
});

test('shouldSkip() grants skip on full triple-match (gate + content + config)', () => {
  const opts = baseOpts();
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    opts,
  );
  const result = shouldSkip(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    opts,
  );
  assert.equal(result.skip, true);
  assert.equal(result.reason, 'evidence-match');
  assert.equal(result.record.contentDigest, digestOf('abcdef0'));
});

test('shouldSkip() refuses skip when the content moved', () => {
  const opts = baseOpts();
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('1234abc'),
      configHash: cfg,
    },
    opts,
  );
  const result = shouldSkip(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('5678def'),
      configHash: cfg,
    },
    opts,
  );
  assert.equal(result.skip, false);
  assert.equal(result.reason, 'content-mismatch');
});

test('shouldSkip() refuses skip on command-config-hash mismatch', () => {
  const opts = baseOpts();
  const oldCfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  const newCfg = hashCommandConfig({
    cmd: 'npm',
    args: ['run', 'lint', '--', '--max-warnings=0'],
  });
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: oldCfg,
    },
    opts,
  );
  const result = shouldSkip(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: newCfg,
    },
    opts,
  );
  assert.equal(result.skip, false);
  assert.equal(result.reason, 'config-hash-mismatch');
});

test('shouldSkip() returns missing-input when any field is empty', () => {
  const opts = baseOpts();
  assert.equal(
    shouldSkip(
      {
        storyId: 901,
        gateName: 'lint',
        digest: null,
        configHash: 'sha256:x',
      },
      opts,
    ).skip,
    false,
  );
  assert.equal(
    shouldSkip(
      {
        storyId: 901,
        gateName: '',
        digest: digestOf('abcdef0'),
        configHash: 'sha256:x',
      },
      opts,
    ).reason,
    'missing-input',
  );
});

test('recordPass() writes a pid-scoped tmp sibling and renames it over the target (Story #5683)', () => {
  const fs = makeFakeFs();
  const ops = [];
  const traced = {
    ...fs,
    writeFileSync: (p, data, options) => {
      ops.push(['write', path.basename(p)]);
      fs.writeFileSync(p, data, options);
    },
    renameSync: (from, to) => {
      ops.push(['rename', path.basename(from), path.basename(to)]);
      fs.renameSync(from, to);
    },
    rmSync: (p) => {
      ops.push(['rm', path.basename(p)]);
      fs.rmSync(p);
    },
  };
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    baseOpts({ fs: traced }),
  );
  const tmp = `validation-evidence.json.${process.pid}.tmp`;
  const lock = 'validation-evidence.json.lock';
  const isLockOp = (op) => op[1] === lock;
  assert.deepEqual(
    ops.filter((op) => !isLockOp(op)),
    [
      ['write', tmp],
      ['rename', tmp, 'validation-evidence.json'],
    ],
  );
  assert.deepEqual(
    ops.filter(isLockOp),
    [
      ['write', lock],
      ['rm', lock],
    ],
    'the lock brackets the write',
  );
  assert.deepEqual(ops[0], ['write', lock]);
  assert.deepEqual(ops.at(-1), ['rm', lock]);
  assert.deepEqual(
    [...fs.files.keys()].map((p) => path.basename(p)),
    ['validation-evidence.json'],
  );
});

test('a failure between the tmp write and the rename leaves the previous evidence intact and parseable (Story #5683)', () => {
  const fs = makeFakeFs();
  const opts = baseOpts({ fs });
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    opts,
  );
  const file = evidencePath(901, { cwd: FAKE_CWD, standalone: true });
  const before = fs.files.get(path.resolve(file));

  const failingRename = {
    ...fs,
    renameSync: () => {
      throw new Error('EXDEV rename boom');
    },
  };
  assert.throws(
    () =>
      recordPass(
        {
          storyId: 901,
          gateName: 'test',
          digest: digestOf('abcdef0'),
          configHash: cfg,
        },
        baseOpts({ fs: failingRename }),
      ),
    /EXDEV rename boom/,
  );

  assert.equal(fs.files.get(path.resolve(file)), before, 'target untouched');
  const doc = loadEvidence(901, opts);
  assert.deepEqual(
    doc.records.map((r) => r.gateName),
    ['lint'],
    'the prior document still parses and keeps its credit',
  );
  assert.deepEqual(
    [...fs.files.keys()].map((p) => path.basename(p)),
    ['validation-evidence.json'],
    'the tmp sibling is reaped',
  );
});

test('a deposit made while another writer is mid-write is refused, and neither record is lost', () => {
  const fs = makeFakeFs();
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  const depositFormat = () =>
    recordPass(
      {
        storyId: 901,
        gateName: 'format',
        digest: digestOf('abcdef0'),
        configHash: cfg,
      },
      baseOpts({ fs, lock: { waitMs: 5, retryMs: 1 } }),
    );
  let refusal = null;
  const interleaved = {
    ...fs,
    writeFileSync: (p, data, options) => {
      // Lint has read the document and not yet renamed its replacement.
      if (p.endsWith('.tmp')) {
        try {
          depositFormat();
        } catch (err) {
          refusal = err;
        }
      }
      fs.writeFileSync(p, data, options);
    },
  };
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    baseOpts({ fs: interleaved }),
  );
  const gates = () =>
    loadEvidence(901, baseOpts({ fs })).records.map((r) => r.gateName);

  assert.match(refusal?.message ?? '', /validation-evidence\.json\.lock/);
  assert.deepEqual(gates(), ['lint']);

  depositFormat();
  assert.deepEqual(gates(), ['lint', 'format']);
  assert.deepEqual(
    [...fs.files.keys()].map((p) => path.basename(p)),
    ['validation-evidence.json'],
  );
});

test('a lock left by a dead holder does not block a deposit', () => {
  const fs = makeFakeFs();
  const opts = baseOpts({ fs, lock: { isAlive: () => false } });
  const file = evidencePath(901, { cwd: FAKE_CWD, standalone: true });
  fs.writeFileSync(`${file}.lock`, '4242\nabandoned\n');
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    opts,
  );
  assert.deepEqual(
    [...fs.files.keys()].map((p) => path.basename(p)),
    ['validation-evidence.json'],
  );
});

test('forceClear() removes the evidence file when present', () => {
  const opts = baseOpts();
  const cfg = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  recordPass(
    {
      storyId: 901,
      gateName: 'lint',
      digest: digestOf('abcdef0'),
      configHash: cfg,
    },
    opts,
  );
  const cleared = forceClear(901, opts);
  assert.equal(cleared.cleared, true);
  assert.equal(loadEvidence(901, opts).records.length, 0);
});

test('forceClear() is a no-op when no evidence file exists', () => {
  const opts = baseOpts();
  const result = forceClear(901, opts);
  assert.equal(result.cleared, false);
});

test('loadEvidence() ignores a corrupt JSON file', () => {
  const fs = makeFakeFs();
  const file = evidencePath(901, { cwd: FAKE_CWD, standalone: true });
  fs.writeFileSync(file, 'not-json{{{');
  const doc = loadEvidence(901, { cwd: FAKE_CWD, standalone: true, fs });
  assert.deepEqual(doc.records, []);
});

test('loadEvidence() ignores a file whose storyId disagrees with the path', () => {
  const fs = makeFakeFs();
  const file = evidencePath(901, { cwd: FAKE_CWD, standalone: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ storyId: 902, schemaVersion: 2, records: [] }),
  );
  const doc = loadEvidence(901, { cwd: FAKE_CWD, standalone: true, fs });
  assert.deepEqual(doc.records, []);
});

test('loadEvidence() ignores a file whose schemaVersion does not match', () => {
  const fs = makeFakeFs();
  const file = evidencePath(901, { cwd: FAKE_CWD, standalone: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ storyId: 901, schemaVersion: 999, records: [] }),
  );
  const doc = loadEvidence(901, { cwd: FAKE_CWD, standalone: true, fs });
  assert.deepEqual(doc.records, []);
});

test('loadEvidence() reads a commit-keyed file from version 1 as nothing checked', () => {
  const fs = makeFakeFs();
  const file = evidencePath(901, { cwd: FAKE_CWD, standalone: true });
  const configHash = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  const record = {
    gateName: 'lint',
    commitSha: 'abcdef0',
    commandConfigHash: configHash,
    exitCode: 0,
    durationMs: null,
    inputFingerprint: `tree:${'a'.repeat(40)}`,
    timestamp: FIXED_NOW.toISOString(),
  };
  fs.writeFileSync(
    file,
    JSON.stringify({ storyId: 901, schemaVersion: 1, records: [record] }),
  );
  const opts = baseOpts({ fs });
  const ask = { storyId: 901, gateName: 'lint', configHash };
  const verdict = shouldSkip({ ...ask, digest: digestOf('abcdef0') }, opts);
  assert.deepEqual(verdict, { skip: false, reason: 'no-record' });
  // The next pass starts a file of its own version.
  recordPass({ ...ask, digest: digestOf('abcdef0') }, opts);
  assert.equal(loadEvidence(901, opts).records.length, 1);
});

test('recordAgain() moves only the passes over the named content', () => {
  const opts = baseOpts();
  const configHash = hashCommandConfig({ cmd: 'npm', args: ['run', 'lint'] });
  const pass = (gateName, name) =>
    recordPass(
      { storyId: 901, gateName, digest: digestOf(name), configHash },
      opts,
    );
  pass('lint', 'before');
  pass('typecheck', 'code');
  recordAgain(
    { storyId: 901, from: digestOf('before'), to: digestOf('after') },
    opts,
  );
  const skips = (gateName, name) =>
    shouldSkip(
      { storyId: 901, gateName, digest: digestOf(name), configHash },
      opts,
    ).skip;
  assert.equal(skips('lint', 'after'), true);
  assert.equal(skips('lint', 'before'), false);
  assert.equal(skips('typecheck', 'code'), true);
  assert.equal(skips('typecheck', 'after'), false);
});

/** A git whose tree listing at every ref is `entries`. */
const listing =
  (entries) =>
  (_cwd, ...args) => {
    assert.deepEqual(args.slice(0, 2), ['ls-tree', '--full-tree']);
    return { status: 0, stdout: `${entries.join('\n')}\n` };
  };
const SRC = `040000 tree ${'a'.repeat(40)}\tsrc`;
const ROWS = `040000 tree ${'b'.repeat(40)}\tbaselines`;
const NEW_ROWS = `040000 tree ${'c'.repeat(40)}\tbaselines`;

test('contentDigests() keys on committed content, apart from baselines/', () => {
  const before = contentDigests('/repo', listing([ROWS, SRC]));
  const after = contentDigests('/repo', listing([NEW_ROWS, SRC]));
  assert.notEqual(before.tree, after.tree);
  assert.equal(before.code, after.code, 'the rows are not code');
  // Only the top-level directory: a namesake elsewhere is code.
  const nested = `040000 tree ${'d'.repeat(40)}\tmy-baselines`;
  assert.notEqual(
    contentDigests('/repo', listing([ROWS, SRC, nested])).code,
    before.code,
  );
});

test('digestFor() hands each check the content it reads', () => {
  const digests = { tree: 'T', code: 'C' };
  assert.equal(digestFor('typecheck', digests), 'C');
  assert.equal(digestFor('coverage-capture', digests), 'C');
  for (const check of ['lint', 'format', 'test', 'post-capture']) {
    assert.equal(digestFor(check, digests), 'T', check);
  }
  assert.equal(digestFor('lint', null), null);
});

test('contentDigests() resolves to null rather than a false match', () => {
  for (const git of [
    () => ({ status: 128 }),
    () => ({ status: 0, stdout: '' }),
    () => {
      throw new Error('git missing');
    },
  ]) {
    assert.equal(contentDigests('/repo', git), null);
  }
});

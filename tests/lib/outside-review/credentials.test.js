import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { before, describe, it } from 'node:test';

import {
  envFileIgnored,
  readPipedKey,
  readSecret,
  saveKeyToEnv,
} from '../../../.agents/scripts/lib/outside-review/credentials.js';
import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import {
  copyGitRepo,
  makeGitTemplate,
  runGit,
  writeFiles,
} from '../../fixtures/git-fixture.js';
import { fakeTerminal, TEST_KEY } from '../../helpers/outside-review.js';

const PROMPT = 'Paste the key: ';

describe('readSecret', () => {
  it('reads the line with echo off and puts the terminal back', async () => {
    const term = fakeTerminal([`  ${TEST_KEY}  `]);
    assert.equal(await readSecret(term, PROMPT), TEST_KEY);
    assert.deepEqual(term.rawModes, [true, false]);
    assert.equal(term.input.isRaw, false);
    assert.equal(term.text(), `${PROMPT}\n`);
  });

  it('returns an empty string when nothing is typed', async () => {
    const term = fakeTerminal(['']);
    assert.equal(await readSecret(term, PROMPT), '');
    assert.ok(!term.text().includes(TEST_KEY));
  });

  it('refuses, before prompting, an input whose echo it cannot turn off', async () => {
    const notTty = fakeTerminal([TEST_KEY]);
    notTty.input.isTTY = false;
    const noRawMode = fakeTerminal([TEST_KEY]);
    noRawMode.input.setRawMode = undefined;
    for (const term of [notTty, noRawMode]) {
      await assert.rejects(
        readSecret(term, PROMPT),
        /terminal echo cannot be turned off/,
      );
      assert.equal(term.text(), '');
      assert.deepEqual(term.unused(), [TEST_KEY]);
    }
  });

  it('refuses when raw mode did not take, and never prompts', async () => {
    const term = fakeTerminal([TEST_KEY]);
    term.input.setRawMode = (mode) => {
      term.rawModes.push(mode);
      return term.input;
    };
    await assert.rejects(readSecret(term, PROMPT), /echo is still on/);
    assert.ok(!term.text().includes(PROMPT));
    assert.deepEqual(term.unused(), [TEST_KEY]);
  });

  it('rejects on Ctrl-C and on a closed input, restoring the terminal', async () => {
    for (const [send, pattern] of [
      [(input) => input.write('abc\u0003'), /cancelled at the key prompt/],
      [(input) => input.end(), /input closed at the key prompt/],
    ]) {
      const term = fakeTerminal([]);
      term.output.write = () => true;
      const pending = readSecret(term, PROMPT);
      setImmediate(() => send(term.input));
      await assert.rejects(pending, pattern);
      assert.deepEqual(term.rawModes, [true, false]);
    }
  });
});

describe('readPipedKey', () => {
  const piped = (text) => {
    const input = new PassThrough();
    input.end(text);
    return input;
  };
  const openai = { apiKeyEnv: 'OPENAI_API_KEY' };
  const gemini = { apiKeyEnv: 'GEMINI_API_KEY' };

  it('reads one line for the single provider that lacks a key', async () => {
    const got = await readPipedKey({
      input: piped(`${TEST_KEY}\r\nignored second line\n`),
      targets: [openai, gemini],
      env: { GEMINI_API_KEY: 'set' },
    });
    assert.deepEqual(got, { name: 'OPENAI_API_KEY', key: TEST_KEY });
  });

  it('counts a variable two providers share once', async () => {
    const got = await readPipedKey({
      input: piped(TEST_KEY),
      targets: [openai, openai],
      env: {},
    });
    assert.equal(got.name, 'OPENAI_API_KEY');
  });

  it('refuses when no provider lacks a key, without reading stdin', async () => {
    const input = piped(`${TEST_KEY}\n`);
    await assert.rejects(
      readPipedKey({ input, targets: [openai], env: { OPENAI_API_KEY: 'k' } }),
      /refused: every selected provider already has its key/,
    );
    assert.equal(input.readableLength > 0, true);
  });

  it('refuses when several providers lack a key, naming the variables', async () => {
    await assert.rejects(
      readPipedKey({
        input: piped(`${TEST_KEY}\n`),
        targets: [openai, gemini],
        env: { OPENAI_API_KEY: '' },
      }),
      /cannot supply 2 keys \(OPENAI_API_KEY, GEMINI_API_KEY\)/,
    );
  });

  it('refuses a terminal stdin, where the key would be echoed', async () => {
    const term = fakeTerminal([TEST_KEY]);
    await assert.rejects(
      readPipedKey({ input: term.input, targets: [openai], env: {} }),
      /refused: stdin is a terminal/,
    );
    assert.deepEqual(term.rawModes, []);
  });

  it('refuses an empty line and an empty stdin', async () => {
    const args = { targets: [openai], env: {} };
    await assert.rejects(
      readPipedKey({ ...args, input: piped('   \n') }),
      /the line on stdin is empty/,
    );
    await assert.rejects(
      readPipedKey({ ...args, input: piped('') }),
      /input closed before an answer/,
    );
  });
});

describe('envFileIgnored', () => {
  let template;
  before(() => {
    template = makeGitTemplate({
      prefix: 'outside-credentials-',
      files: { 'a.txt': 'a\n' },
    });
  });
  const repoWith = (files) => {
    const root = copyGitRepo(template);
    writeFiles(root, files);
    return root;
  };

  it('is true only when git ignores .env', () => {
    assert.equal(envFileIgnored(repoWith({ '.gitignore': '.env\n' })), true);
    assert.equal(envFileIgnored(repoWith({ '.gitignore': 'temp/\n' })), false);
    assert.equal(envFileIgnored(repoWith({})), false);
  });

  it('is false for a tracked .env even when a pattern names it', () => {
    const root = repoWith({ '.env': 'A=1\n' });
    runGit(root, 'add', '.env');
    writeFiles(root, { '.gitignore': '.env\n' });
    assert.equal(envFileIgnored(root), false);
  });

  it('is false outside a repository and when git cannot run', () => {
    assert.equal(envFileIgnored(makeTempDir('outside-no-repo-')), false);
    for (const result of [
      { status: null, error: new Error('ENOENT') },
      { status: 128 },
      { status: 1 },
      {},
    ]) {
      assert.equal(envFileIgnored('/nowhere', { spawn: () => result }), false);
    }
  });

  it('asks git exactly `check-ignore -q .env` in the root', () => {
    const seen = [];
    envFileIgnored('/some/root', {
      spawn: (...args) => {
        seen.push(args);
        return { status: 0 };
      },
    });
    assert.deepEqual(seen, [
      ['git', ['check-ignore', '-q', '.env'], { cwd: '/some/root' }],
    ]);
  });
});

describe('saveKeyToEnv', () => {
  const dirWith = (text) => {
    const root = makeTempDir('outside-env-');
    if (text !== undefined) fs.writeFileSync(path.join(root, '.env'), text);
    return root;
  };
  const envText = (root) => fs.readFileSync(path.join(root, '.env'), 'utf8');

  it('creates .env holding the one line', (t) => {
    const root = dirWith();
    assert.deepEqual(saveKeyToEnv(root, 'OPENAI_API_KEY', TEST_KEY), {
      saved: true,
    });
    assert.equal(envText(root), `OPENAI_API_KEY=${TEST_KEY}\n`);
    if (process.platform === 'win32') {
      t.diagnostic('POSIX mode bits are not checked on Windows');
      return;
    }
    assert.equal(fs.statSync(path.join(root, '.env')).mode & 0o777, 0o600);
  });

  it('appends exactly one line, adding a missing final newline first', () => {
    for (const [before, after] of [
      ['A=1\n', `A=1\nK=${TEST_KEY}\n`],
      ['A=1', `A=1\nK=${TEST_KEY}\n`],
      ['', `K=${TEST_KEY}\n`],
      ['# K=commented\nKK=2\n', `# K=commented\nKK=2\nK=${TEST_KEY}\n`],
    ]) {
      const root = dirWith(before);
      assert.equal(saveKeyToEnv(root, 'K', TEST_KEY).saved, true);
      assert.equal(envText(root), after);
    }
  });

  it('refuses a name already defined there and leaves the file alone', () => {
    for (const line of ['K=old', 'K=', '  K = old', 'export K=old']) {
      const root = dirWith(`A=1\n${line}\n`);
      const result = saveKeyToEnv(root, 'K', TEST_KEY);
      assert.deepEqual(result, {
        saved: false,
        reason: 'K is already defined there',
      });
      assert.equal(envText(root), `A=1\n${line}\n`);
    }
  });

  it('refuses a key or name a .env line cannot hold, writing nothing', () => {
    for (const key of ['a b', 'a#b', 'a"b', "a'b", 'a\\b', 'a\nB=1', '', 'é']) {
      const root = dirWith();
      const result = saveKeyToEnv(root, 'K', key);
      assert.equal(result.saved, false, JSON.stringify(key));
      assert.ok(!result.reason.includes(key) || key === '');
      assert.ok(!fs.existsSync(path.join(root, '.env')));
    }
    for (const name of ['', '1K', 'K K', 'K=x', 'K\nX']) {
      const root = dirWith();
      assert.equal(saveKeyToEnv(root, name, TEST_KEY).saved, false);
      assert.ok(!fs.existsSync(path.join(root, '.env')));
    }
  });

  it('refuses a .env that is not a regular file', () => {
    const root = dirWith();
    fs.mkdirSync(path.join(root, '.env'));
    assert.throws(
      () => saveKeyToEnv(root, 'K', TEST_KEY),
      /\.env is not a regular file/,
    );
  });

  it('refuses a .env that is a symlink, leaving its target alone', (t) => {
    const root = dirWith();
    const target = path.join(root, 'elsewhere.txt');
    fs.writeFileSync(target, 'A=1\n');
    try {
      fs.symlinkSync(target, path.join(root, '.env'));
    } catch {
      t.skip('symlinks are not available here');
      return;
    }
    assert.throws(
      () => saveKeyToEnv(root, 'K', TEST_KEY),
      /\.env is not a regular file/,
    );
    assert.equal(fs.readFileSync(target, 'utf8'), 'A=1\n');
  });
});

/**
 * Whole commands against a `gh` whose limit is used up. Each one swallows the
 * refusal somewhere below its `main`, so only the shared exit can report it.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const SCRIPTS = fileURLToPath(
  new URL('../../.agents/scripts/', import.meta.url),
);

/** Refuses what `REFUSE` matches, answers the reads the commands need first. */
const FAKE_GH = `#!${process.execPath}
const args = process.argv.slice(2);
const line = args.join(' ');
const out = (value) => { console.log(JSON.stringify(value)); process.exit(0); };
if (line.includes('rate_limit')) {
  const used = { remaining: 0, reset: Math.floor(Date.now() / 1000) + 1800 };
  out({ resources: { core: used, graphql: used } });
}
if (new RegExp(process.env.REFUSE).test(line)) {
  console.error('gh: API rate limit exceeded for user ID 1. (HTTP 403)');
  process.exit(1);
}
if (/labels/.test(line) && !/issues/.test(line)) out([{ name: 'plan-run::abc' }]);
if (/issues\\/7/.test(line)) {
  out({ number: 7, node_id: 'I_7', state: 'open', title: 't', body: '',
    labels: [{ name: 'type::story' }, { name: 'agent::ready' }], assignees: [] });
}
out([]);
`;

describe('a command that swallows a used-up limit still ends on it', {
  skip: process.platform === 'win32' && 'the fake gh is a shebang script',
}, () => {
  let bin;
  before(() => {
    bin = makeTempDir('limited-gh-bin-');
    fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  });

  /**
   * An absolute tempRoot keeps the shared reset out of the suite's scratch
   * root, where every other test would find the limit used up.
   */
  function run(script, args, refuse) {
    const cwd = makeTempDir('limited-gh-project-');
    const github = { owner: 'o', repo: 'r', projectNumber: 1 };
    fs.writeFileSync(
      path.join(cwd, '.agentrc.json'),
      JSON.stringify({
        project: {
          paths: {
            agentRoot: '.agents',
            docsRoot: 'docs',
            tempRoot: path.join(cwd, 'temp'),
          },
        },
        github: { ...github, operatorHandle: '@o' },
      }),
    );
    return spawnSync(process.execPath, [path.join(SCRIPTS, script), ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        AP_AGENTRC_CWD: cwd,
        GITHUB_TOKEN: 'fake',
        GH_TOKEN: 'fake',
        CLAUDE_CODE_REMOTE: '',
        REFUSE: refuse,
      },
    });
  }

  for (const [script, args, refuse] of [
    ['prune-plan-run-labels.js', ['--include-unreferenced'], 'DELETE|delete'],
    ['resync-status-column.js', ['--ticket', '7'], 'graphql'],
    ['pr-watch-with-update.js', ['--pr', '7'], '.'],
  ]) {
    it(`${script} names the reset once and exits 79`, () => {
      const { status, stderr } = run(script, args, refuse);
      const own = stderr
        .split('\n')
        .filter((l) => l.startsWith(`[${script.replace('.js', '')}]`))
        .filter((l) => /rate limit exceeded .*it resets at/.test(l));
      assert.equal(status, 79, stderr);
      assert.equal(own.length, 1, stderr);
      assert.doesNotMatch(stderr, /^\s+at /m);
    });
  }

  const envelopeOf = (stdout) =>
    JSON.parse(stdout.split('\n').find((line) => line.startsWith('{')));

  it('close, refused before it read the Story, still emits its envelope with the id alone', () => {
    const { status, stdout, stderr } = run(
      'single-story-close.js',
      ['--story', '7'],
      '.',
    );
    assert.equal(status, 1, stderr);
    const envelope = envelopeOf(stdout);
    assert.equal(envelope.status, 'failed');
    assert.deepEqual(envelope.sessionTitle, { title: '◕ #7', apply: true });
  });

  it('confirm-merge keeps its ending when the limit stops only its title read', () => {
    const args = [
      '--story',
      '7',
      '--pr',
      '9',
      '--wait',
      '--max-wait-seconds',
      '1',
    ];
    const ending = (refuse) => {
      const { status, stdout, stderr } = run(
        'single-story-confirm-merge.js',
        args,
        refuse,
      );
      assert.ok(stdout.includes('{'), stderr);
      return { status, envelope: envelopeOf(stdout) };
    };
    const read = ending('^$');
    const refused = ending('issues/7(?!/)');
    assert.deepEqual(read.envelope.sessionTitle, {
      title: '◕ #7: t',
      apply: true,
    });
    assert.deepEqual(refused.envelope.sessionTitle, {
      title: '◕ #7',
      apply: true,
    });
    assert.equal(read.envelope.status, 'pending');
    assert.equal(refused.envelope.status, 'pending');
    assert.equal(refused.status, 3);
    assert.equal(refused.status, read.status);
  });

  it('session-title.js keeps exit 0: a failed lookup only shortens the title', () => {
    const args = ['--event', 'deliver', '--ids', '7'];
    const { status, stdout, stderr } = run('session-title.js', args, '.');
    assert.equal(status, 0, stderr);
    assert.match(stdout, /#7/);
    assert.doesNotMatch(stderr, /rate limit/);
  });
});

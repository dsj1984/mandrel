/**
 * `mandrel sync` end to end: copy, migrate, generate, over real temp projects
 * whose `node_modules/mandrel` links to this checkout, so the shipped payload,
 * migrations and config schema all run.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import {
  BIN_PATH,
  REPO_ROOT,
  runMandrel,
} from '../../../tests/e2e/helpers/cli-harness.js';
import { registry } from '../registry.js';
import runSyncCommand from '../sync.js';

const GENERATED_TREES = {
  'commands-in-sync': '.claude/commands',
  'agents-in-sync': '.claude/agents',
  'codex-skills-in-sync': '.agents/skills/workflows',
  'codex-agents-in-sync': '.codex/agents',
};

const PATHS = { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' };

const roots = [];
afterEach(() => {
  while (roots.length > 0) {
    fs.rmSync(roots.pop(), { recursive: true, force: true });
  }
});

function makeProject(files = {}) {
  const root = fs.realpathSync(makeTempDir('mandrel-sync-projections-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.symlinkSync(REPO_ROOT, path.join(root, 'node_modules/mandrel'), 'dir');
  for (const [rel, body] of Object.entries(files)) put(root, rel, body);
  return root;
}

function put(root, rel, body) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

async function assertDoctorChecksPass(root) {
  for (const name of Object.keys(GENERATED_TREES)) {
    const check = registry.find((entry) => entry.name === name);
    const result = await check.run({ projectRoot: root });
    assert.equal(result.ok, true, `${name}: ${result.detail}`);
    assert.doesNotMatch(result.detail, /^0 /, name);
  }
}

describe('mandrel sync — one command does the whole job', () => {
  it('generates all four trees in a project with no config, and doctor agrees', async () => {
    const root = makeProject();
    const { status, stdout, stderr } = runMandrel(root, ['sync']);
    assert.equal(status, 0, stderr);
    for (const dir of Object.values(GENERATED_TREES)) {
      assert.ok(fs.readdirSync(path.join(root, dir)).length > 0, dir);
      assert.ok(stdout.includes(`in ${dir}/`), dir);
    }
    await assertDoctorChecksPass(root);

    const again = runMandrel(root, ['sync']);
    assert.equal(again.status, 0, again.stderr);
    assert.match(again.stdout, /slash commands .*\(0 written, 0 removed\)/);
  });

  it('removes a retired key before it reads the config', async () => {
    const root = makeProject({
      '.agentrc.json': JSON.stringify({
        project: { paths: PATHS },
        delivery: {
          routing: {
            ceremonyProfile: 'strict',
            agentModels: { auditor: 'haiku' },
          },
        },
      }),
    });
    const { status, stderr } = runMandrel(root, ['sync']);
    assert.equal(status, 0, stderr);
    assert.equal(stderr, '');
    assert.doesNotMatch(read(root, '.agentrc.json'), /ceremonyProfile/);
    assert.match(read(root, '.claude/agents/auditor.md'), /^model: haiku$/m);
    await assertDoctorChecksPass(root);
  });

  it('keeps the copy and names the problem when the config is invalid', () => {
    const root = makeProject({
      '.agentrc.json': JSON.stringify({
        project: { paths: PATHS },
        delivery: { noSuchKey: true },
      }),
    });
    const { status, stderr } = runMandrel(root, ['sync']);
    assert.equal(status, 1);
    assert.match(stderr, /^mandrel sync: could not generate/);
    assert.match(stderr, /noSuchKey/);
    assert.match(stderr, /run `npx mandrel sync` again/);
    assert.ok(exists(root, '.agents/instructions.md'));
    assert.ok(exists(root, '.agents/.mandrel-migrated-version'));

    put(root, '.agentrc.json', JSON.stringify({ project: { paths: PATHS } }));
    assert.equal(runMandrel(root, ['sync']).status, 0);
    assert.ok(exists(root, '.claude/agents/auditor.md'));
  });

  it('--dry-run lists the three steps and writes nothing', () => {
    const config = JSON.stringify({
      delivery: { routing: { ceremonyProfile: 'strict' } },
    });
    const root = makeProject({ '.agentrc.json': config });
    const { status, stdout } = runMandrel(root, ['sync', '--dry-run']);
    assert.equal(status, 0);
    const steps = [
      /would copy {2}\.agents/,
      /ceremonyProfile/,
      /Then \.claude\/commands\/, .* would be generated/,
    ].map((step) => stdout.search(step));
    assert.ok(!steps.includes(-1), stdout);
    assert.deepEqual(
      steps,
      [...steps].sort((a, b) => a - b),
    );
    assert.deepEqual(fs.readdirSync(root), ['.agentrc.json', 'node_modules']);
    assert.equal(read(root, '.agentrc.json'), config);
  });
});

describe('mandrel sync — in process', () => {
  /** Drive the command with captured output; `load` is the generator seam. */
  async function drive(root, { argv = [], ...deps } = {}) {
    const out = [];
    const err = [];
    const codes = [];
    await runSyncCommand(argv, {
      cwd: () => root,
      write: (s) => out.push(s),
      writeErr: (s) => err.push(s),
      exit: (code) => codes.push(code),
      ensureMergeDriver: () => null,
      ...deps,
    });
    return { out: out.join(''), err: err.join(''), codes };
  }

  it('generates after the copy and the migrations', async () => {
    const root = makeProject();
    let seen;
    const { codes } = await drive(root, {
      load: async () => ({
        generateProjections: ({ projectRoot }) => {
          seen = {
            projectRoot,
            copied: exists(root, '.agents/instructions.md'),
            migrated: exists(root, '.agents/.mandrel-migrated-version'),
          };
        },
      }),
    });
    assert.deepEqual(codes, []);
    assert.deepEqual(seen, {
      projectRoot: root,
      copied: true,
      migrated: true,
    });
  });

  it('reports a generator that cannot load, or throws no Error, with the copy kept', async () => {
    for (const thrown of [new Error('no ajv'), 'no ajv']) {
      const root = makeProject();
      const { err, codes } = await drive(root, {
        load: async () => {
          throw thrown;
        },
      });
      assert.deepEqual(codes, [1]);
      assert.match(err, /Codex files: no ajv\n/);
      assert.ok(exists(root, '.agents/instructions.md'));
    }
  });

  it('never reaches the generator when the copy fails, or on a dry run', async () => {
    const load = async () => assert.fail('the generator was loaded');
    const missing = await drive(makeProject(), {
      load,
      resolvePackageRoot: () => {
        throw new Error('not installed');
      },
    });
    assert.deepEqual(missing.codes, [1]);
    const dry = await drive(makeProject(), { load, argv: ['--dry-run'] });
    assert.deepEqual(dry.codes, []);
    assert.match(dry.out, /would apply no migration/);
  });
});

describe('a file Mandrel did not generate', () => {
  const OWN = {
    '.claude/commands/deploy.md': '# Our deploy command\n',
    '.claude/commands/loops/ours.md': '# Our loop\n',
    '.claude/commands/loops/README.md': '# Our loops\n',
    '.claude/commands/team/release.md': '# Our nested command\n',
    '.claude/commands/notes.txt': 'Ours, and no command\n',
    '.claude/agents/reviewer.md': '# Our reviewer\n',
    '.claude/agents/team/tester.md': '# Our nested agent\n',
  };
  const ORPHANS = ['.claude/commands/old.md', '.claude/agents/old.md'];
  const HEADER = '<!-- AUTO-GENERATED — do not edit. -->\n\n# Old\n';

  function seeded() {
    const root = makeProject(OWN);
    assert.equal(runMandrel(root, ['sync']).status, 0);
    for (const rel of ORPHANS) put(root, rel, HEADER);
    return root;
  }

  const script = (name) => [path.join(REPO_ROOT, '.agents/scripts', name)];

  for (const [what, commands] of Object.entries({
    '`mandrel sync`': [[BIN_PATH, 'sync']],
    'the two sync scripts': [
      script('sync-claude-commands.js'),
      script('sync-claude-agents.js'),
    ],
  })) {
    it(`survives ${what} and is named in one warning line, while generated orphans go`, () => {
      const root = seeded();
      let output = '';
      for (const argv of commands) {
        const run = spawnSync(process.execPath, argv, {
          cwd: root,
          encoding: 'utf8',
        });
        assert.equal(run.status, 0, run.stderr);
        output += run.stdout + run.stderr;
      }
      for (const [rel, body] of Object.entries(OWN)) {
        assert.equal(read(root, rel), body, rel);
        const lines = output
          .split('\n')
          .filter((line) => line.includes(rel.split('/').slice(2).join('/')));
        assert.equal(lines.length, 1, output);
        assert.match(lines[0], /kept .*not generated by Mandrel/);
      }
      for (const rel of ORPHANS) assert.ok(!exists(root, rel), rel);
    });
  }

  it('does not make doctor call the generated trees stale', async () => {
    const root = makeProject(OWN);
    assert.equal(runMandrel(root, ['sync']).status, 0);
    await assertDoctorChecksPass(root);
  });

  it('is kept under a name Mandrel uses, with the way to get both', () => {
    const rel = '.claude/commands/mandrel-plan.md';
    const root = makeProject({ [rel]: '# Ours\n' });
    const { status, stdout } = runMandrel(root, ['sync']);
    assert.equal(status, 0);
    assert.equal(read(root, rel), '# Ours\n');
    assert.match(
      stdout,
      /kept +mandrel-plan\.md in \.claude\/commands\/, .*rename mandrel-plan\.md/,
    );
  });
});

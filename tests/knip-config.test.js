import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { stripJsComments } from '../.agents/scripts/lib/source-text/strip-js-comments.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';
import knipConfig from '../knip.config.js';
import { __testing, listInvokedClis } from '../scripts/lib/knip-entry-sync.js';

/**
 * `knip.config.js` computes its top-level command entries from what something
 * runs. A recognizer that misses a real caller makes knip call a live command
 * dead; one that counts a mere mention makes a dead command immortal.
 */

const { buildInvocationPatterns, collectInvocationSurfaces } = __testing;

const REPO_ROOT = path.resolve(import.meta.dirname, '..');

/**
 * @param {{ clis: string[], scripts?: object, files?: Record<string, string> }} spec
 */
function makeFixtureRepo({ clis, scripts = {}, files = {} }) {
  const root = makeTempDir('knip-config-');
  const all = {
    'package.json': JSON.stringify({ scripts }),
    ...Object.fromEntries(
      clis.map((cli) => [`.agents/scripts/${cli}`, `// ${cli}\n`]),
    ),
    ...files,
  };
  for (const [rel, body] of Object.entries(all)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return root;
}

test('stripJsComments: blanks line and block comments, preserving line count', () => {
  const src = [
    'const a = 1; // trailing',
    '/* block',
    ' * body',
    ' */',
    'b()',
  ].join('\n');
  const out = stripJsComments(src);
  assert.match(out, /const a = 1;/);
  assert.ok(!out.includes('trailing'));
  assert.ok(!out.includes('body'));
  assert.equal(out.split('\n').length, src.split('\n').length);
});

test('stripJsComments: does not mangle // inside string or template literals', () => {
  const src = `const u = 'https://example.com/x'; const t = \`a//b\`; // gone`;
  const out = stripJsComments(src);
  assert.match(out, /https:\/\/example\.com\/x/);
  assert.match(out, /a\/\/b/);
  assert.ok(!out.includes('gone'));
});

test('buildInvocationPatterns: pathLiteral matches both separator styles', () => {
  const { pathLiteral } = buildInvocationPatterns('foo.js');
  assert.ok(pathLiteral.test('node .agents/scripts/foo.js --flag'));
  assert.ok(pathLiteral.test('node .agents\\scripts\\foo.js'));
  assert.ok(!pathLiteral.test('node .agents/scripts/foo-bar.js'));
});

test('buildInvocationPatterns: joinedSpawn requires the "scripts" sibling argument', () => {
  const { joinedSpawn } = buildInvocationPatterns('foo.js');
  assert.ok(joinedSpawn.test(`path.join(root, 'scripts', 'foo.js')`));
  assert.ok(
    joinedSpawn.test(`path.join(\n  root,\n  'scripts',\n  'foo.js',\n)`),
  );
  // A bare catalogue entry — the shape of source-classifier's basename
  // inventory — is a list of names, not a call.
  assert.ok(!joinedSpawn.test(`const NAMES = ['bar.js', 'foo.js'];`));
});

for (const [surface, files] of [
  ['an npm script', {}],
  ['a hook', { '.husky/pre-push': 'node .agents/scripts/new.js\n' }],
  [
    'a CI workflow',
    {
      '.github/workflows/ci.yml':
        'jobs:\n  b:\n    steps:\n      - run: node .agents/scripts/new.js\n',
    },
  ],
  [
    'a shipped workflow',
    { '.agents/workflows/w.md': 'Run `node .agents/scripts/new.js`.\n' },
  ],
  [
    'a contributor script',
    { 'scripts/run.js': "gate('new', '.agents/scripts/new.js');\n" },
  ],
  [
    'a joined spawn in another payload script',
    {
      '.agents/scripts/lib/spawner.js':
        "spawnSync(node, [path.join(root, 'scripts', 'new.js')]);\n",
    },
  ],
]) {
  test(`listInvokedClis: a new command run by ${surface} is included`, () => {
    const scripts =
      Object.keys(files).length === 0
        ? { new: 'node .agents/scripts/new.js' }
        : {};
    const repoRoot = makeFixtureRepo({
      clis: ['new.js', 'other.js'],
      scripts,
      files,
    });
    assert.deepEqual(listInvokedClis({ repoRoot }), ['new.js']);
  });
}

for (const [mention, files] of [
  ['nothing', {}],
  [
    'documentation prose',
    {
      'docs/onboarding.md': 'Run `node .agents/scripts/orphan.js` by hand.\n',
      '.agents/docs/gates.md': 'Run `node .agents/scripts/orphan.js`.\n',
    },
  ],
  [
    'a test',
    {
      'tests/orphan.test.js':
        "spawnSync('node', ['.agents/scripts/orphan.js']);\n",
      '.agents/scripts/__tests__/orphan.test.js':
        "spawnSync('node', ['.agents/scripts/orphan.js']);\n",
    },
  ],
  [
    'a comment',
    {
      '.agents/scripts/lib/notes.js':
        '/** Superseded `node .agents/scripts/orphan.js`. */\n',
    },
  ],
  [
    'a static import',
    {
      'scripts/user.js':
        "import { help } from '../.agents/scripts/orphan.js';\nhelp();\n",
    },
  ],
  [
    'its own source',
    {
      '.agents/scripts/orphan.js':
        "const usage = 'node .agents/scripts/orphan.js';\n",
    },
  ],
]) {
  test(`listInvokedClis: a command named only by ${mention} is left out`, () => {
    const repoRoot = makeFixtureRepo({ clis: ['orphan.js'], files });
    assert.deepEqual(listInvokedClis({ repoRoot }), []);
  });
}

test('collectInvocationSurfaces: excludes test files', () => {
  const repoRoot = makeFixtureRepo({
    clis: ['a.js'],
    files: { '.agents/scripts/__tests__/a.test.js': "run('a.js');\n" },
  });
  const surfaces = collectInvocationSurfaces({ repoRoot });
  assert.ok(surfaces.some((s) => s.path === '.agents/scripts/a.js'));
  assert.ok(!surfaces.some((s) => s.path.includes('__tests__')));
});

test('the real config names a known command and omits a file nothing runs', () => {
  assert.ok(
    knipConfig.entry.includes('.agents/scripts/check-dead-exports.js!'),
  );
  // Imported by the test runners, never run.
  const importedOnly = 'cleanup-repo-test-temp.js';
  assert.ok(
    fs.existsSync(path.join(REPO_ROOT, '.agents/scripts', importedOnly)),
  );
  assert.ok(!knipConfig.entry.some((e) => e.includes(importedOnly)));
});

test('the real config emits every invoked command with the production suffix', () => {
  const invoked = listInvokedClis({ repoRoot: REPO_ROOT });
  assert.ok(invoked.length > 0);
  for (const cli of invoked) {
    assert.ok(knipConfig.entry.includes(`.agents/scripts/${cli}!`), cli);
  }
});

test('no command entry is also recorded as a whole-file dead row', () => {
  // A row in both would be live to knip yet expected-dead in the ratchet.
  const entries = new Set(knipConfig.entry);
  for (const baseline of [
    'baselines/dead-exports.json',
    'baselines/dead-exports-production.json',
  ]) {
    const { rows } = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, baseline), 'utf8'),
    );
    const contradictions = rows
      .filter((r) => r.symbol === '*' && entries.has(`${r.file}!`))
      .map((r) => r.file);
    assert.deepEqual(contradictions, [], baseline);
  }
});

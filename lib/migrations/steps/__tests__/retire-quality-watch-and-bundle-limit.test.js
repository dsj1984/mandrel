/**
 * The step, run the way an upgrade runs it: over a real project directory,
 * with the shipped registry and retired-key list.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { getAgentrcValidator } from '../../../../.agents/scripts/lib/config-schema.js';
import { makeTempDir } from '../../../../.agents/scripts/lib/test-temp.js';
import { applyPending } from '../../pending.js';

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

const SEEDED = 'node .agents/scripts/quality-watch.js';

/** A config whose `delivery.quality` is `quality`. */
const configWith = (quality) => ({
  project: {
    paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
  },
  github: { owner: 'o', repo: 'r', operatorHandle: '@o' },
  delivery: { quality },
});
const bundlesOf = (...bundles) => ({ gates: { 'bundle-size': { bundles } } });

/** @param {Record<string, object | string>} files repo-relative path → content */
function project(files) {
  const root = makeTempDir('retire-quality-watch-');
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(
      abs,
      typeof content === 'string' ? content : JSON.stringify(content),
    );
  }
  return root;
}

/** One upgrade; the lines it printed. */
function upgrade(root) {
  const lines = [];
  applyPending({ projectRoot: root, log: (line) => lines.push(line) });
  return lines;
}

/** What the upgrade to this step's release leaves recorded. */
const recordUpgraded = (root) =>
  fs.writeFileSync(
    path.join(root, '.agents', '.mandrel-migrated-version'),
    '2.149.0\n',
  );

const readJson = (root, rel) =>
  JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

describe('the upgrade step for the bundle limit and the watcher script', () => {
  it('strips the limits and the dead switch from both files, once', () => {
    const base = configWith({
      autoRefresh: { enabled: false },
      ...bundlesOf(
        { name: 'app', path: 'dist/app.js', limit: '180 kB' },
        { name: 'css', path: 'dist/*.css' },
      ),
    });
    const root = project({
      '.agentrc.json': base,
      '.agentrc.local.json': {
        delivery: {
          quality: {
            autoRefresh: { enabled: true },
            ...bundlesOf({ name: 'dev', path: 'dist/dev.js', limit: '9 MB' }),
          },
        },
      },
    });
    const validate = getAgentrcValidator();
    assert.equal(validate(base), false);

    const lines = upgrade(root);

    const after = readJson(root, '.agentrc.json');
    assert.equal(validate(after), true, JSON.stringify(validate.errors));
    assert.deepEqual(
      after.delivery.quality,
      bundlesOf(
        { name: 'app', path: 'dist/app.js' },
        { name: 'css', path: 'dist/*.css' },
      ),
    );
    const local = readJson(root, '.agentrc.local.json');
    assert.deepEqual(
      local.delivery.quality,
      bundlesOf({ name: 'dev', path: 'dist/dev.js' }),
    );
    assert.equal(validate({ ...after, ...local }), true);

    const limits = lines.filter((l) => l.includes('limit of bundle'));
    assert.equal(limits.length, 2);
    assert.match(limits[0], /\.agentrc\.json .*"app" = "180 kB"/);
    assert.match(
      limits[0],
      /"components": \{ "app": \["app"\] \}, "floors": \{ "app": \{ "totalKb": .*"gzippedKb": /,
    );
    assert.match(limits[1], /\.agentrc\.local\.json .*"dev" = "9 MB"/);

    const bytes = () =>
      ['.agentrc.json', '.agentrc.local.json'].map((f) =>
        fs.readFileSync(path.join(root, f), 'utf8'),
      );
    const before = bytes();
    assert.deepEqual(upgrade(root), []);
    assert.deepEqual(bytes(), before);
  });

  it('removes the seeded watcher script and nothing else', () => {
    const root = project({
      'package.json': {
        name: 'x',
        scripts: { test: 'vitest', 'quality:watch': SEEDED },
      },
    });
    const lines = upgrade(root);
    assert.deepEqual(readJson(root, 'package.json'), {
      name: 'x',
      scripts: { test: 'vitest' },
    });
    assert.ok(
      lines.some((l) => l.includes('removed package.json script')),
      lines.join('\n'),
    );
    assert.deepEqual(upgrade(root), []);
  });

  it('keeps a watcher script the project changed, and names it on one upgrade', () => {
    const pkg = { scripts: { 'quality:watch': `${SEEDED} --cwd app` } };
    const root = project({ 'package.json': pkg });
    const lines = upgrade(root);
    assert.deepEqual(readJson(root, 'package.json'), pkg);
    assert.ok(
      lines.some((l) => /kept .*"quality:watch".* --cwd app$/.test(l)),
      lines.join('\n'),
    );

    recordUpgraded(root);
    assert.deepEqual(upgrade(root), []);
    assert.deepEqual(readJson(root, 'package.json'), pkg);
  });

  it('has nothing to do in a project that used neither', () => {
    const root = project({
      '.agentrc.json': configWith({ gates: { crap: { targetDirs: ['src'] } } }),
      'package.json': { name: 'x' },
    });
    assert.deepEqual(upgrade(root), []);
  });
});

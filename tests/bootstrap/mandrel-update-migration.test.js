/**
 * What an upgrade may write into a project that declined the local quality
 * gates: nothing of theirs. `mandrel sync`, with the migrations it applies, is
 * the part of `/mandrel-update` that writes files; the rest is the workflow's
 * own steps, read here from its text.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { runSync } from '../../lib/cli/sync.js';
import { applyPending } from '../../lib/migrations/pending.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

let projectRoot;

beforeEach(() => {
  projectRoot = makeTempDir('mandrel-update-mig-');
});

afterEach(() => {
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

function write(rel, content) {
  const abs = path.join(projectRoot, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

describe('an upgrade of a project that declined the quality gates', () => {
  it('adds no git hook, no npm script and no .gitattributes', () => {
    const pkg = JSON.stringify({ name: 'x', scripts: { test: 'vitest' } });
    write('package.json', pkg);
    write('.agentrc.json', '{}');
    write('.agents/.mandrel-version', '2.148.0\n');
    write(
      'node_modules/mandrel/package.json',
      JSON.stringify({ name: 'mandrel', version: '2.200.0' }),
    );
    write('node_modules/mandrel/.agents/instructions.md', '# instructions\n');

    let exitCode = null;
    runSync({
      migrate: applyPending,
      cwd: () => projectRoot,
      write: () => {},
      writeErr: () => {},
      exit: (code) => {
        exitCode = code;
      },
    });

    assert.equal(exitCode, null);
    assert.deepEqual(fs.readdirSync(projectRoot).sort(), [
      '.agentrc.json',
      '.agents',
      'node_modules',
      'package.json',
    ]);
    assert.equal(
      fs.readFileSync(path.join(projectRoot, 'package.json'), 'utf8'),
      pkg,
    );
  });

  it('has no quality step in the workflow', () => {
    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, '.agents/workflows/mandrel-update.md'),
      'utf8',
    );
    const steps = workflow.match(/^## Step .+$/gm);
    assert.equal(steps.length, 4, 'the steps are still headings');
    assert.deepEqual(
      steps.filter((step) => /quality/i.test(step)),
      [],
    );
    assert.doesNotMatch(
      workflow,
      /quality-bootstrap|--with-quality|quality:preview|\.husky|\.gitattributes/,
    );
  });
});

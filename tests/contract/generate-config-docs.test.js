import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  REGION_BEGIN,
  REGION_END,
  renderRegion,
  spliceRegion,
} from '../../.agents/scripts/generate-config-docs.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');
const bin = path.join(
  repoRoot,
  '.agents',
  'scripts',
  'generate-config-docs.js',
);

function stubSection(description) {
  return {
    type: 'object',
    description,
    properties: {},
  };
}

const SYNTHETIC_SCHEMA = {
  type: 'object',
  properties: {
    project: {
      type: 'object',
      description: 'Project-scoped configuration.',
      properties: {
        baseBranch: {
          type: 'string',
          default: 'main',
          description: 'Default integration branch.',
        },
      },
    },
    github: stubSection('GitHub provider config.'),
    planning: stubSection('Planning workflow config.'),
    delivery: stubSection('Delivery workflow config.'),
    qa: stubSection('QA harness config.'),
  },
};

describe('renderRegion — deterministic schema-to-table', () => {
  it('emits one section per top-level key with the documented columns', () => {
    const body = renderRegion(SYNTHETIC_SCHEMA);
    assert.match(body, /## `project`/);
    assert.match(body, /Project-scoped configuration\./);
    assert.match(
      body,
      /\| Key \| Required \| Type \| Default \| Description \|/,
    );
    assert.match(body, /`baseBranch`/);
    assert.match(body, /`"main"`/);
  });
});

describe('spliceRegion — in-place rewrite', () => {
  it('replaces the body between BEGIN and END markers', () => {
    const before = [
      '# Doc',
      '',
      'Intro.',
      '',
      REGION_BEGIN,
      'OLD BODY',
      REGION_END,
      '',
      '## After',
    ].join('\n');
    const after = spliceRegion(before, 'NEW BODY');
    assert.match(
      after,
      /BEGIN GENERATED:agentrc[\s\S]*NEW BODY[\s\S]*END GENERATED:agentrc/,
    );
    assert.ok(
      !after.includes('OLD BODY'),
      'splice should remove the prior body',
    );
    assert.match(after, /## After/);
  });

  it('inserts the block after the Top-level shape anchor when markers are absent', () => {
    const before = [
      '# Doc',
      '',
      '## Top-level shape',
      '',
      'Some prose.',
      '',
      '---',
      '',
      '## Next section',
    ].join('\n');
    const after = spliceRegion(before, 'FRESH BODY');
    assert.match(after, /## Top-level shape/);
    assert.match(
      after,
      /BEGIN GENERATED:agentrc[\s\S]*FRESH BODY[\s\S]*END GENERATED:agentrc/,
    );
    assert.match(after, /## Next section/);
    const beginIdx = after.indexOf(REGION_BEGIN);
    const nextSectionIdx = after.indexOf('## Next section');
    assert.ok(beginIdx < nextSectionIdx, 'block must precede ## Next section');
  });

  it('throws when only one marker is present', () => {
    const onlyBegin = ['# Doc', REGION_BEGIN, 'unbalanced', '## After'].join(
      '\n',
    );
    assert.throws(
      () => spliceRegion(onlyBegin, 'NEW'),
      /Only one region marker present/,
    );
  });
});

describe('generate-config-docs CLI --check', () => {
  const liveDocPath = path.join(
    repoRoot,
    '.agents',
    'docs',
    'configuration.md',
  );

  it('exits 0 against the live .agents/docs/configuration.md (already up to date)', () => {
    const res = spawnSync(process.execPath, [bin, '--check'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.equal(
      res.status,
      0,
      `expected exit 0; got ${res.status}; stderr=${res.stderr}`,
    );
  });

  function checkSandboxDoc(content) {
    const sandboxDir = makeTempDir('gen-config-docs-');
    try {
      const copy = path.join(sandboxDir, 'configuration.md');
      writeFileSync(copy, content, 'utf8');
      return spawnSync(process.execPath, [bin, '--check', '--doc', copy], {
        cwd: repoRoot,
        encoding: 'utf8',
      });
    } finally {
      rmSync(sandboxDir, { recursive: true, force: true });
    }
  }

  it('exits 0 for an up-to-date copy passed via --doc', () => {
    const res = checkSandboxDoc(readFileSync(liveDocPath, 'utf8'));
    assert.equal(
      res.status,
      0,
      `expected exit 0; got ${res.status}; stderr=${res.stderr}`,
    );
  });

  it('exits non-zero with a regenerate hint when the --doc copy is doctored', () => {
    const original = readFileSync(liveDocPath, 'utf8');
    assert.ok(
      original.includes(REGION_BEGIN),
      'expected REGION_BEGIN marker in the live doc',
    );
    const res = checkSandboxDoc(
      original.replace(REGION_BEGIN, `${REGION_BEGIN}\n\n_doctored line_\n`),
    );
    assert.notEqual(res.status, 0, 'expected non-zero exit on stale doc');
    assert.match(
      res.stderr,
      /drifted from the runtime schema[\s\S]*regenerate/i,
      `expected regenerate hint in stderr; got: ${res.stderr}`,
    );
  });

  it('blames the --doc file, not the tracked doc, for a lone region marker', () => {
    const res = checkSandboxDoc(`# Doc\n${REGION_BEGIN}\n`);
    assert.notEqual(res.status, 0, 'expected non-zero exit on a lone marker');
    assert.match(res.stderr, /Only one region marker present/);
    assert.ok(
      !res.stderr.includes(liveDocPath),
      `stderr must not name the tracked doc; got: ${res.stderr}`,
    );
  });
});

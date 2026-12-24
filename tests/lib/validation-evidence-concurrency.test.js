import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import {
  evidencePath,
  loadEvidence,
} from '../../.agents/scripts/lib/validation-evidence.js';

const MODULE_URL = pathToFileURL(
  path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../.agents/scripts/lib/validation-evidence.js',
  ),
).href;

const STORY = 901;
const GATES = [
  'typecheck',
  'lint',
  'format',
  'test',
  'coverage-capture',
  'check-baselines',
  // No gate emits it; a project hook may still replay one.
  'quality-preview-mi',
  'quality-preview-crap',
];

const CHILD = `
const [url, cwd, gateName] = process.argv.slice(1);
const { recordPass } = await import(url);
try {
  recordPass(
    {
      storyId: ${STORY},
      gateName,
      digest: 'sha256:' + 'b'.repeat(64),
      configHash: 'sha256:' + 'a'.repeat(64),
    },
    { cwd, standalone: true },
  );
} catch (err) {
  console.error(err?.stack ?? err);
  process.exitCode = 1;
}
`;

function deposit(cwd, gateName) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--input-type=module', '-e', CHILD, MODULE_URL, cwd, gateName],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ gateName, code, stderr }));
  });
}

test('processes depositing different gates at once all succeed and every record survives', async () => {
  const cwd = makeTempDir('evidence-concurrency-');
  const opts = { cwd, standalone: true };

  const exits = await Promise.all(GATES.map((gate) => deposit(cwd, gate)));

  assert.deepEqual(
    exits.filter((e) => e.code !== 0),
    [],
  );
  assert.deepEqual(
    loadEvidence(STORY, opts)
      .records.map((r) => r.gateName)
      .sort(),
    [...GATES].sort(),
  );
  assert.deepEqual(fs.readdirSync(path.dirname(evidencePath(STORY, opts))), [
    'validation-evidence.json',
  ]);
});

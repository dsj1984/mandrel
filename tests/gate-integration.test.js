import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildDefaultGates } from '../.agents/scripts/lib/close-validation/gates.js';
import { makeTempDir } from '../.agents/scripts/lib/test-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('Site 1 — the default gate list routes CRAP enforcement through the unified check-baselines gate (Story #2210)', () => {
  const gates = buildDefaultGates();
  const baselinesGate = gates.find((g) => g.name === 'check-baselines');
  assert.ok(
    baselinesGate,
    'unified `check-baselines` gate must be present by default',
  );
  const crapGate = gates.find((g) => g.name === 'check-crap');
  assert.ok(
    !crapGate,
    'retired per-kind `check-crap` gate must not be registered by default',
  );
});

test('Site 2 — ci.yml runs the unified baselines gate (Story #1981 collapse)', () => {
  const yml = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'),
    'utf8',
  );
  assert.match(yml, /node \.agents\/scripts\/check-baselines\.js/);
  // pull_request trigger is what makes github.base_ref meaningful.
  assert.match(yml, /pull_request:/);
});

test('Site 3 — .husky/pre-push uses diff-scoped preview + crap ratchet (Story #2745)', () => {
  const hook = fs.readFileSync(
    path.join(REPO_ROOT, '.husky', 'pre-push'),
    'utf8',
  );
  assert.match(hook, /quality-preview\.js/);
  assert.match(hook, /--changed-since\s+origin\/main/);
  assert.doesNotMatch(hook, /npm run lint\b/);
  assert.match(hook, /npm run crap:check/);
  const captureIdx = hook.indexOf('coverage-capture.js');
  const crapIdx = hook.indexOf('npm run crap:check');
  assert.ok(
    captureIdx > -1 && crapIdx > captureIdx,
    'crap:check must come after coverage-capture in pre-push',
  );
  assert.match(hook, /coverage-capture\.js\s+--skip-when-no-crap-files/);
  assert.match(hook, /coverage-capture\.js[^\n]*--ref\s+origin\/main/);
  assert.match(hook, /npm run verify/);
});

/** Run the hook as Husky does (`sh -e`), with `node` and `npm` recording. */
function runHook(env) {
  const bin = makeTempDir('hook-stubs-');
  const log = path.join(bin, 'calls.log');
  fs.writeFileSync(log, '');
  for (const cmd of ['node', 'npm']) {
    const stub = `#!/bin/sh\necho "${cmd} $*" >> "${log}"\n`;
    fs.writeFileSync(path.join(bin, cmd), stub, { mode: 0o755 });
  }
  const { MANDREL_HANDOFF_STEP: _inherited, ...clean } = process.env;
  const res = spawnSync('sh', ['-e', '.husky/pre-push'], {
    cwd: REPO_ROOT,
    env: { ...clean, ...env, PATH: `${bin}${path.delimiter}${clean.PATH}` },
    input: 'refs/heads/x a refs/heads/x b\n',
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
}

test('Site 3 — the hook starts nothing for a tree Mandrel vouches for, and everything otherwise', {
  skip: process.platform === 'win32' && 'POSIX stubs on PATH',
}, () => {
  assert.deepEqual(runHook({ MANDREL_HANDOFF_STEP: 'push' }), []);
  const whole = runHook({});
  assert.equal(whole.length, 6, whole.join('\n'));
  assert.match(whole[0], /coverage-capture\.js/);
  // Only the push step's own value counts, not any handoff step.
  assert.deepEqual(runHook({ MANDREL_HANDOFF_STEP: 'preflight' }), whole);
});

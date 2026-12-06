import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_GATES } from '../.agents/scripts/lib/close-validation/gates.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('Site 1 — close-validation DEFAULT_GATES routes CRAP enforcement through the unified check-baselines gate (Story #2210)', () => {
  const baselinesGate = DEFAULT_GATES.find((g) => g.name === 'check-baselines');
  assert.ok(
    baselinesGate,
    'unified `check-baselines` gate must be present in DEFAULT_GATES',
  );
  const crapGate = DEFAULT_GATES.find((g) => g.name === 'check-crap');
  assert.ok(
    !crapGate,
    'retired per-kind `check-crap` gate must not be registered in DEFAULT_GATES',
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

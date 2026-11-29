// Pins Mandrel's own `github.branchProtection.requiredChecks` to the
// required-status-check contexts of the committed ruleset snapshot, so the
// checks bootstrap registers are the ones the ruleset gates merges on.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const readJson = (rel) =>
  JSON.parse(readFileSync(path.join(repoRoot, rel), 'utf8'));

function rulesetContexts() {
  const rule = readJson('.github/ruleset.json').rules.find(
    (r) => r.type === 'required_status_checks',
  );
  return rule.parameters.required_status_checks.map((c) => c.context);
}

const FORBIDDEN_NAMES = new Set([
  'coverage',
  'crap',
  'maintainability',
  'mutation',
  'lifecycle-doc-drift',
]);

describe('.agentrc.json requiredChecks', () => {
  const checks =
    readJson('.agentrc.json').github.branchProtection.requiredChecks;

  it('names exactly the ruleset snapshot required contexts', () => {
    assert.deepEqual(
      checks.map((c) => c.name).sort(),
      rulesetContexts().sort(),
    );
  });

  it('gives every check a non-empty argv', () => {
    for (const c of checks) assert.ok(c.cmd.length > 0, c.name);
  });

  it('does not include any deleted/pruned check names', () => {
    const leaks = checks
      .map((c) => c.name)
      .filter((n) => FORBIDDEN_NAMES.has(n));
    assert.deepEqual(leaks, []);
  });
});

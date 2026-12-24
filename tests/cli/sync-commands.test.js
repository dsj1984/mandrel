/**
 * `mandrel sync-commands` and `mandrel sync-agents`: two names for the
 * generating part of `mandrel sync`, kept for updaters released before it did
 * the whole job and for this repository's own npm scripts.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import syncAgents from '../../lib/cli/sync-agents.js';
import syncCommands from '../../lib/cli/sync-commands.js';
import { BIN_PATH, REPO_ROOT } from '../e2e/helpers/cli-harness.js';

const ALIASES = { 'sync-commands': syncCommands, 'sync-agents': syncAgents };

const TREES = [
  '.claude/commands/plan.md',
  '.claude/agents/worker.md',
  '.agents/skills/workflows/plan/SKILL.md',
  '.codex/agents/mandrel-worker.toml',
];

/** A project holding `.agents/` and no installed package. */
function makeProject(t) {
  const root = makeTempDir('sync-alias-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [rel, body] of Object.entries({
    '.agents/workflows/plan.md': '---\ndescription: Plan.\n---\n\n# Plan\n',
    '.agents/agents/worker.md':
      '---\nname: worker\ndescription: Works.\n---\n\nWork.\n',
  })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

const run = (cwd, ...args) =>
  spawnSync(process.execPath, [BIN_PATH, ...args], { cwd, encoding: 'utf8' });

for (const [name, alias] of Object.entries(ALIASES)) {
  describe(`mandrel ${name}`, () => {
    it('generates all four trees from the .agents/ on disk, whatever its version', (t) => {
      const root = makeProject(t);
      fs.writeFileSync(path.join(root, '.agents/.mandrel-version'), '1.0.0\n');
      const before = fs.readdirSync(path.join(root, '.agents')).sort();

      for (let i = 0; i < 2; i += 1) {
        const result = run(root, name);
        assert.equal(result.status, 0, result.stderr);
      }

      for (const rel of TREES) {
        assert.ok(fs.existsSync(path.join(root, rel)), rel);
      }
      assert.deepEqual(
        fs.readdirSync(path.join(root, '.agents')).sort(),
        [...before, 'skills'].sort(),
        'nothing was copied into .agents/',
      );
    });

    it("succeeds in this repository's own checkout", () => {
      const result = run(REPO_ROOT, name);
      assert.equal(result.status, 0, result.stderr);
    });

    it('names itself and the cause when generating fails, and exits 1', async () => {
      const err = [];
      const codes = [];
      await alias([], {
        load: async () => {
          throw new Error("Cannot find package 'ajv'");
        },
        writeErr: (s) => err.push(s),
        exit: (code) => codes.push(code),
      });
      assert.deepEqual(codes, [1]);
      assert.match(
        err.join(''),
        new RegExp(`^mandrel ${name}: .*Cannot find package 'ajv'`),
      );
    });

    it('rejects --dry-run, which it cannot honour', () => {
      const result = run(REPO_ROOT, name, '--dry-run');
      assert.equal(result.status, 1);
      assert.match(result.stderr, /unknown flag '--dry-run'/);
    });
  });
}

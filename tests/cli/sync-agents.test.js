/**
 * `sync-claude-agents.js` with `delivery.routing.agentModels`. The
 * `mandrel sync-agents` command is covered beside its twin in
 * `sync-commands.test.js`.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SYNC_SCRIPT = path.join(
  REPO_ROOT,
  '.agents',
  'scripts',
  'sync-claude-agents.js',
);

describe('sync-claude-agents — per-role model override (#5519)', () => {
  const PAYLOAD = path.join(REPO_ROOT, '.agents', 'agents');

  /** Project the shipped role files into a temp project carrying `routing`. */
  function syncWith(routing) {
    const project = makeTempDir('sync-agent-models-');
    const config = {
      project: {
        paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
      },
      delivery: { routing },
    };
    writeFileSync(
      path.join(project, '.agentrc.json'),
      JSON.stringify(config),
      'utf8',
    );
    // A fixture project root carrying the shipped role files (and the rule
    // their `@` import names, which the Codex half inlines).
    cpSync(PAYLOAD, path.join(project, '.agents', 'agents'), {
      recursive: true,
    });
    cpSync(
      path.join(REPO_ROOT, '.agents', 'rules', 'security-baseline.md'),
      path.join(project, '.agents', 'rules', 'security-baseline.md'),
    );
    const dest = path.join(project, '.claude', 'agents');
    const result = spawnSync(process.execPath, [SYNC_SCRIPT], {
      cwd: project,
      encoding: 'utf8',
    });
    const modelOf = (role) =>
      readFileSync(path.join(dest, `${role}.md`), 'utf8').match(
        /^---\r?\n[\s\S]*?^model: *(\S+)[\s\S]*?^---$/m,
      )?.[1] ?? null;
    return { result, modelOf };
  }

  it('an agentModels entry overrides that role and leaves the rest on their defaults', () => {
    const { result, modelOf } = syncWith({
      agentModels: { 'story-worker': 'sonnet' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(modelOf('story-worker'), 'sonnet');
    assert.equal(modelOf('plan-critic'), 'inherit');
    assert.equal(modelOf('auditor'), 'sonnet');
    assert.equal(modelOf('comment-classifier'), 'sonnet');
  });

  it('the projected frontmatter keeps one model line and the header after it', () => {
    const { modelOf } = syncWith({ agentModels: { auditor: 'haiku' } });
    assert.equal(modelOf('auditor'), 'haiku');
  });

  it('an unknown role name fails config validation and the sync', () => {
    const { result } = syncWith({ agentModels: { 'story-wroker': 'sonnet' } });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /agentModels/);
  });
});

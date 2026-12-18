/**
 * The `claude-settings` doctor advisory: allow rules that skip auto mode's
 * review, destructive commands the deny rules miss, and an inert top-level
 * `defaultMode`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeTempDir } from '../../../.agents/scripts/lib/test-temp.js';
import { registry } from '../registry.js';

const check = registry.find((entry) => entry.name === 'claude-settings');
const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);
const REPO_DENY = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, '.claude', 'settings.json'), 'utf8'),
).permissions.deny;
const CONSUMER_FOUR_RULE_DENY = [
  'Bash(git reset --hard*)',
  'Bash(git clean *)',
  'Bash(rm -rf *)',
  'Bash(rmdir *)',
];

/** A project root holding the given `.claude/` files (raw strings). */
function project(settings = {}) {
  const root = fs.realpathSync(makeTempDir('doctor-claude-settings-'));
  for (const [name, body] of Object.entries(settings)) {
    fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(root, '.claude', name), body);
  }
  return root;
}

const settingsJson = (permissions, extra = {}) =>
  JSON.stringify({ permissions, ...extra });
const run = (settings) => check.run({ projectRoot: project(settings) });
const shared = (permissions, extra) =>
  run({ 'settings.json': settingsJson(permissions, extra) });

describe('doctor check: claude-settings', () => {
  it('is registered as an advisory check', () => {
    assert.ok(check, 'the registry must carry a claude-settings entry');
    assert.equal(check.advisory, true);
  });

  it('names each shared allow rule that skips review, colon spelling included, and not bare Bash', async () => {
    const result = await shared({
      allow: [
        'Bash',
        'Bash(gh *)',
        'Bash(git:*)',
        'Bash(git push *)',
        'Bash(infisical run *)',
        'Bash(git stash:*)',
      ],
      deny: REPO_DENY,
    });
    assert.equal(result.ok, true);
    for (const rule of [
      'Bash(gh *)',
      'Bash(git:*)',
      'Bash(git push *)',
      'Bash(infisical run *)',
    ]) {
      assert.ok(result.detail.includes(`"${rule}"`), rule);
    }
    assert.ok(!result.detail.includes('"Bash"'));
    assert.ok(!result.detail.includes('git stash'));
  });

  it('reports mcp__github__* only while a risky GitHub tool is not denied', async () => {
    const open = await shared({ allow: ['mcp__github__*'], deny: [] });
    assert.ok(open.detail.includes('"mcp__github__*"'));
    const closed = await shared({ allow: ['mcp__github__*'], deny: REPO_DENY });
    assert.ok(!closed.detail.includes('"mcp__github__*"'));
  });

  it('names each destructive sample the deny rules miss', async () => {
    const result = await shared({ allow: ['Bash'], deny: ['Bash(rm -rf *)'] });
    assert.ok(!result.detail.includes('"rm -rf build"'));
    assert.ok(result.detail.includes('"rm -fr build"'));
    assert.ok(result.detail.includes('"git push origin main --force"'));
  });

  it('accepts a differently spelled rule that stops the same command', async () => {
    const result = await shared({
      allow: [],
      deny: [
        ...REPO_DENY.filter((r) => !r.includes('rm -fr')),
        'Bash(rm -fr:*)',
      ],
    });
    assert.ok(!result.detail.includes('no deny rule stops'), result.detail);
  });

  it('reports a top-level defaultMode as having no effect', async () => {
    const result = await shared(
      { allow: [], deny: REPO_DENY },
      { defaultMode: 'acceptEdits' },
    );
    assert.match(
      result.detail,
      /top-level defaultMode, which has no effect — delete it/,
    );
  });

  it('reports the four-rule deny list consumers carry today', async () => {
    const result = await shared({
      allow: ['Bash'],
      deny: CONSUMER_FOUR_RULE_DENY,
    });
    assert.match(result.detail, /no deny rule stops/);
    assert.ok(result.detail.includes('"git push --force"'));
  });

  it("reports this repository's own settings clean", async () => {
    const result = await run({
      'settings.json': fs.readFileSync(
        path.join(REPO_ROOT, '.claude', 'settings.json'),
        'utf8',
      ),
    });
    assert.equal(
      result.detail,
      'no allow rule skips auto mode review and every destructive sample command is denied',
    );
  });

  it('names a deny rule that stops a command delivery runs', async () => {
    const blocking = await shared({
      allow: [],
      deny: [...REPO_DENY, 'Bash(git push --force*)'],
    });
    assert.match(
      blocking.detail,
      /a deny rule stops "git push --force-with-lease"/,
    );
  });

  it('counts local allow rules without quoting them', async () => {
    const result = await run({
      'settings.json': settingsJson({ allow: [], deny: REPO_DENY }),
      'settings.local.json': settingsJson({
        allow: ['Bash(gh *)', 'Bash(infisical run *)'],
      }),
    });
    assert.match(
      result.detail,
      /settings\.local\.json has 2 allow rule\(s\) that skip/,
    );
    assert.ok(!result.detail.includes('infisical'));
    assert.ok(!result.detail.includes('Bash(gh'));
  });

  it('reports nothing to check without a settings file', async () => {
    assert.deepEqual(await run(), {
      ok: true,
      detail: 'no Claude Code settings file found; nothing to check',
    });
  });

  it('names a malformed settings file instead of throwing', async () => {
    const result = await run({ 'settings.json': '{ not json' });
    assert.deepEqual(result, {
      ok: true,
      detail: '.claude/settings.json is not valid JSON',
    });
  });
});

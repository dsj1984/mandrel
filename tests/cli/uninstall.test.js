/**
 * Unit tests for lib/cli/uninstall.js — the `mandrel uninstall` subcommand.
 *
 * Strategy: stand up a tmp project tree holding what an install — current or
 * long retired — leaves behind, one target at a time (the real install steps
 * are uninstall-round-trip.test.js), run `runUninstall` against that root with a captured
 * write/exit, and assert the reversal undoes the install while preserving
 * any pre-existing user content. The filesystem is a throwaway tmp dir
 * (created in beforeEach, removed in afterEach) — no network, no shared
 * state — so this is a unit test of the reversal logic per
 * testing-standards.md.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  SYSTEM_PROMPT_IMPORT,
  SYSTEM_PROMPT_READ_DIRECTIVE,
} from '../../.agents/scripts/lib/bootstrap/agents-md-fold.js';
import {
  hashFile,
  LEDGER_RELATIVE_PATH,
  LEDGER_SCHEMA_VERSION,
} from '../../.agents/scripts/lib/bootstrap/install-ledger.js';
import { ensureIssueForms } from '../../.agents/scripts/lib/bootstrap/issue-forms-template.js';
import { buildMutationManifest } from '../../.agents/scripts/lib/bootstrap/manifest.js';
import {
  GITIGNORE_BLOCKS,
  PREPARE_COMMAND,
  RETIRED_GITIGNORE_BLOCKS,
  SEEDED_NPM_SCRIPTS,
  SYNC_AGENTS_COMMAND,
  SYNC_COMMAND,
} from '../../.agents/scripts/lib/bootstrap/project-bootstrap.js';
import {
  DOWNSTREAM_PRE_COMMIT,
  PRE_COMMIT_MARKER,
  QUALITY_NPM_SCRIPTS,
  RETIRED_NPM_SCRIPTS,
} from '../../.agents/scripts/lib/bootstrap/quality-bootstrap.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import uninstall, { runUninstall } from '../../lib/cli/uninstall.js';
import { UNDO_STEPS } from '../../lib/cli/uninstall-steps.js';
import {
  SYSTEM_PROMPT_BLOCK,
  SYSTEM_PROMPT_ENTRY_DOC,
} from '../helpers/system-prompt-doc.js';

/** The unguarded `prepare` installs before 2.79.0 wrote, as it is on disk. */
const LEGACY_PREPARE_COMMAND =
  'node .agents/scripts/sync-claude-commands.js && node .agents/scripts/sync-claude-agents.js';

let tmpRoot;

const ledgerPath = (root) => path.join(root, LEDGER_RELATIVE_PATH);

function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function reversibleEntries() {
  return [
    {
      phaseGroup: 'ide-wiring',
      target: 'CLAUDE.md',
      action: 'merge',
      reversible: true,
    },
    {
      phaseGroup: 'ide-wiring',
      target: '.claude/settings.json',
      action: 'merge',
      reversible: true,
    },
    {
      phaseGroup: 'ide-wiring',
      target: '.claude/plugins/mandrel',
      action: 'run',
      reversible: true,
    },
    {
      phaseGroup: 'ide-wiring',
      target: '.gitignore',
      action: 'merge',
      reversible: true,
    },
    {
      phaseGroup: 'repo-config',
      target: 'package.json',
      action: 'merge',
      reversible: true,
    },
    {
      phaseGroup: 'repo-config',
      target: '.agentrc.json',
      action: 'create',
      reversible: true,
      // Schema v2: the live `agentrc` phase outcome. A fresh
      // install seeds the file from the starter → `seeded`, which is the only
      // outcome that authorizes deletion on uninstall.
      executedAction: 'seeded',
    },
    {
      phaseGroup: 'quality-gates',
      target: '.husky/pre-commit',
      action: 'configure',
      reversible: true,
    },
  ];
}

function githubEntries() {
  return [
    {
      phaseGroup: 'github-admin',
      target: 'acme/widgets labels',
      action: 'create',
      reversible: false,
    },
    {
      phaseGroup: 'github-admin',
      target: 'acme/widgets branch protection',
      action: 'configure',
      reversible: false,
    },
  ];
}

/** A ledger entry proving the install wrote the `.agentrc.json` on disk. */
function seededAgentrcEntry(root) {
  return {
    target: '.agentrc.json',
    reversible: true,
    executedAction: 'seeded',
    installedHash: hashFile(path.join(root, '.agentrc.json')),
  };
}

function writeLedger(
  root,
  { entries, schemaVersion = LEDGER_SCHEMA_VERSION } = {},
) {
  writeJson(ledgerPath(root), {
    schemaVersion,
    appliedAt: '2026-06-03T00:00:00.000Z',
    repo: 'acme/widgets',
    approvedGroups: [
      'ide-wiring',
      'repo-config',
      'quality-gates',
      'github-admin',
    ],
    entries: entries ?? [...reversibleEntries(), ...githubEntries()],
  });
}

function seedFreshInstall(root) {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'CLAUDE.md'),
    SYSTEM_PROMPT_ENTRY_DOC,
    'utf8',
  );
  writeJson(path.join(root, '.claude', 'settings.json'), {
    extraKnownMarketplaces: {
      mandrel: { source: { source: 'directory', path: './.claude' } },
    },
    enabledPlugins: { 'mandrel@mandrel': true },
    hooks: {
      UserPromptSubmit: [
        { hooks: [{ type: 'command', command: SYNC_COMMAND }] },
      ],
    },
  });
  const cmdDir = path.join(root, '.claude', 'plugins', 'mandrel', 'commands');
  fs.mkdirSync(cmdDir, { recursive: true });
  fs.writeFileSync(
    path.join(cmdDir, 'epic-deliver.md'),
    '# generated\n',
    'utf8',
  );
  fs.writeFileSync(path.join(cmdDir, 'doctor.md'), '# generated\n', 'utf8');
  fs.mkdirSync(path.join(root, '.claude', '.claude-plugin'), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(root, '.claude', '.claude-plugin', 'marketplace.json'),
    '{}\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(root, '.gitignore'),
    `${GITIGNORE_BLOCKS.commands.block}${GITIGNORE_BLOCKS.mcp.block}`,
    'utf8',
  );
  writeJson(path.join(root, 'package.json'), {
    name: 'fresh',
    version: '0.0.0',
    type: 'module',
    scripts: {
      'sync:commands': SYNC_COMMAND,
      prepare: SYNC_COMMAND,
      bootstrap: SEEDED_NPM_SCRIPTS.bootstrap,
      ...QUALITY_NPM_SCRIPTS,
    },
  });
  writeJson(path.join(root, '.agentrc.json'), {
    $schema: './.agents/schemas/agentrc.schema.json',
    github: { owner: 'acme', repo: 'widgets' },
  });
  fs.mkdirSync(path.join(root, '.husky'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.husky', 'pre-commit'),
    DOWNSTREAM_PRE_COMMIT,
    'utf8',
  );
  const others = reversibleEntries().filter(
    ({ target }) => target !== '.agentrc.json',
  );
  writeLedger(root, {
    entries: [...others, seededAgentrcEntry(root), ...githubEntries()],
  });
}

function makeCapture() {
  const lines = [];
  let exitCode = null;
  return {
    lines,
    get text() {
      return lines.join('');
    },
    get exitCode() {
      return exitCode;
    },
    write: (s) => lines.push(s),
    exit: (code) => {
      exitCode = code;
    },
  };
}

beforeEach(() => {
  tmpRoot = makeTempDir('uninstall-');
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('uninstall module exports', () => {
  it('exports runUninstall as a named export', () => {
    assert.equal(typeof runUninstall, 'function');
  });

  it('exports a default function for bin/mandrel.js dispatch', () => {
    assert.equal(typeof uninstall, 'function');
  });
});

describe('runUninstall — fresh install (AC2)', () => {
  it('removes npm scripts, pre-commit hook, CLAUDE.md import, and slash commands', () => {
    seedFreshInstall(tmpRoot);
    const cap = makeCapture();

    const result = runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
    });

    assert.equal(cap.exitCode, 0);
    assert.equal(result.failedCount, 0);

    assert.equal(fs.existsSync(path.join(tmpRoot, 'CLAUDE.md')), false);
    assert.equal(
      fs.existsSync(path.join(tmpRoot, '.claude', 'plugins', 'mandrel')),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(tmpRoot, '.claude', '.claude-plugin')),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(tmpRoot, '.claude', 'settings.json')),
      false,
    );
    assert.equal(
      fs.existsSync(path.join(tmpRoot, '.husky', 'pre-commit')),
      false,
    );
    const pkg = readJson(path.join(tmpRoot, 'package.json'));
    assert.equal(pkg.scripts, undefined);
    assert.equal(pkg.name, 'fresh');
    assert.equal(fs.existsSync(path.join(tmpRoot, '.agentrc.json')), false);
    assert.equal(fs.existsSync(ledgerPath(tmpRoot)), false);
  });

  it('is idempotent — a second run finds nothing left', () => {
    seedFreshInstall(tmpRoot);
    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });
    assert.equal(cap.exitCode, 0);
    assert.match(cap.text, /Nothing left to uninstall/);
  });
});

describe('runUninstall — preserves pre-existing content (AC3)', () => {
  it('keeps an operator CLAUDE.md, strips only the framework import block', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    const operatorClaude = `# My Project Guide\n\nProject-specific notes the operator wrote.\n\n${SYSTEM_PROMPT_BLOCK}`;
    fs.writeFileSync(path.join(tmpRoot, 'CLAUDE.md'), operatorClaude, 'utf8');
    writeLedger(tmpRoot, {
      entries: [{ target: 'CLAUDE.md', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    const after = fs.readFileSync(path.join(tmpRoot, 'CLAUDE.md'), 'utf8');
    assert.match(after, /My Project Guide/);
    assert.match(after, /Project-specific notes/);
    assert.equal(after.includes(SYSTEM_PROMPT_IMPORT), false);
  });

  it('keeps an operator settings hook, removes only the sync hook', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    writeJson(path.join(tmpRoot, '.claude', 'settings.json'), {
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'echo operator-hook' }] },
          { hooks: [{ type: 'command', command: SYNC_COMMAND }] },
        ],
      },
    });
    writeLedger(tmpRoot, {
      entries: [{ target: '.claude/settings.json', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    const settings = readJson(path.join(tmpRoot, '.claude', 'settings.json'));
    const cmds = settings.hooks.UserPromptSubmit.flatMap((g) =>
      g.hooks.map((h) => h.command),
    );
    assert.deepEqual(cmds, ['echo operator-hook']);
  });

  it('strips the sync hook from a group it shares with an operator hook', () => {
    const operatorHook = { type: 'command', command: 'echo operator-hook' };
    const settingsFile = path.join(tmpRoot, '.claude', 'settings.json');
    writeJson(settingsFile, {
      hooks: {
        UserPromptSubmit: [
          {
            matcher: '',
            hooks: [operatorHook, { type: 'command', command: SYNC_COMMAND }],
          },
          { matcher: 'idle', hooks: [] },
        ],
      },
    });
    writeLedger(tmpRoot, {
      entries: [{ target: '.claude/settings.json', reversible: true }],
    });
    const cap = makeCapture();

    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });

    assert.deepEqual(readJson(settingsFile), {
      hooks: {
        UserPromptSubmit: [
          { matcher: '', hooks: [operatorHook] },
          { matcher: 'idle', hooks: [] },
        ],
      },
    });
    assert.match(cap.text, /reverted \.claude\/settings\.json\s+the sync hook/);
  });

  it('leaves operator hook groups with no hooks untouched when no sync hook is present', () => {
    const operatorSettings = {
      hooks: {
        UserPromptSubmit: [{ matcher: 'a', hooks: [] }, { matcher: 'b' }],
      },
    };
    const settingsFile = path.join(tmpRoot, '.claude', 'settings.json');
    writeJson(settingsFile, operatorSettings);
    writeLedger(tmpRoot, {
      entries: [{ target: '.claude/settings.json', reversible: true }],
    });
    const cap = makeCapture();

    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });

    assert.deepEqual(readJson(settingsFile), operatorSettings);
    assert.doesNotMatch(cap.text, /settings\.json/);
  });

  it('keeps operator package.json scripts and an overridden framework key', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    writeJson(path.join(tmpRoot, 'package.json'), {
      name: 'operator-app',
      scripts: {
        test: 'vitest',
        bootstrap: 'echo my-own-bootstrap', // operator overrode the key
        'sync:commands': SYNC_COMMAND, // framework value → removable
        prepare: `husky && ${SYNC_COMMAND}`, // appended fragment → strip only fragment
      },
    });
    writeLedger(tmpRoot, {
      entries: [{ target: 'package.json', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    const pkg = readJson(path.join(tmpRoot, 'package.json'));
    assert.equal(pkg.scripts.test, 'vitest');
    assert.equal(pkg.scripts.bootstrap, 'echo my-own-bootstrap');
    assert.equal(pkg.scripts['sync:commands'], undefined);
    assert.equal(pkg.scripts.prepare, 'husky');
  });

  it('keeps an operator .gitignore line while removing framework entries', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, '.gitignore'),
      `node_modules/\ndist/\n${GITIGNORE_BLOCKS.commands.block}${GITIGNORE_BLOCKS.mcp.block}`,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.gitignore', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    const gi = fs.readFileSync(path.join(tmpRoot, '.gitignore'), 'utf8');
    assert.match(gi, /node_modules\//);
    assert.match(gi, /dist\//);
    assert.equal(gi.includes('.claude/commands/'), false);
    assert.equal(gi.includes('.mcp.json'), false);
  });

  it('leaves a custom pre-commit hook in place, stripping only the quality line', () => {
    fs.mkdirSync(path.join(tmpRoot, '.husky'), { recursive: true });
    const custom = `#!/bin/sh\nnpm run my-custom-check\n${PRE_COMMIT_MARKER}\n`;
    fs.writeFileSync(
      path.join(tmpRoot, '.husky', 'pre-commit'),
      custom,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.husky/pre-commit', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    const hook = fs.readFileSync(
      path.join(tmpRoot, '.husky', 'pre-commit'),
      'utf8',
    );
    assert.match(hook, /my-custom-check/);
    assert.equal(hook.includes(PRE_COMMIT_MARKER), false);
  });
});

describe('runUninstall — heading-only and comment-only operator content (Story #3541)', () => {
  it('preserves a CLAUDE.md whose only non-framework content is markdown headings', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    const operatorHeadings = `# My Project\n\n## Architecture\n\n### Subsection\n\n${SYSTEM_PROMPT_BLOCK}`;
    fs.writeFileSync(path.join(tmpRoot, 'CLAUDE.md'), operatorHeadings, 'utf8');
    writeLedger(tmpRoot, {
      entries: [{ target: 'CLAUDE.md', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    assert.equal(
      fs.existsSync(path.join(tmpRoot, 'CLAUDE.md')),
      true,
      'CLAUDE.md was wrongly deleted when operator content was heading-only',
    );
    const after = fs.readFileSync(path.join(tmpRoot, 'CLAUDE.md'), 'utf8');
    assert.match(after, /# My Project/, 'top-level heading must survive');
    assert.match(after, /## Architecture/, 'second heading must survive');
    assert.equal(
      after.includes(SYSTEM_PROMPT_IMPORT),
      false,
      'framework import must be stripped',
    );
  });

  it('removes a CLAUDE.md that is byte-identical to the install-authored template', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'CLAUDE.md'),
      SYSTEM_PROMPT_ENTRY_DOC,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: 'CLAUDE.md', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    assert.equal(
      fs.existsSync(path.join(tmpRoot, 'CLAUDE.md')),
      false,
      'install-created CLAUDE.md must be removed',
    );
  });

  it('preserves a pre-commit hook whose only non-framework lines are shebang/comments', () => {
    fs.mkdirSync(path.join(tmpRoot, '.husky'), { recursive: true });
    const operatorHook = `#!/bin/sh\n# My project pre-commit notes\n${PRE_COMMIT_MARKER}\n`;
    fs.writeFileSync(
      path.join(tmpRoot, '.husky', 'pre-commit'),
      operatorHook,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.husky/pre-commit', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    assert.equal(
      fs.existsSync(path.join(tmpRoot, '.husky', 'pre-commit')),
      true,
      'pre-commit was wrongly deleted when operator content was shebang/comment-only',
    );
    const hook = fs.readFileSync(
      path.join(tmpRoot, '.husky', 'pre-commit'),
      'utf8',
    );
    assert.match(hook, /#!/, 'shebang must survive');
    assert.match(hook, /My project pre-commit notes/, 'comment must survive');
    assert.equal(
      hook.includes(PRE_COMMIT_MARKER),
      false,
      'quality-preview line must be stripped',
    );
  });

  it('removes a pre-commit hook that is byte-identical to the install-authored template', () => {
    fs.mkdirSync(path.join(tmpRoot, '.husky'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, '.husky', 'pre-commit'),
      DOWNSTREAM_PRE_COMMIT,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.husky/pre-commit', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    assert.equal(
      fs.existsSync(path.join(tmpRoot, '.husky', 'pre-commit')),
      false,
      'install-created pre-commit hook must be removed',
    );
  });
});

describe('runUninstall — .mcp.json gitignore retention (Story #3542)', () => {
  it('retains the .mcp.json ignore entry when a real .mcp.json is present', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, '.gitignore'),
      `node_modules/\n${GITIGNORE_BLOCKS.commands.block}${GITIGNORE_BLOCKS.mcp.block}`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRoot, '.mcp.json'),
      '{"mcpServers":{}}',
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.gitignore', reversible: true }],
    });

    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });

    const gi = fs.readFileSync(path.join(tmpRoot, '.gitignore'), 'utf8');
    assert.equal(
      gi.includes('.claude/commands/'),
      false,
      'commands entry must be stripped',
    );
    assert.match(gi, /\.mcp\.json/, '.mcp.json entry must be retained');
    assert.equal(cap.exitCode, 0);
  });

  it('reports the retention reason in the outcome detail', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, '.gitignore'),
      `${GITIGNORE_BLOCKS.commands.block}${GITIGNORE_BLOCKS.mcp.block}`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRoot, '.mcp.json'),
      '{"mcpServers":{}}',
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.gitignore', reversible: true }],
    });

    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });

    assert.match(
      cap.text,
      /\.mcp\.json/,
      'output must mention .mcp.json retention',
    );
    assert.equal(cap.exitCode, 0);
  });

  it('removes the .mcp.json ignore entry when no .mcp.json exists', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, '.gitignore'),
      `node_modules/\n${GITIGNORE_BLOCKS.commands.block}${GITIGNORE_BLOCKS.mcp.block}`,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.gitignore', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    const gi = fs.readFileSync(path.join(tmpRoot, '.gitignore'), 'utf8');
    assert.equal(
      gi.includes('.claude/commands/'),
      false,
      'commands entry must be stripped',
    );
    assert.equal(
      gi.includes('.mcp.json'),
      false,
      '.mcp.json entry must be stripped when no file exists',
    );
    assert.match(gi, /node_modules\//, 'operator content must survive');
  });
});

describe('runUninstall — .agentrc.json reversal (Story #3543)', () => {
  it('removes an .agentrc.json unchanged since the install created it', () => {
    writeJson(path.join(tmpRoot, '.agentrc.json'), {
      $schema: './.agents/schemas/agentrc.schema.json',
      github: { owner: 'acme', repo: 'widgets' },
    });
    writeLedger(tmpRoot, { entries: [seededAgentrcEntry(tmpRoot)] });

    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });

    assert.equal(cap.exitCode, 0);
    assert.equal(fs.existsSync(path.join(tmpRoot, '.agentrc.json')), false);
    assert.match(cap.text, /reverted \.agentrc\.json/);
  });

  it('says nothing about an .agentrc.json that is not there', () => {
    writeLedger(tmpRoot, {
      entries: [{ target: '.agentrc.json', reversible: true }],
    });

    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });

    assert.equal(cap.exitCode, 0);
    assert.doesNotMatch(cap.text, /agentrc/);
  });
});

// The bootstrap records the live `agentrc` phase outcome in the ledger as
// `executedAction` (schema v2). `seeded` means the install authored the file
// from the starter; `already-present` means an operator-authored file was left
// untouched. Uninstall must delete ONLY the `seeded` case, and only while the
// file still has the recorded hash.

describe('runUninstall — preserves a pre-existing .agentrc.json (Story #3895)', () => {
  it('does NOT delete an .agentrc.json the install did not create (executedAction=already-present)', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    const handAuthored = {
      $schema: './.agents/schemas/agentrc.schema.json',
      github: { owner: 'operator', repo: 'their-repo' },
      delivery: { deliverRunner: { concurrencyCap: 1 } }, // operator-specific tuning
    };
    writeJson(path.join(tmpRoot, '.agentrc.json'), handAuthored);
    writeLedger(tmpRoot, {
      entries: [
        {
          target: '.agentrc.json',
          reversible: true,
          executedAction: 'already-present',
        },
      ],
    });

    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });

    assert.equal(cap.exitCode, 0);
    assert.equal(
      fs.existsSync(path.join(tmpRoot, '.agentrc.json')),
      true,
      'pre-existing .agentrc.json must NOT be deleted on uninstall',
    );
    assert.deepEqual(
      readJson(path.join(tmpRoot, '.agentrc.json')),
      handAuthored,
      'pre-existing .agentrc.json content must be untouched',
    );
    assert.match(cap.text, /kept\s+\.agentrc\.json.*delete it yourself/);
  });

  it('keeps a seeded file edited since, or whose ledger records no hash', () => {
    const file = path.join(tmpRoot, '.agentrc.json');
    writeJson(file, { github: { owner: 'acme' } });
    const entry = seededAgentrcEntry(tmpRoot);
    const { installedHash: _hash, ...unhashed } = entry;
    writeJson(file, { github: { owner: 'mine' } });
    for (const [recorded, reason] of [
      [entry, /edited since the install/],
      [unhashed, /no install record/],
    ]) {
      writeLedger(tmpRoot, { entries: [recorded] });
      const cap = makeCapture();
      runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });
      assert.equal(cap.exitCode, 0);
      assert.deepEqual(readJson(file), { github: { owner: 'mine' } });
      assert.match(cap.text, reason);
    }
  });

  it('fails safe — preserves the file when the ledger carries no executedAction hint', () => {
    // Arrange: a v2 ledger written by this framework always carries the hint,
    // but if a malformed/legacy entry omits it, uninstall must not guess and
    // delete operator content. Absence of the hint → preserve.
    fs.mkdirSync(tmpRoot, { recursive: true });
    writeJson(path.join(tmpRoot, '.agentrc.json'), {
      $schema: './.agents/schemas/agentrc.schema.json',
      github: { owner: 'operator', repo: 'their-repo' },
    });
    writeLedger(tmpRoot, {
      entries: [{ target: '.agentrc.json', reversible: true }],
    });

    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });

    assert.equal(cap.exitCode, 0);
    assert.equal(
      fs.existsSync(path.join(tmpRoot, '.agentrc.json')),
      true,
      'no executedAction hint must fail safe and preserve the file',
    );
  });
});

describe('runUninstall — GitHub admin entries (AC4)', () => {
  it('surfaces github-admin entries as manual follow-ups, never acting on them', () => {
    seedFreshInstall(tmpRoot);
    const cap = makeCapture();

    const result = runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
      includeGithub: false,
    });

    // Two github-admin entries → two manual follow-ups.
    const manual = result.rows.filter((row) => row.kind === 'manual');
    assert.deepEqual(
      manual.map((row) => row.target),
      ['acme/widgets labels', 'acme/widgets branch protection'],
    );
    assert.match(cap.text, /--include-github acknowledges this/);
    // No remote action is taken regardless of the flag — the message only
    // changes acknowledgement wording.
  });

  it('annotates github-admin entries as acknowledged under --include-github', () => {
    seedFreshInstall(tmpRoot);
    const cap = makeCapture();

    runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
      includeGithub: true,
    });

    assert.match(cap.text, /acknowledged; reverse it by hand on GitHub/);
  });
});

describe('runUninstall — edge cases', () => {
  it('says nothing is left (exit 0) in a project Mandrel never touched', () => {
    const cap = makeCapture();
    const result = runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
    });
    assert.equal(cap.exitCode, 0);
    assert.deepEqual(result.rows, []);
    assert.match(cap.text, /Nothing left to uninstall/);
  });

  it('refuses an unsupported ledger schema version (exit 1)', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    writeLedger(tmpRoot, { entries: [], schemaVersion: 999 });
    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });
    assert.equal(cap.exitCode, 1);
    assert.match(cap.text, /schema v999 is not supported/);
  });

  it('retires the ledger of a project whose every target is gone', () => {
    writeLedger(tmpRoot, { entries: reversibleEntries() });
    const cap = makeCapture();
    const result = runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
    });
    assert.equal(cap.exitCode, 0);
    assert.deepEqual(
      result.rows.map((row) => row.target),
      ['.agents/.install-manifest.json'],
    );
    assert.equal(fs.existsSync(path.join(tmpRoot, '.agents')), false);
  });

  it('leaves files that carry no framework wiring untouched and unlisted', () => {
    fs.mkdirSync(path.join(tmpRoot, '.husky'), { recursive: true });
    const files = {
      'CLAUDE.md': '# Mine\n',
      '.gitignore': 'dist/\n',
      '.husky/pre-commit': 'npm test\n',
    };
    for (const [rel, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmpRoot, rel), body, 'utf8');
    }
    const settings = {
      hooks: {
        UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'mine' }] }],
      },
    };
    writeJson(path.join(tmpRoot, '.claude', 'settings.json'), settings);
    writeJson(path.join(tmpRoot, 'package.json'), {
      scripts: { test: 'node --test' },
    });
    const { rows } = runUninstall({
      projectRoot: tmpRoot,
      write: () => {},
      exit: () => {},
    });
    assert.deepEqual(rows, []);
    for (const [rel, body] of Object.entries(files)) {
      assert.equal(fs.readFileSync(path.join(tmpRoot, rel), 'utf8'), body);
    }
    assert.deepEqual(
      readJson(path.join(tmpRoot, '.claude', 'settings.json')),
      settings,
    );
  });

  it('errors (exit 1) on an unreadable/corrupt ledger', () => {
    fs.mkdirSync(path.join(tmpRoot, '.agents'), { recursive: true });
    fs.writeFileSync(ledgerPath(tmpRoot), '{ not valid json', 'utf8');
    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });
    assert.equal(cap.exitCode, 1);
    assert.match(cap.text, /unreadable/);
  });
});

describe('runUninstall — corrupt target file guard (Story #3544)', () => {
  it('yields a failed outcome (not an uncaught throw) when settings.json is invalid JSON', () => {
    fs.mkdirSync(path.join(tmpRoot, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, '.claude', 'settings.json'),
      '{ not valid json at all',
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.claude/settings.json', reversible: true }],
    });

    const cap = makeCapture();
    let result;
    assert.doesNotThrow(() => {
      result = runUninstall({
        projectRoot: tmpRoot,
        write: cap.write,
        exit: cap.exit,
      });
    });

    assert.equal(cap.exitCode, 1);
    assert.match(cap.text, /failed\s+\S+\s+could not be undone/);
    assert.equal(result.failedCount, 1);
  });

  it('yields a failed outcome (not an uncaught throw) when package.json is invalid JSON', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, 'package.json'),
      '{ broken json',
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: 'package.json', reversible: true }],
    });

    const cap = makeCapture();
    let result;
    assert.doesNotThrow(() => {
      result = runUninstall({
        projectRoot: tmpRoot,
        write: cap.write,
        exit: cap.exit,
      });
    });

    assert.equal(cap.exitCode, 1);
    assert.match(cap.text, /failed\s+\S+\s+could not be undone/);
    assert.equal(result.failedCount, 1);
  });

  it('continues reverting other targets after a corrupt file (AC3 — one bad file does not abort)', () => {
    fs.mkdirSync(path.join(tmpRoot, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, '.claude', 'settings.json'),
      '{ not valid json',
      'utf8',
    );
    fs.writeFileSync(
      path.join(tmpRoot, 'CLAUDE.md'),
      SYSTEM_PROMPT_ENTRY_DOC,
      'utf8',
    );
    writeJson(path.join(tmpRoot, '.agentrc.json'), {
      $schema: './.agents/schemas/agentrc.schema.json',
    });
    writeLedger(tmpRoot, {
      entries: [
        { target: '.claude/settings.json', reversible: true },
        { target: 'CLAUDE.md', reversible: true },
        seededAgentrcEntry(tmpRoot),
      ],
    });

    const cap = makeCapture();
    runUninstall({ projectRoot: tmpRoot, write: cap.write, exit: cap.exit });

    assert.equal(cap.exitCode, 1);
    assert.equal(
      fs.existsSync(path.join(tmpRoot, 'CLAUDE.md')),
      false,
      'CLAUDE.md must be reverted even though settings.json was corrupt',
    );
    assert.equal(
      fs.existsSync(path.join(tmpRoot, '.agentrc.json')),
      false,
      '.agentrc.json must be reverted even though settings.json was corrupt',
    );
    assert.match(cap.text, /1 item\(s\) could not be undone/);
  });

  it('leaves the install ledger intact when a target is skipped due to parse error (AC4 — resume possible)', () => {
    fs.mkdirSync(path.join(tmpRoot, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, '.claude', 'settings.json'),
      '{ corrupt',
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.claude/settings.json', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    assert.equal(
      fs.existsSync(ledgerPath(tmpRoot)),
      true,
      'install ledger must be retained when a target was skipped due to parse error',
    );
  });
});

describe('runUninstall — guarded prepare and .claude/agents/ ignore (Story #5581)', () => {
  for (const [label, prepare] of [
    ['guarded', PREPARE_COMMAND],
    ['legacy bare', LEGACY_PREPARE_COMMAND],
  ]) {
    it(`strips the ${label} bootstrap prepare`, () => {
      writeJson(path.join(tmpRoot, 'package.json'), {
        name: 'host',
        scripts: { prepare, build: 'tsc' },
      });
      writeLedger(tmpRoot, {
        entries: [{ target: 'package.json', reversible: true }],
      });
      runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });
      const pkg = readJson(path.join(tmpRoot, 'package.json'));
      assert.equal(pkg.scripts.prepare, undefined);
      assert.equal(pkg.scripts.build, 'tsc');
    });
  }

  it('removes the .claude/agents/ ignore entry with the other framework blocks', () => {
    fs.writeFileSync(
      path.join(tmpRoot, '.gitignore'),
      `node_modules/\n${GITIGNORE_BLOCKS.commands.block}${GITIGNORE_BLOCKS.agents.block}`,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: '.gitignore', reversible: true }],
    });
    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });
    const gi = fs.readFileSync(path.join(tmpRoot, '.gitignore'), 'utf8');
    assert.equal(gi.includes('.claude/agents/'), false);
    assert.ok(gi.includes('node_modules/'));
  });
});

describe('revertPackageJson — prepare-removal reporting (Story #3545)', () => {
  it('deletes the prepare key when stripping the fragment leaves an empty string', () => {
    // `prepare` is exactly ` && <sync>` — after strip + trim the value is "".
    fs.mkdirSync(tmpRoot, { recursive: true });
    writeJson(path.join(tmpRoot, 'package.json'), {
      name: 'empty-prepare',
      scripts: {
        prepare: ` && ${SYNC_COMMAND}`,
      },
    });
    writeLedger(tmpRoot, {
      entries: [{ target: 'package.json', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    const pkg = readJson(path.join(tmpRoot, 'package.json'));
    assert.equal(
      pkg.scripts?.prepare,
      undefined,
      'prepare must be deleted when stripping leaves an empty string',
    );
  });

  it('does not report prepare as removed when the sync fragment is absent', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    writeJson(path.join(tmpRoot, 'package.json'), {
      name: 'no-sync-prepare',
      scripts: {
        prepare: 'husky',
        'sync:commands': SYNC_COMMAND, // framework script → removed
      },
    });
    writeLedger(tmpRoot, {
      entries: [{ target: 'package.json', reversible: true }],
    });

    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });

    const pkg = readJson(path.join(tmpRoot, 'package.json'));
    assert.equal(
      pkg.scripts.prepare,
      'husky',
      'prepare must survive when it contains no sync fragment',
    );
    assert.equal(pkg.scripts['sync:commands'], undefined);
  });
});

describe('runUninstall — --dry-run', () => {
  it('exits 0 in dry-run mode', () => {
    seedFreshInstall(tmpRoot);
    const cap = makeCapture();
    runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
      dryRun: true,
    });
    assert.equal(cap.exitCode, 0);
  });

  it('does NOT write any files in dry-run mode (CLAUDE.md survives)', () => {
    seedFreshInstall(tmpRoot);
    const originalClaude = fs.readFileSync(
      path.join(tmpRoot, 'CLAUDE.md'),
      'utf8',
    );
    const cap = makeCapture();
    runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
      dryRun: true,
    });
    const afterClaude = fs.readFileSync(
      path.join(tmpRoot, 'CLAUDE.md'),
      'utf8',
    );
    assert.equal(
      afterClaude,
      originalClaude,
      'CLAUDE.md must not change in dry-run',
    );
  });

  it('does NOT remove the install ledger in dry-run mode', () => {
    seedFreshInstall(tmpRoot);
    const lp = ledgerPath(tmpRoot);
    assert.ok(fs.existsSync(lp), 'ledger must exist before dry-run');
    const cap = makeCapture();
    runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
      dryRun: true,
    });
    assert.ok(fs.existsSync(lp), 'ledger must still exist after dry-run');
  });

  it('prints the planned reversal targets to output', () => {
    seedFreshInstall(tmpRoot);
    const cap = makeCapture();
    runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
      dryRun: true,
    });
    assert.match(cap.text, /dry run/i);
    assert.match(cap.text, /CLAUDE\.md/);
  });

  it('reports a file it could not undo and still exits 0', () => {
    fs.writeFileSync(path.join(tmpRoot, 'package.json'), '{ broken', 'utf8');
    const cap = makeCapture();
    const { failedCount } = runUninstall({
      projectRoot: tmpRoot,
      write: cap.write,
      exit: cap.exit,
      dryRun: true,
    });
    assert.equal(failedCount, 1);
    assert.equal(cap.exitCode, 0);
  });
});

describe('runUninstall — AGENTS.md wiring (Story #5410)', () => {
  const run = () =>
    runUninstall({ projectRoot: tmpRoot, write: () => {}, exit: () => {} });
  const agentsPath = () => path.join(tmpRoot, 'AGENTS.md');

  it('deletes an AGENTS.md byte-identical to the install template', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(agentsPath(), SYSTEM_PROMPT_ENTRY_DOC, 'utf8');
    writeLedger(tmpRoot, {
      entries: [{ target: 'AGENTS.md', reversible: true }],
    });
    run();
    assert.equal(fs.existsSync(agentsPath()), false);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'CLAUDE.md')), false);
  });

  it('keeps an operator AGENTS.md and strips only the import block', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      agentsPath(),
      `# Orientation\n\nNotes.\n\n${SYSTEM_PROMPT_BLOCK}`,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: 'AGENTS.md', reversible: true }],
    });
    run();
    const after = fs.readFileSync(agentsPath(), 'utf8');
    assert.match(after, /Orientation/);
    assert.equal(after.includes(SYSTEM_PROMPT_IMPORT), false);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'CLAUDE.md')), false);
  });

  it('a hand-edited block loses both the import and the Codex read directive', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      agentsPath(),
      `# Orientation\n\n## Mandrel\n\n${SYSTEM_PROMPT_IMPORT}\n\n${SYSTEM_PROMPT_READ_DIRECTIVE}\n\nNotes.\n`,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: 'AGENTS.md', reversible: true }],
    });
    run();
    const after = fs.readFileSync(agentsPath(), 'utf8');
    assert.match(after, /Notes\./);
    assert.equal(after.includes(SYSTEM_PROMPT_IMPORT), false);
    assert.equal(after.includes(SYSTEM_PROMPT_READ_DIRECTIVE), false);
  });

  it('removes the whole block an install before 2.84.0 wrote, heading included', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      agentsPath(),
      `# Orientation\n\nNotes.\n\n## System Prompt\n\n${SYSTEM_PROMPT_IMPORT}\n`,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: 'AGENTS.md', reversible: true }],
    });
    run();
    assert.equal(
      fs.readFileSync(agentsPath(), 'utf8'),
      '# Orientation\n\nNotes.\n',
    );
  });

  it('a legacy CLAUDE.md ledger entry reverts AGENTS.md once the migration folded CLAUDE.md away', () => {
    fs.mkdirSync(tmpRoot, { recursive: true });
    fs.writeFileSync(
      agentsPath(),
      `# Folded\n\n${SYSTEM_PROMPT_BLOCK}`,
      'utf8',
    );
    writeLedger(tmpRoot, {
      entries: [{ target: 'CLAUDE.md', reversible: true }],
    });
    run();
    assert.equal(
      fs.readFileSync(agentsPath(), 'utf8').includes(SYSTEM_PROMPT_IMPORT),
      false,
    );
    assert.equal(fs.existsSync(path.join(tmpRoot, 'CLAUDE.md')), false);
  });
});

/** Run in `tmpRoot` and return the exit code, rows and printed text. */
function uninstallHere(opts = {}) {
  const cap = makeCapture();
  const { rows, refused } = runUninstall({
    projectRoot: tmpRoot,
    write: cap.write,
    exit: cap.exit,
    ...opts,
  });
  return { code: cap.exitCode, rows, refused, text: cap.text };
}

function put(rel, body) {
  const file = path.join(tmpRoot, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, 'utf8');
}

const read = (rel) => fs.readFileSync(path.join(tmpRoot, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(tmpRoot, rel));
const rowFor = (rows, target) => rows.find((row) => row.target === target);

const GENERATED =
  '<!-- AUTO-GENERATED — do not edit. Source of truth: .agents/workflows/ -->\n';

/** What older versions installed: no longer in the manifest, still undone. */
const RETIRED_TARGETS = [
  'CLAUDE.md',
  '.claude/settings.json',
  '.claude/plugins/mandrel',
];

describe('every installed target has an undo step', () => {
  it('covers the manifest and the retired targets, and nothing else', () => {
    const installed = buildMutationManifest({
      withQuality: true,
      withIssueForms: true,
    })
      .filter((entry) => entry.reversible)
      .map((entry) => entry.target);
    assert.deepEqual(
      Object.keys(UNDO_STEPS).sort(),
      [...new Set([...installed, ...RETIRED_TARGETS])].sort(),
    );
  });

  it('undoes the ignore rules after every other file', () => {
    assert.equal(Object.keys(UNDO_STEPS).at(-1), '.gitignore');
  });
});

describe("Mandrel's own source repository", () => {
  it('is refused by package name, with nothing changed', () => {
    put('package.json', '{ "name": "mandrel" }');
    put('.claude/commands/x.md', GENERATED);
    for (const dryRun of [false, true]) {
      const { code, text, refused } = uninstallHere({ dryRun });
      assert.equal(code, 1);
      assert.equal(refused, true);
      assert.match(text, /own source repository/);
    }
    assert.ok(exists('.claude/commands/x.md'));
  });

  it('is refused by path while its package.json does not parse', () => {
    put('package.json', '{ <<<<<<<');
    put('.agents/instructions.md', 'product');
    assert.equal(uninstallHere({ packageRoot: tmpRoot }).code, 1);
    assert.ok(exists('.agents/instructions.md'));
  });
});

describe('the last line names the command that finishes the removal', () => {
  for (const [files, command] of [
    [['package-lock.json'], 'npm uninstall mandrel'],
    [['pnpm-lock.yaml'], 'pnpm remove mandrel'],
    [['pnpm-lock.yaml', 'pnpm-workspace.yaml'], 'pnpm remove -w mandrel'],
    [['yarn.lock'], 'yarn remove mandrel'],
    [['bun.lockb'], 'bun remove mandrel'],
    [['bun.lock'], 'bun remove mandrel'],
  ]) {
    it(`${files.join(' + ')} → ${command}`, () => {
      for (const file of files) put(file, '');
      const last = uninstallHere().text.trimEnd().split('\n').at(-1);
      assert.ok(last.includes(`\`${command}\``), last);
      assert.match(last, /install hook writes \.agents\/ back/);
    });
  }
});

describe('secrets keep their ignore rule', () => {
  const allBlocks = Object.values(GITIGNORE_BLOCKS)
    .map(({ block }) => block)
    .join('');

  for (const [file, key] of [
    ['.env', 'env'],
    ['.mcp.json', 'mcp'],
    ['packages/api/.env', 'env'],
  ]) {
    it(`keeps only that rule while ${file} exists`, () => {
      put('.gitignore', `dist/\n${allBlocks}`);
      put(file, 'secret');
      const { rows } = uninstallHere();
      assert.equal(read('.gitignore'), `dist/\n${GITIGNORE_BLOCKS[key].block}`);
      const name = path.basename(file);
      assert.match(
        rowFor(rows, `.gitignore (${name})`).detail,
        /can hold secrets/,
      );
      fs.rmSync(path.join(tmpRoot, file));
      uninstallHere();
      assert.equal(read('.gitignore'), 'dist/\n');
    });
  }

  it("leaves the operator's own rule for the same file", () => {
    put('.gitignore', `.env\n${GITIGNORE_BLOCKS.commands.block}`);
    uninstallHere();
    assert.equal(read('.gitignore'), '.env\n');
  });
});

describe('older installs', () => {
  it('drops ignore rules in the wording older versions used', () => {
    put(
      '.gitignore',
      `dist/\n${RETIRED_GITIGNORE_BLOCKS.map((b) => `\n${b}\n`).join('')}`,
    );
    uninstallHere();
    assert.equal(read('.gitignore'), 'dist/\n');
  });

  it('drops the retired quality:watch script only at its seeded value', () => {
    const [[name, seeded]] = Object.entries(RETIRED_NPM_SCRIPTS);
    writeJson(path.join(tmpRoot, 'package.json'), {
      scripts: { [name]: seeded, test: 'x' },
    });
    uninstallHere();
    assert.deepEqual(readJson(path.join(tmpRoot, 'package.json')), {
      scripts: { test: 'x' },
    });
    writeJson(path.join(tmpRoot, 'package.json'), { scripts: { [name]: 'x' } });
    assert.deepEqual(uninstallHere().rows, []);
  });

  it('strips an entry-doc block that predates the read directive', () => {
    const block = `## System Prompt\n\n${SYSTEM_PROMPT_IMPORT}\n`;
    put('AGENTS.md', `# Agent Protocols\n\n${block}`);
    put('CLAUDE.md', `# Mine\n\nNotes.\n\n${block}`);
    uninstallHere();
    assert.equal(exists('AGENTS.md'), false);
    assert.equal(read('CLAUDE.md'), '# Mine\n\nNotes.\n');
  });

  it('strips a block that opens the file, and a repeated import after it', () => {
    put(
      'AGENTS.md',
      `${SYSTEM_PROMPT_BLOCK}\nNotes.\n\n${SYSTEM_PROMPT_IMPORT}\n\nMore.\n`,
    );
    uninstallHere();
    assert.equal(read('AGENTS.md'), 'Notes.\n\nMore.\n');
  });

  it('lists a ledger target this version cannot undo, while it exists', () => {
    put('some/target', 'x');
    writeLedger(tmpRoot, {
      entries: [
        { target: 'some/target', reversible: true },
        { target: 'gone/target', reversible: true },
      ],
    });
    const { rows, text } = uninstallHere();
    assert.match(rowFor(rows, 'some/target').detail, /cannot undo it/);
    assert.equal(rowFor(rows, 'gone/target'), undefined);
    assert.doesNotMatch(text, /undefined/);
    assert.ok(exists('some/target'));
  });

  it('retires a ledger that carries no entries', () => {
    writeJson(ledgerPath(tmpRoot), { schemaVersion: LEDGER_SCHEMA_VERSION });
    assert.equal(uninstallHere().code, 0);
    assert.equal(exists('.agents'), false);
  });
});

describe('prepare keeps every operator step', () => {
  for (const [prepare, expected] of [
    [`husky && ${LEGACY_PREPARE_COMMAND}`, 'husky'],
    [`${SYNC_COMMAND} && husky && ${SYNC_AGENTS_COMMAND}`, 'husky'],
    [`husky && ${PREPARE_COMMAND}`, 'husky'],
    [`husky && ${SYNC_COMMAND} --quiet`, `husky && ${SYNC_COMMAND} --quiet`],
  ]) {
    it(prepare, () => {
      writeJson(path.join(tmpRoot, 'package.json'), { scripts: { prepare } });
      uninstallHere();
      const { scripts } = readJson(path.join(tmpRoot, 'package.json'));
      assert.equal(scripts.prepare, expected);
    });
  }
});

describe('the pre-commit hook', () => {
  it('keeps a command that shares the line with the quality preview', () => {
    put('.husky/pre-commit', `npm test && ${PRE_COMMIT_MARKER}\n`);
    uninstallHere();
    assert.equal(read('.husky/pre-commit'), 'npm test\n');
  });

  it('removes the pasted snippet with its comments, and an exit guard', () => {
    put(
      '.husky/pre-commit',
      `npm test\n${DOWNSTREAM_PRE_COMMIT}${PRE_COMMIT_MARKER} || exit 1\n`,
    );
    uninstallHere();
    assert.equal(read('.husky/pre-commit'), 'npm test\n');
  });

  for (const body of [
    `if [ -d .agents ]; then\n  ${PRE_COMMIT_MARKER}\nfi\n`,
    `${PRE_COMMIT_MARKER} | tee log\n`,
  ]) {
    it(`leaves a call inside a larger command to the operator: ${JSON.stringify(body.slice(0, 20))}`, () => {
      put('.husky/pre-commit', body);
      const { code, text } = uninstallHere();
      assert.equal(code, 1);
      assert.match(text, /remove that call by hand/);
      assert.equal(read('.husky/pre-commit'), body);
    });
  }
});

describe('file shapes', () => {
  it('leaves files that were empty before it, whatever their form', () => {
    const files = {
      '.claude/settings.json': '{}\n',
      '.gitignore': '',
      '.gitattributes': '\n',
      'AGENTS.md': '# Agent Protocols\n',
      '.husky/pre-commit': '',
      'package.json': '{}',
    };
    for (const [rel, body] of Object.entries(files)) put(rel, body);
    assert.deepEqual(uninstallHere().rows, []);
    for (const [rel, body] of Object.entries(files)) {
      assert.equal(read(rel), body);
    }
  });

  it('keeps CRLF line ends in a file it edits', () => {
    const crlf = (text) => text.replaceAll('\n', '\r\n');
    put('.gitignore', crlf(`dist/\n${GITIGNORE_BLOCKS.commands.block}`));
    put('AGENTS.md', crlf(`# Mine\n\n${SYSTEM_PROMPT_BLOCK}\nNotes.\n`));
    uninstallHere();
    assert.equal(read('.gitignore'), 'dist/\r\n');
    assert.equal(read('AGENTS.md'), '# Mine\r\n\r\nNotes.\r\n');
  });

  it('removes the folders it emptied, and only those', () => {
    put('.claude/commands/loops/x.md', GENERATED);
    put('.claude/keep.txt', 'mine');
    const { rows } = uninstallHere();
    assert.match(rowFor(rows, '.claude/commands').detail, /^1 Mandrel file$/);
    assert.deepEqual(fs.readdirSync(path.join(tmpRoot, '.claude')), [
      'keep.txt',
    ]);
  });

  it('lists the folders it never touches', () => {
    for (const dir of ['baselines', 'temp', '.worktrees']) put(`${dir}/x`, '');
    const { rows } = uninstallHere();
    assert.deepEqual(
      rows.map(({ kind, target }) => `${kind} ${target}`),
      ['kept baselines', 'kept temp', 'kept .worktrees'],
    );
  });
});

describe('links are never followed out of the project', () => {
  let outside;
  beforeEach(() => {
    outside = makeTempDir('uninstall-outside-');
  });

  const linkOut = (rel) => {
    fs.mkdirSync(path.dirname(path.join(tmpRoot, rel)), { recursive: true });
    fs.symlinkSync(outside, path.join(tmpRoot, rel), 'dir');
  };
  const putOutside = (name, body) =>
    fs.writeFileSync(path.join(outside, name), body, 'utf8');

  for (const rel of [
    '.claude/commands',
    '.claude/plugins/mandrel',
    '.agents',
  ]) {
    it(`keeps ${rel} when it is a link out`, () => {
      linkOut(rel);
      putOutside('x.md', GENERATED);
      putOutside(
        '.install-manifest.json',
        JSON.stringify({ schemaVersion: LEDGER_SCHEMA_VERSION, entries: [] }),
      );
      const { code, rows } = uninstallHere();
      assert.equal(code, 0);
      assert.match(rowFor(rows, rel).detail, /leads out of this project/);
      assert.deepEqual(fs.readdirSync(outside).sort(), [
        '.install-manifest.json',
        'x.md',
      ]);
    });
  }

  it('keeps a whole file of its own reached through such a link', () => {
    linkOut('.github/ISSUE_TEMPLATE');
    ensureIssueForms({ projectRoot: tmpRoot });
    const { code, rows } = uninstallHere();
    assert.equal(code, 0);
    const form = rowFor(rows, '.github/ISSUE_TEMPLATE/story.yml');
    assert.equal(form.kind, 'kept');
    assert.match(form.detail, /leads out of this project/);
    assert.deepEqual(fs.readdirSync(outside), ['story.yml']);
    assert.equal(exists('.github/workflows'), false);
  });

  it('fails when only applying the row would leave the project', () => {
    put('.claude/plugins/mandrel/x.md', GENERATED);
    linkOut('.claude/.claude-plugin');
    putOutside('marketplace.json', '{}');
    const { code, text } = uninstallHere();
    assert.equal(code, 1);
    assert.match(text, /\.claude-plugin is a link that leads out/);
    assert.deepEqual(fs.readdirSync(outside), ['marketplace.json']);
  });

  it('keeps a file it would edit through such a link, and its target', () => {
    const files = {
      'AGENTS.md': `# Shared\n\n${SYSTEM_PROMPT_BLOCK}`,
      '.gitignore': GITIGNORE_BLOCKS.commands.block,
      'package.json': JSON.stringify({
        scripts: { 'sync:commands': SYNC_COMMAND },
      }),
    };
    for (const [name, body] of Object.entries(files)) {
      putOutside(name, body);
      fs.symlinkSync(path.join(outside, name), path.join(tmpRoot, name));
    }
    const { code, rows } = uninstallHere();
    assert.equal(code, 0);
    for (const [name, body] of Object.entries(files)) {
      assert.equal(rowFor(rows, name).kind, 'kept');
      assert.match(rowFor(rows, name).detail, /leads out of this project/);
      assert.equal(fs.readFileSync(path.join(outside, name), 'utf8'), body);
    }
  });

  it('says nothing about a linked file that holds nothing of Mandrel', () => {
    putOutside('AGENTS.md', '# Shared\n');
    fs.symlinkSync(
      path.join(outside, 'AGENTS.md'),
      path.join(tmpRoot, 'AGENTS.md'),
    );
    const { code, rows } = uninstallHere();
    assert.equal(code, 0);
    assert.deepEqual(rows, []);
  });

  it("keeps a linked folder among the generated files as the project's", () => {
    linkOut('.claude/commands/shared');
    putOutside('x.md', GENERATED);
    const { rows } = uninstallHere();
    assert.equal(rowFor(rows, '.claude/commands/shared').kind, 'kept');
    assert.deepEqual(fs.readdirSync(outside), ['x.md']);
  });
});

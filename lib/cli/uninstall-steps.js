/**
 * How each thing Mandrel installs is undone. Every step reads only the disk
 * and returns rows: an item to revert carries the `apply` that reverts it, an
 * item to keep carries the reason. A dry run prints the same rows a real run
 * applies, so the two cannot disagree.
 *
 * @module cli/uninstall-steps
 */

import fs from 'node:fs';
import path from 'node:path';

import {
  SYSTEM_PROMPT_IMPORT,
  unwireEntryDoc,
} from '../../.agents/scripts/lib/bootstrap/agents-md-fold.js';
import {
  hasBaselineMergeDriverConfig,
  removeBaselineMergeDriverConfig,
  withoutBaselineMergeAttribute,
} from '../../.agents/scripts/lib/bootstrap/baseline-merge-driver.js';
import {
  hashFile,
  LEDGER_RELATIVE_PATH,
} from '../../.agents/scripts/lib/bootstrap/install-ledger.js';
import { ensureIssueForms } from '../../.agents/scripts/lib/bootstrap/issue-forms-template.js';
import {
  DOC_PLACEHOLDERS_TARGET,
  MERGE_DRIVER_CONFIG_TARGET,
} from '../../.agents/scripts/lib/bootstrap/manifest.js';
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
import { isGeneratedFile } from '../../.agents/scripts/lib/command-header.js';
import { listDocStubs } from '../../.agents/scripts/lib/onboard/scaffold-docs.js';
import {
  dirExists,
  toPosix,
  walkFiles,
} from '../../.agents/scripts/lib/util/paths.js';
import {
  GENERATED_DIRS,
  GENERATED_FILES,
  LOCAL_OVERRIDE_RE,
  LOCAL_ZONE_DIR,
  listFiles,
} from './sync.js';

const AGENTS_DIR = '.agents';

/**
 * @typedef {object} Row
 * @property {'reverted'|'kept'|'manual'|'failed'} kind
 * @property {string} target
 * @property {string} detail
 * @property {() => void} [apply]
 * @property {boolean} [last] - Held back while anything above it failed.
 */

/**
 * @typedef {object} StepContext
 * @property {string} root - Absolute project root.
 * @property {string} packageRoot - The Mandrel package this command runs from.
 * @property {object|null} ledger
 */

/** @returns {Row} */
const reverted = (target, detail, apply) => ({
  kind: 'reverted',
  target,
  detail,
  apply,
});

/** @returns {Row} */
export const kept = (target, detail) => ({ kind: 'kept', target, detail });

const LINKED_AWAY =
  'a link that leads out of this project; Mandrel does not follow it, so remove it by hand';

/** Does an existing path resolve outside the project? */
function leavesProject(root, abs) {
  const rel = path.relative(fs.realpathSync(root), fs.realpathSync(abs));
  return rel.split(path.sep)[0] === '..' || path.isAbsolute(rel);
}

/** Delete one file, then every folder that leaves empty. */
function deleteFile(root, rel) {
  const abs = path.join(root, rel);
  let dir = path.dirname(abs);
  if (leavesProject(root, dir)) {
    throw new Error(`${toPosix(path.dirname(rel))} is ${LINKED_AWAY}`);
  }
  fs.rmSync(abs, { force: true });
  while (dir !== root && removeIfEmpty(dir)) dir = path.dirname(dir);
}

function removeIfEmpty(dir) {
  try {
    fs.rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

/** Remove the empty folders under `dir`, then `dir` itself if it is one. */
function removeEmptyFolders(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) removeEmptyFolders(path.join(dir, entry.name));
  }
  removeIfEmpty(dir);
}

const REACHED_BY_LINK =
  'reached through a link that leads out of this project; Mandrel does not follow it, so take its part out by hand';

/** The row that deletes one whole file of Mandrel's. */
function revertFile(root, rel, detail) {
  const target = toPosix(rel);
  if (leavesProject(root, path.dirname(path.join(root, rel)))) {
    return kept(target, REACHED_BY_LINK);
  }
  return reverted(target, detail, () => deleteFile(root, rel));
}

/**
 * Rewrite one text file, or delete it once nothing is left in it. `edit` sees
 * LF line ends whatever the checkout uses.
 *
 * @param {string} root
 * @param {string} rel
 * @param {string | (() => string)} detail - Read after `edit` ran.
 * @param {(text: string) => string} edit
 * @returns {Row[]}
 */
function editFile(root, rel, detail, edit) {
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n') && !/[^\r]\n/.test(raw);
  const text = crlf ? raw.replaceAll('\r\n', '\n') : raw;
  const next = edit(text);
  if (next === text) return [];
  if (leavesProject(root, file)) return [kept(rel, REACHED_BY_LINK)];
  if (next.trim() === '') {
    return [revertFile(root, rel, 'held nothing but what Mandrel wrote')];
  }
  const body = crlf ? next.replaceAll('\n', '\r\n') : next;
  return [
    reverted(rel, typeof detail === 'string' ? detail : detail(), () =>
      fs.writeFileSync(file, body, 'utf8'),
    ),
  ];
}

/** Apply `mutate` to JSON text, keeping the indentation the file has now. */
function editJson(text, mutate) {
  const data = JSON.parse(text);
  if (!mutate(data)) return text;
  const indent = /^[ \t]+/m.exec(text)?.[0] ?? 2;
  return `${JSON.stringify(data, null, indent)}\n`;
}

/** Drop whole ` && ` parts of a shell command; untouched parts keep their text. */
function dropCommands(command, commands) {
  return command
    .split(' && ')
    .filter((part) => !commands.has(part.trim()))
    .join(' && ');
}

/** @returns {Row[]} */
function undoDocPlaceholders({ root }) {
  return listDocStubs(root).map(({ path: rel, edited }) =>
    edited
      ? kept(toPosix(rel), 'a placeholder you changed')
      : revertFile(root, rel, 'an untouched `mandrel init` placeholder'),
  );
}

/** @param {'story'|'conformance-workflow'} type */
function undoIssueForm(type) {
  return ({ root }) => {
    const { forms } = ensureIssueForms({ projectRoot: root, write: false });
    const form = forms.find((f) => f.type === type);
    const rel = path.relative(root, form.path);
    if (form.action === 'created') return [];
    if (form.action === 'custom-skip') {
      return [kept(toPosix(rel), 'differs from what Mandrel generates')];
    }
    return [revertFile(root, rel, 'unchanged since Mandrel generated it')];
  };
}

/** A real file, not a link: Mandrel writes no links. */
const isPlainFile = (abs) =>
  fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Split a generated folder into Mandrel's own files and the operator's.
 *
 * @returns {{ generated: string[], own: string[] }} project-relative paths.
 */
function splitGenerated(root, dir) {
  const generated = [];
  const own = [];
  for (const abs of walkFiles(path.join(root, dir))) {
    const mine =
      isPlainFile(abs) && isGeneratedFile(fs.readFileSync(abs, 'utf8'));
    (mine ? generated : own).push(path.relative(root, abs));
  }
  return { generated, own };
}

const NOT_GENERATED = "has no Mandrel marker, so it is the project's own";

const countFiles = (files) =>
  `${files.length} Mandrel file${files.length === 1 ? '' : 's'}`;

function undoGeneratedFolder(dir) {
  return ({ root }) => {
    const abs = path.join(root, dir);
    if (!dirExists(abs)) return [];
    if (leavesProject(root, abs)) return [kept(dir, LINKED_AWAY)];
    const { generated, own } = splitGenerated(root, dir);
    const rows = own.map((rel) => kept(toPosix(rel), NOT_GENERATED));
    if (generated.length === 0) return rows;
    const apply = () => {
      for (const rel of generated) deleteFile(root, rel);
    };
    return [reverted(dir, countFiles(generated), apply), ...rows];
  };
}

/** The whole tree is Mandrel's: the folder carries its name. */
function undoPluginTree({ root }) {
  const rel = path.join('.claude', 'plugins', 'mandrel');
  const abs = path.join(root, rel);
  if (!dirExists(abs)) return [];
  if (leavesProject(root, abs)) return [kept(toPosix(rel), LINKED_AWAY)];
  const catalog = path.join('.claude', '.claude-plugin', 'marketplace.json');
  const files = walkFiles(abs).map((file) => path.relative(root, file));
  if (fs.existsSync(path.join(root, catalog))) files.push(catalog);
  const apply = () => {
    for (const file of files) deleteFile(root, file);
  };
  return [reverted(toPosix(rel), countFiles(files), apply)];
}

/** Delete `obj[parent][child]`, then `obj[parent]` once it is left empty. */
function dropNestedKey(obj, parent, child) {
  if (obj[parent]?.[child] === undefined) return false;
  delete obj[parent][child];
  if (Object.keys(obj[parent]).length === 0) delete obj[parent];
  return true;
}

const isSyncHook = (hook) =>
  typeof hook?.command === 'string' &&
  hook.command.includes('sync-claude-commands.js');

const hasSyncHook = (group) =>
  Array.isArray(group?.hooks) && group.hooks.some(isSyncHook);

/** Splice the sync hook out of its groups, dropping the ones it empties. */
function stripSyncHook(settings) {
  const groups = settings.hooks?.UserPromptSubmit;
  if (!Array.isArray(groups) || !groups.some(hasSyncHook)) return false;
  const left = groups.flatMap((group) => {
    if (!hasSyncHook(group)) return [group];
    const hooks = group.hooks.filter((h) => !isSyncHook(h));
    return hooks.length > 0 ? [{ ...group, hooks }] : [];
  });
  if (left.length > 0) settings.hooks.UserPromptSubmit = left;
  else dropNestedKey(settings, 'hooks', 'UserPromptSubmit');
  return true;
}

/** Older versions enabled a plugin and a sync hook here. */
function undoClaudeSettings({ root }) {
  const detail = 'the sync hook and plugin entries of an older Mandrel';
  return editFile(root, '.claude/settings.json', detail, (text) => {
    const next = editJson(text, (settings) =>
      [
        dropNestedKey(settings, 'enabledPlugins', 'mandrel@mandrel'),
        dropNestedKey(settings, 'extraKnownMarketplaces', 'mandrel'),
        stripSyncHook(settings),
      ].includes(true),
    );
    // Only a file this emptied goes; one that was `{}` already is not ours.
    return next !== text && next === '{}\n' ? '' : next;
  });
}

/** One goes only while it still runs the seeded command. */
const NPM_SCRIPTS = Object.entries({
  ...SEEDED_NPM_SCRIPTS,
  ...QUALITY_NPM_SCRIPTS,
  ...RETIRED_NPM_SCRIPTS,
});

const PREPARE_PARTS = [SYNC_COMMAND, SYNC_AGENTS_COMMAND];

/** The guarded form is one unit: half of it alone is not valid shell. */
function stripPrepare(prepare) {
  const guard = prepare.includes(PREPARE_COMMAND)
    ? PREPARE_COMMAND.split(' && ')
    : [];
  return dropCommands(prepare, new Set([...PREPARE_PARTS, ...guard]));
}

/** @returns {string[]} the scripts removed or rewritten, in place. */
function stripScripts(scripts) {
  const removed = NPM_SCRIPTS.filter(([name, cmd]) => scripts[name] === cmd);
  const names = removed.map(([name]) => name);
  for (const name of names) delete scripts[name];
  if (typeof scripts.prepare !== 'string') return names;
  const prepare = stripPrepare(scripts.prepare);
  if (prepare === scripts.prepare) return names;
  if (prepare === '') delete scripts.prepare;
  else scripts.prepare = prepare;
  return [...names, 'prepare'];
}

/** @returns {Row[]} */
function undoNpmScripts({ root }) {
  let names = [];
  const detail = () => `npm scripts: ${names.sort().join(', ')}`;
  return editFile(root, 'package.json', detail, (text) =>
    editJson(text, (pkg) => {
      if (!pkg.scripts) return false;
      names = stripScripts(pkg.scripts);
      if (Object.keys(pkg.scripts).length === 0) delete pkg.scripts;
      return names.length > 0;
    }),
  );
}

function undoEntryDoc(rel) {
  return ({ root }) =>
    editFile(root, rel, 'the system-prompt block', (text) =>
      text.includes(SYSTEM_PROMPT_IMPORT) ? unwireEntryDoc(text) : text,
    );
}

const PRE_COMMIT_COMMANDS = new Set([
  PRE_COMMIT_MARKER,
  `${PRE_COMMIT_MARKER} || exit 1`,
]);

/**
 * A call inside a larger construct (an `if` body, a pipeline) is left for the
 * operator: cutting it could leave a hook that no longer parses.
 */
function stripHookLine(line) {
  if (!line.includes(PRE_COMMIT_MARKER)) return [line];
  const rest = dropCommands(line, PRE_COMMIT_COMMANDS);
  if (/^\s/.test(line) || rest.includes(PRE_COMMIT_MARKER)) {
    throw new Error(
      'it runs quality-preview.js inside a larger command; remove that call by hand',
    );
  }
  return rest === '' ? [] : [rest];
}

/** @returns {Row[]} */
function undoPreCommitHook({ root }) {
  const detail = 'the quality-preview line; the rest of the hook is yours';
  return editFile(root, '.husky/pre-commit', detail, (text) =>
    text
      .replace(DOWNSTREAM_PRE_COMMIT, '')
      .split('\n')
      .flatMap(stripHookLine)
      .join('\n'),
  );
}

/** @returns {Row[]} */
function undoGitattributes({ root }) {
  return editFile(
    root,
    '.gitattributes',
    'the baseline merge driver attribute',
    withoutBaselineMergeAttribute,
  );
}

/** @returns {Row[]} */
function undoMergeDriverConfig({ root }) {
  if (!hasBaselineMergeDriverConfig(root)) return [];
  return [
    reverted(MERGE_DRIVER_CONFIG_TARGET, "this clone's merge driver", () =>
      removeBaselineMergeDriverConfig(root),
    ),
  ];
}

const AGENTRC = '.agentrc.json';

/** @returns {Row[]} */
function undoAgentrc({ root, ledger }) {
  const file = path.join(root, AGENTRC);
  if (!fs.existsSync(file)) return [];
  const { executedAction, installedHash } =
    ledger?.entries?.find((entry) => entry.target === AGENTRC) ?? {};
  if (executedAction === 'seeded' && installedHash === hashFile(file)) {
    return [
      revertFile(root, AGENTRC, 'unchanged since the install created it'),
    ];
  }
  const why =
    executedAction === 'seeded' && installedHash
      ? 'edited since the install'
      : 'no install record shows that Mandrel created it';
  return [kept(AGENTRC, `${why}; delete it yourself if you no longer need it`)];
}

const inAgents = (rel) => path.join(AGENTS_DIR, rel);

const LEDGER = path.relative(AGENTS_DIR, LEDGER_RELATIVE_PATH);

function isUnchanged(source, file) {
  return isPlainFile(file) && sameBytes(source, file);
}

function sameBytes(a, b) {
  return fs.readFileSync(a).equals(fs.readFileSync(b));
}

/**
 * Sort `.agents/` files into the version markers, the payload files that still
 * hold the package's own bytes, and the ones to keep.
 *
 * @returns {{ markers: string[], unchanged: string[], rows: Row[] }}
 */
function sortPayload(root, packageRoot) {
  const source = path.join(packageRoot, AGENTS_DIR);
  const shipped = new Set(listFiles(source, fs));
  const markers = [];
  const unchanged = [];
  const rows = [];
  for (const rel of listFiles(path.join(root, AGENTS_DIR), fs)) {
    const file = inAgents(rel);
    if (GENERATED_FILES.includes(rel)) {
      if (rel !== LEDGER) markers.push(file);
    } else if (!shipped.has(rel)) {
      rows.push(kept(toPosix(file), whyNotShipped(rel)));
    } else if (isUnchanged(path.join(source, rel), path.join(root, file))) {
      unchanged.push(file);
    } else {
      rows.push(kept(toPosix(file), 'changed since Mandrel installed it'));
    }
  }
  return { markers, unchanged, rows };
}

function whyNotShipped(rel) {
  return LOCAL_OVERRIDE_RE.test(path.basename(rel))
    ? 'your local override'
    : 'not a file the Mandrel package ships';
}

/** @returns {Row[]} */
function undoPayload({ root, packageRoot }) {
  const abs = path.join(root, AGENTS_DIR);
  if (!dirExists(abs)) return [];
  if (leavesProject(root, abs)) return [kept(AGENTS_DIR, LINKED_AWAY)];
  const { markers, unchanged, rows } = sortPayload(root, packageRoot);
  const projections = GENERATED_DIRS.map((dir) =>
    splitGenerated(root, inAgents(dir)),
  );
  rows.push(
    ...projections
      .flatMap(({ own }) => own)
      .map((rel) => kept(toPosix(rel), NOT_GENERATED)),
  );
  const local = inAgents(LOCAL_ZONE_DIR);
  if (dirExists(path.join(root, local))) {
    rows.push(kept(`${toPosix(local)}/`, 'your own additions'));
  }
  // The version markers go last: payload with none is of an unknown version.
  const files = [
    ...unchanged,
    ...projections.flatMap(({ generated }) => generated),
    ...markers,
  ];
  if (files.length === 0) return rows;
  const apply = () => {
    for (const rel of files) deleteFile(root, rel);
    if (fs.existsSync(abs)) removeEmptyFolders(abs);
  };
  return [reverted(`${AGENTS_DIR}/`, countFiles(files), apply), ...rows];
}

/**
 * Does `.agents/` hold payload this package wrote, byte for byte? Tells an
 * unmarked install apart from what an earlier uninstall left behind.
 */
export function hasUnchangedPayload(root, packageRoot) {
  return (
    dirExists(path.join(root, AGENTS_DIR)) &&
    sortPayload(root, packageRoot).unchanged.length > 0
  );
}

/** The files each of these ignore rules protects. */
const SECRET_FILES = Object.freeze({ mcp: '.mcp.json', env: '.env' });

const NEVER_ADDED = ['node_modules', '.git', '.worktrees'];

/** The rules match at any depth, so a nested secret counts too. */
function holdsFile(root, name) {
  if (fs.existsSync(path.join(root, name))) return true;
  const found = walkFiles(root, {
    skipDirs: NEVER_ADDED,
    filter: (_abs, entry) => entry.name === name,
    onError: () => {},
  });
  return found.length > 0;
}

/** Cut one comment-and-rules block with the blank line written before it. */
function withoutIgnoreBlock(text, block) {
  const lines = text.split('\n');
  const own = block.trim().split('\n');
  const at = lines.findIndex((_line, i) =>
    own.every((line, k) => lines[i + k]?.trim() === line),
  );
  if (at === -1) return text;
  const start = at > 0 && lines[at - 1].trim() === '' ? at - 1 : at;
  lines.splice(start, at + own.length - start);
  return lines.join('\n');
}

/** @returns {Row[]} */
function undoGitignore({ root }) {
  const rows = [];
  const detail = 'the Mandrel ignore rules';
  const edits = editFile(root, '.gitignore', detail, (text) => {
    let next = RETIRED_GITIGNORE_BLOCKS.reduce(withoutIgnoreBlock, text);
    for (const [key, { block }] of Object.entries(GITIGNORE_BLOCKS)) {
      const cut = withoutIgnoreBlock(next, block);
      const secret = SECRET_FILES[key];
      if (cut !== next && secret && holdsFile(root, secret)) {
        rows.push(
          kept(
            `.gitignore (${secret})`,
            `the rule stays while ${secret} exists, because it can hold secrets`,
          ),
        );
      } else {
        next = cut;
      }
    }
    return next;
  });
  return [...edits.map((row) => ({ ...row, last: true })), ...rows];
}

/**
 * Manifest target → its undo step, in run order: the ignore rules go after
 * every other file, so an interrupted run exposes nothing to `git add`.
 *
 * @type {Readonly<Record<string, (ctx: StepContext) => Row[]>>}
 */
export const UNDO_STEPS = Object.freeze({
  [DOC_PLACEHOLDERS_TARGET]: undoDocPlaceholders,
  '.github/ISSUE_TEMPLATE': undoIssueForm('story'),
  '.github/workflows/issue-body-conformance.yml': undoIssueForm(
    'conformance-workflow',
  ),
  '.claude/commands': undoGeneratedFolder('.claude/commands'),
  '.claude/agents': undoGeneratedFolder('.claude/agents'),
  '.codex/agents': undoGeneratedFolder('.codex/agents'),
  '.claude/plugins/mandrel': undoPluginTree,
  '.claude/settings.json': undoClaudeSettings,
  'package.json': undoNpmScripts,
  'AGENTS.md': undoEntryDoc('AGENTS.md'),
  'CLAUDE.md': undoEntryDoc('CLAUDE.md'),
  '.husky/pre-commit': undoPreCommitHook,
  '.gitattributes': undoGitattributes,
  [MERGE_DRIVER_CONFIG_TARGET]: undoMergeDriverConfig,
  [AGENTRC]: undoAgentrc,
  [AGENTS_DIR]: undoPayload,
  '.gitignore': undoGitignore,
});

const ALWAYS_KEPT = Object.entries({
  '.agentrc.local.json': 'your local override',
  baselines: 'quality baselines the project recorded',
  temp: 'working files; delete the folder yourself if you no longer need it',
  '.worktrees': 'worktrees that can hold unfinished work',
});

/** @returns {Row[]} */
export function alwaysKept(root) {
  return ALWAYS_KEPT.filter(([rel]) => fs.existsSync(path.join(root, rel))).map(
    ([rel, detail]) => kept(rel, detail),
  );
}

/**
 * The ledger is the last thing to go, so an interrupted run can resume.
 *
 * @returns {Row[]}
 */
export function undoLedger(root) {
  if (leavesProject(root, path.join(root, AGENTS_DIR))) return [];
  const apply = () => deleteFile(root, LEDGER_RELATIVE_PATH);
  const row = reverted(LEDGER_RELATIVE_PATH, 'the install record', apply);
  return [{ ...row, last: true }];
}

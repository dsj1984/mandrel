import fs from 'node:fs';
import path from 'node:path';

const SHARED = '.claude/settings.json';
const LOCAL = '.claude/settings.local.json';

/**
 * Allow rules that resolve a whole publishing or destructive command family
 * before auto mode's classifier sees the call. Compared after `:*` → ` *`.
 */
const SKIPS_REVIEW = new Set([
  'Bash(gh *)',
  'Bash(git *)',
  'Bash(git push *)',
  'Bash(infisical run *)',
]);
const GITHUB_MCP_ALLOW = new Set(['mcp__github__*', 'mcp__github']);
const GITHUB_MCP_RISKY = [
  'mcp__github__merge_pull_request',
  'mcp__github__push_files',
  'mcp__github__delete_file',
];

/** Commands the deny rules must stop, however a project spells the rule. */
const DESTRUCTIVE_SAMPLES = [
  'rm -rf build',
  'rm -fr build',
  'rm -Rf build',
  'rm -r -f build',
  'rm -f -r build',
  'git reset --hard',
  'git reset --hard origin/main',
  'git -C ../other reset --hard',
  'git clean -fdx',
  'git -C ../other clean -fdx',
  'git push --force',
  'git push --force origin main',
  'git push -f origin main',
  'git push origin main --force',
  'git push origin main -f',
  'git push -fu origin main',
  'git push origin main -fq',
  'git checkout -- .',
  'git checkout .',
  'git restore .',
];

/** Commands delivery runs, so no recommended deny rule may stop them. */
const DELIVERY_COMMANDS = [
  'git push --force-with-lease',
  'git push --force-with-lease origin story-1',
  'git push origin story-1 --force-with-lease',
  'gh pr merge 1 --auto --squash',
];

const normalize = (rule) =>
  rule.endsWith(':*)') ? `${rule.slice(0, -3)} *)` : rule;

/**
 * Does a `Bash(...)` permission rule match `command`, under Claude Code's
 * wildcard semantics? `*` spans any text; a trailing ` *` that is the
 * rule's only wildcard also matches the bare command.
 */
function bashRuleMatches(rule, command) {
  const r = normalize(rule);
  if (r === 'Bash' || r === 'Bash(*)') return true;
  const pattern = r.match(/^Bash\((.*)\)$/s)?.[1];
  if (pattern === undefined) return false;
  if (pattern.endsWith(' *') && pattern.indexOf('*') === pattern.length - 1) {
    const prefix = pattern.slice(0, -2);
    return command === prefix || command.startsWith(`${prefix} `);
  }
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`, 's').test(command);
}

/** Parsed settings by file, or `null` for a file that is not valid JSON. */
function readSettings(root, fsImpl) {
  const files = new Map();
  for (const rel of [SHARED, LOCAL]) {
    const abs = path.join(root, rel);
    if (!fsImpl.existsSync(abs)) continue;
    try {
      files.set(rel, JSON.parse(fsImpl.readFileSync(abs, 'utf8')) ?? {});
    } catch {
      files.set(rel, null);
    }
  }
  return files;
}

const rulesOf = (settings, key) => {
  const list = settings?.permissions?.[key];
  return Array.isArray(list)
    ? list.filter((rule) => typeof rule === 'string')
    : [];
};

function skipsReview(allow, deny) {
  const githubCovered = GITHUB_MCP_RISKY.every(
    (tool) => deny.includes(tool) || deny.some((r) => GITHUB_MCP_ALLOW.has(r)),
  );
  return allow.filter(
    (rule) =>
      SKIPS_REVIEW.has(normalize(rule)) ||
      (GITHUB_MCP_ALLOW.has(rule) && !githubCovered),
  );
}

const quote = (items) => items.map((item) => `"${item}"`).join(', ');

/** Local rules can hold private paths, so they are counted, never quoted. */
function describeSkips(rel, rules) {
  if (rel === LOCAL) {
    return `${rel} has ${rules.length} allow rule(s) that skip auto mode's review`;
  }
  return `${rel} allows ${quote(rules)}, which resolve before auto mode's classifier sees the call — remove them, or deny ${GITHUB_MCP_RISKY.join(', ')} when keeping mcp__github__*`;
}

function findings(files) {
  const present = [...files].filter(([, settings]) => settings !== null);
  const deny = present.flatMap(([, settings]) => rulesOf(settings, 'deny'));
  const out = [];
  for (const [rel, settings] of present) {
    const skips = skipsReview(rulesOf(settings, 'allow'), deny);
    if (skips.length) out.push(describeSkips(rel, skips));
    if (Object.hasOwn(settings, 'defaultMode')) {
      out.push(
        `${rel} sets a top-level defaultMode, which has no effect — delete it (moving acceptEdits under permissions starts sessions outside auto mode)`,
      );
    }
  }
  const stops = (command) => deny.some((r) => bashRuleMatches(r, command));
  const missing = DESTRUCTIVE_SAMPLES.filter((command) => !stops(command));
  if (missing.length) {
    out.push(`no deny rule stops ${quote(missing)}`);
  }
  const blocked = DELIVERY_COMMANDS.filter(stops);
  if (blocked.length) {
    out.push(`a deny rule stops ${quote(blocked)}, which delivery runs`);
  }
  return out;
}

/**
 * Advisory: do the committed Claude Code settings pre-approve commands that
 * skip auto mode's review, miss destructive-command denials, or carry an
 * inert top-level `defaultMode`? Never fails and never edits a file.
 *
 * @param {{ projectRoot?: string, cwd?: () => string, fsImpl?: { readFileSync: Function, existsSync: Function } }} [opts]
 * @returns {Promise<{ ok: true, detail: string }>}
 */
export async function runClaudeSettings({
  projectRoot,
  cwd,
  fsImpl = fs,
} = {}) {
  const root = projectRoot ?? (cwd ?? (() => process.cwd()))();
  const files = readSettings(root, fsImpl);
  if (files.size === 0) {
    return {
      ok: true,
      detail: 'no Claude Code settings file found; nothing to check',
    };
  }
  const malformed = [...files]
    .filter(([, settings]) => settings === null)
    .map(([rel]) => `${rel} is not valid JSON`);
  const valid = malformed.length < files.size;
  const all = [...malformed, ...(valid ? findings(files) : [])];
  return {
    ok: true,
    detail: all.length
      ? all.join('; ')
      : 'no allow rule skips auto mode review and every destructive sample command is denied',
  };
}

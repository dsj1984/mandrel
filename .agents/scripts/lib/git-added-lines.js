/**
 * git-added-lines.js — the lines a diff adds, per new path. The diff runs
 * with pinned `a/`/`b/` prefixes and unquoted paths, so user git config
 * (`diff.noprefix`, `diff.mnemonicPrefix`, `core.quotePath`) cannot hide a
 * file; a `+++` header it still cannot read fails closed.
 */

/** @param {unknown} s */
export const clip = (s) =>
  String(s ?? '')
    .trim()
    .slice(0, 300);

/**
 * Added line numbers per new path, from a `-U0` diff run with pinned `b/`
 * prefixes and unquoted paths. A `+++` header it cannot read throws: a file
 * left unscanned must never read as a pass.
 */
function addedLinesByFile(diff) {
  const byFile = new Map();
  let current = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const file = /^\+\+\+ b\/(.+?)\t?$/.exec(line);
      if (!file)
        throw new Error(`unreadable diff header: ${line.slice(0, 200)}`);
      current = new Set();
      byFile.set(file[1], current);
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let n = start; n < start + count; n += 1) current.add(n);
    }
  }
  return byFile;
}

/**
 * Committed mode reads `<base>...<head>`; staged mode the index against HEAD.
 *
 * @param {{ cwd: string, base?: string, head: string, staged: boolean,
 *   gitSpawnFn: Function }} input
 * @returns {{ ok: true, added: Map<string, Set<number>> } | { ok: false, reason: string }}
 */
export function readAddedLines({ cwd, base, head, staged, gitSpawnFn }) {
  const range = staged ? ['--cached'] : [`${base}...${head}`];
  const diff = gitSpawnFn(
    cwd,
    '-c',
    'core.quotePath=false',
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '-U0',
    '--diff-filter=AMR',
    ...range,
  );
  if (diff.status !== 0) {
    return { ok: false, reason: `git diff failed: ${clip(diff.stderr)}` };
  }
  try {
    return { ok: true, added: addedLinesByFile(String(diff.stdout ?? '')) };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

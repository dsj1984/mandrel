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
function parseAddedLines(diff) {
  const state = { byFile: new Map(), current: null, oldLeft: 0, newLeft: 0 };
  for (const line of diff.split('\n')) readDiffLine(state, line);
  return state.byFile;
}

/**
 * Inside a hunk a line is content until the hunk's declared old and new
 * counts are spent, so an added line reading `++ x` is never a header.
 */
function readDiffLine(state, line) {
  if (state.oldLeft > 0 || state.newLeft > 0) {
    consumeHunkLine(state, line[0]);
    return;
  }
  if (line.startsWith('+++ ')) openFile(state, line);
  else openHunk(state, line);
}

function consumeHunkLine(state, marker) {
  if (marker === '-') state.oldLeft -= 1;
  else if (marker === '+') state.newLeft -= 1;
}

function openFile(state, line) {
  const file = /^\+\+\+ b\/(.+?)\t?$/.exec(line);
  if (!file) throw new Error(`unreadable diff header: ${line.slice(0, 200)}`);
  state.current = new Set();
  state.byFile.set(file[1], state.current);
}

const hunkCount = (raw) => (raw === undefined ? 1 : Number(raw));

function openHunk(state, line) {
  const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (!hunk || !state.current) return;
  const start = Number(hunk[2]);
  state.oldLeft = hunkCount(hunk[1]);
  state.newLeft = hunkCount(hunk[3]);
  for (let n = start; n < start + state.newLeft; n += 1) state.current.add(n);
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
    return { ok: true, added: parseAddedLines(String(diff.stdout ?? '')) };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

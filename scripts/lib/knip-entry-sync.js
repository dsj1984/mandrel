/**
 * knip-entry-sync.js — derive which top-level `.agents/scripts/*.js` CLIs
 * something actually runs. `knip.config.js` emits the result as production
 * entry points, so a CLI missing here surfaces as a whole-file dead row.
 *
 * Deliberately NOT a filesystem-derived list. A `.agents/scripts/*.js!` glob,
 * or entries built from `readdirSync`, would make every file live by
 * construction. Liveness here means *invoked*, not *present*.
 *
 * Deliberately NOT conferred by documentation prose. `.agents/docs/**` and
 * `docs/**` describe operator-run commands; a paragraph naming a CLI is not a
 * caller.
 *
 * A CLI that is only *imported* by another script (`cleanup-repo-test-temp.js`,
 * imported by `run-tests.js` and `run-coverage.js`) is correctly left out: knip
 * already reaches it through the module graph from a real entry.
 */

import fs from 'node:fs';
import path from 'node:path';
import { stripJsComments } from '../../.agents/scripts/lib/source-text/strip-js-comments.js';
import { toPosix, walkFiles } from '../../.agents/scripts/lib/util/paths.js';

const SCRIPTS_DIR = path.join('.agents', 'scripts');

/**
 * Executable surfaces — a mention of a CLI here is an instruction to run it.
 *
 * `dirs` entries are walked recursively and filtered by `test`. `files` are
 * read directly. Documentation trees are absent by design (see module header).
 *
 * @type {ReadonlyArray<{ kind: 'file' | 'dir', at: string, test?: RegExp }>}
 */
const INVOCATION_SURFACES = Object.freeze([
  { kind: 'file', at: 'package.json' },
  { kind: 'dir', at: '.husky', test: /^(?!.*[/\\]_[/\\]).*$/ },
  { kind: 'dir', at: path.join('.github', 'workflows'), test: /\.ya?ml$/ },
  { kind: 'dir', at: path.join('.agents', 'workflows'), test: /\.md$/ },
  { kind: 'dir', at: path.join('.agents', 'skills'), test: /\.md$/ },
  { kind: 'dir', at: path.join('.agents', 'agents'), test: /\.md$/ },
  { kind: 'dir', at: path.join('.agents', 'rules'), test: /\.md$/ },
  { kind: 'dir', at: SCRIPTS_DIR, test: /\.js$/ },
  // Contributor-only CLIs moved out of the payload still invoke
  // payload CLIs — `run-lint.js` is what runs `check-gherkin-corpus.js`.
  { kind: 'dir', at: 'scripts', test: /\.js$/ },
]);

/**
 * Blank the specifier of every static `import … from` / `export … from`.
 *
 * An import is not an invocation. Inside `.agents/scripts/` the distinction
 * never mattered — a sibling is imported as `./foo.js`, which no invocation
 * pattern matches — but a contributor CLI under repo-root `scripts/` imports a
 * payload module as `../.agents/scripts/foo.js`, which reads exactly like a
 * path-literal invocation.
 *
 * @param {string} text comment-stripped JavaScript source
 * @returns {string}
 */
function stripStaticImports(text) {
  return text.replace(/\bfrom\s*(['"])[^'"]*\1/g, "from ''");
}

/**
 * @param {typeof fs} fsImpl
 * @param {{ skipDirs?: string[] | ((name: string) => boolean), filter?: Function }} [opts]
 */
function walk(dir, fsImpl, opts = { skipDirs: ['node_modules', '.git'] }) {
  return walkFiles(dir, { ...opts, onError: () => {}, fsImpl });
}

/**
 * Read every executable surface under `repoRoot`.
 *
 * `.js` surfaces arrive comment-stripped; every other surface arrives verbatim.
 * Test files are excluded: a test importing or naming a CLI does not make it
 * invoked, which is the same test-only-importer discount `--production` applies
 * to the dead-exports ratchet itself.
 *
 * @param {{ repoRoot: string, fsImpl?: typeof fs }} opts
 * @returns {Array<{ path: string, text: string }>} repo-relative path + content
 */
function collectInvocationSurfaces({ repoRoot, fsImpl = fs }) {
  const surfaces = [];
  const push = (absolute) => {
    const rel = path.relative(repoRoot, absolute);
    if (rel.includes('__tests__') || /\.test\.[cm]?js$/.test(rel)) return;
    let text;
    try {
      text = fsImpl.readFileSync(absolute, 'utf8');
    } catch {
      return;
    }
    surfaces.push({
      path: toPosix(rel),
      text: rel.endsWith('.js')
        ? stripStaticImports(stripJsComments(text))
        : text,
    });
  };

  for (const surface of INVOCATION_SURFACES) {
    const absolute = path.join(repoRoot, surface.at);
    if (surface.kind === 'file') {
      push(absolute);
      continue;
    }
    for (const file of walk(absolute, fsImpl)) {
      const rel = path.relative(repoRoot, file);
      if (surface.test && !surface.test.test(rel)) continue;
      push(file);
    }
  }
  return surfaces;
}

/**
 * Build the two recognizers for one CLI basename.
 *
 * `pathLiteral` — the CLI named by its repo path (`.agents/scripts/foo.js`),
 *   in either separator style. This is how package.json scripts, husky hooks,
 *   workflow `run:` blocks and workflow markdown spell an invocation.
 *
 * `joinedSpawn` — the CLI named by bare basename as the tail of a
 *   `path.join(…, 'scripts', 'foo.js')` construction, which is how
 *   `lib/bootstrap/project-bootstrap.js` spawns `check-windows-git-perf.js`
 *   into a consumer checkout. Requiring the `'scripts'` sibling argument is
 *   what separates a real spawn from the several *data* inventories that list
 *   the same basenames as plain array elements (`source-classifier.js`'s
 *   `FRAMEWORK_SCRIPT_BASENAMES`, `check-lifecycle-lint.js`'s allowlist) —
 *   those are catalogues of names, not calls.
 *
 * @param {string} cli basename, e.g. `check-dead-exports.js`
 * @returns {{ pathLiteral: RegExp, joinedSpawn: RegExp }}
 */
function buildInvocationPatterns(cli) {
  const escaped = cli.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    pathLiteral: new RegExp(`\\.agents[/\\\\]scripts[/\\\\]${escaped}`),
    joinedSpawn: new RegExp(
      `['"\`]scripts['"\`]\\s*,\\s*['"\`]${escaped}['"\`]`,
    ),
  };
}

/**
 * @param {{ repoRoot: string, fsImpl?: typeof fs }} opts
 */
function listTopLevelClis({ repoRoot, fsImpl = fs }) {
  // Every subdirectory is pruned: only the top level is listed.
  return walk(path.join(repoRoot, SCRIPTS_DIR), fsImpl, {
    skipDirs: () => true,
    filter: (_abs, d) => d.isFile() && d.name.endsWith('.js'),
  })
    .map((abs) => path.basename(abs))
    .sort();
}

/**
 * The top-level CLIs under `.agents/scripts/` that an executable surface runs.
 * A script naming itself does not count.
 *
 * @param {{ repoRoot: string, fsImpl?: typeof fs }} opts
 * @returns {string[]} sorted basenames
 */
export function listInvokedClis({ repoRoot, fsImpl = fs }) {
  const surfaces = collectInvocationSurfaces({ repoRoot, fsImpl });
  return listTopLevelClis({ repoRoot, fsImpl }).filter((cli) => {
    const self = `${toPosix(SCRIPTS_DIR)}/${cli}`;
    const { pathLiteral, joinedSpawn } = buildInvocationPatterns(cli);
    return surfaces.some(
      (s) =>
        s.path !== self &&
        (pathLiteral.test(s.text) ||
          (s.path.endsWith('.js') && joinedSpawn.test(s.text))),
    );
  });
}

/**
 * Test-only seam. Not API: `tests/knip-config.test.js` pins the recognizers
 * independently of a full fixture tree.
 */
export const __testing = Object.freeze({
  buildInvocationPatterns,
  collectInvocationSurfaces,
});

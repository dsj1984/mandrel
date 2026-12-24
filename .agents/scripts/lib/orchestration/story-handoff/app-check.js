/** The app check: a change to a screen is looked at in the running app before the handoff. */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { matchWebSurface } from '../../audit-suite/selector.js';
import { parseGateArgv } from '../../cli-args.js';
import { computeChangeSet } from '../change-set.js';
import { fixRequired } from './shared.js';

/** The project's own instructions for opening its running app. */
const VERIFY_SKILL_PATH = '.claude/skills/verify/SKILL.md';

const STATUSES = Object.freeze(['checked', 'not-possible']);

/** @returns {{ status: string|null, evidence: string|null }} */
export function parseAppCheck(argv) {
  const flags = parseGateArgv(argv, { strings: ['app-check', 'app-evidence'] });
  return { status: flags['app-check'], evidence: flags['app-evidence'] };
}

function reasonFor(match) {
  if (!match.webSurface) return 'project has no rendered web surface';
  if (!match.detected) return 'no changed path matches a web-surface pattern';
  return match.indeterminate
    ? 'web-capable project and the change set or UI-path manifest could not be read'
    : `the change touches ${match.matchedPaths.length} UI path(s)`;
}

/**
 * Whether the change must be looked at in the running app: the project ships
 * a verify skill, has a web surface, and the change set touches it.
 *
 * @param {{ readFiles: () => string[]|null, cwd: string, config: object }} args
 *   `readFiles` is called only when the skill exists; `null` (an underivable
 *   change set) keeps a web-capable project's check required.
 * @param {{ exists?: (file: string) => boolean, matchWebSurfaceFn?: typeof matchWebSurface }} [deps]
 * @returns {{ required: boolean, reason: string, screens?: string|null }}
 *   `screens` digests the changed screen files, `null` when they are unknown.
 */
export function resolveAppCheck(
  { readFiles, cwd, config },
  { exists = fs.existsSync, matchWebSurfaceFn = matchWebSurface } = {},
) {
  if (!exists(path.join(cwd, VERIFY_SKILL_PATH))) {
    return {
      required: false,
      reason: `no ${VERIFY_SKILL_PATH} in the work directory`,
    };
  }
  const match = matchWebSurfaceFn({
    files: readFiles(),
    config,
    projectRoot: cwd,
  });
  return {
    required: match.detected,
    reason: reasonFor(match),
    screens: match.indeterminate ? null : digestFiles(cwd, match.matchedPaths),
  };
}

/** A deleted file counts by its absence. */
function digestFiles(cwd, paths) {
  const hash = createHash('sha256');
  for (const rel of [...paths].sort()) {
    hash.update(`${rel}\0${fileHash(path.join(cwd, rel))}\0`);
  }
  return hash.digest('hex');
}

function fileHash(file) {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return 'absent';
  }
}

/**
 * What this run was told, else the answer an earlier run recorded while no
 * screen file has changed since.
 */
function answerFor({ screens }, given, recorded) {
  if (given.status || !screens || recorded?.screens !== screens) return given;
  return { status: recorded.status, evidence: recorded.evidence };
}

function problemWith({ required, reason }, { status, evidence }) {
  if (!status) {
    return required ? `the app check is required (${reason})` : null;
  }
  if (!STATUSES.includes(status)) {
    return `--app-check must be ${STATUSES.join(' or ')}, not "${status}" (fix what fails, then check again)`;
  }
  if (evidence?.trim()) return null;
  return status === 'checked'
    ? '--app-check checked needs --app-evidence saying what was opened and seen'
    : '--app-check not-possible needs --app-evidence giving the reason';
}

/**
 * The precheck half: settles `ctx.appCheck` for the envelope, or refuses. An
 * answer is kept in the state file for the runs after it.
 *
 * @param {{ status?: string|null, evidence?: string|null }} given
 * @returns {import('./shared.js').StepResult|null}
 */
export function appCheckStop(ctx, given, resolve = resolveAppCheck) {
  const gate = resolve({
    cwd: ctx.cwd,
    config: ctx.config,
    readFiles: () =>
      computeChangeSet({
        baseRef: `origin/${ctx.baseBranch}`,
        headRef: ctx.head,
        cwd: ctx.cwd,
        gitSpawnFn: ctx.git,
      }).files,
  });
  const answer = answerFor(gate, given, ctx.state.appCheck);
  const problem = problemWith(gate, answer);
  if (problem) {
    return fixRequired(
      'precheck',
      `${problem} — follow ${VERIFY_SKILL_PATH} for the changed screens, then re-run with --app-check ${STATUSES.join('|')} --app-evidence "<text>"`,
      { cause: 'app-check' },
    );
  }
  if (!answer.status) return null;
  const { required, reason, screens } = gate;
  ctx.state.appCheck = { ...answer, screens };
  ctx.appCheck = { required, reason, ...answer };
  return null;
}

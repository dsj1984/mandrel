// Where skills live: the shipped root and the consumer-writable local zone.

import fs from 'node:fs';
import path from 'node:path';
import { walkFiles } from '../util/paths.js';

const TIERS = Object.freeze(['core', 'stack']);

/** In search order. Sync never touches `.agents/local/`. */
const SKILL_ROOTS = Object.freeze([
  ['.agents', 'skills'],
  ['.agents', 'local', 'skills'],
]);

/**
 * A tier-relative skill id (`stack/qa/playwright`). Strict because ids become
 * filesystem paths: anything that could escape a root is rejected, not
 * normalized. The config schema imports this as its `pattern` — one regex,
 * two enforcement points.
 */
export const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/;

/**
 * Every hand-written SKILL.md, shipped then local. An unreadable tier holds
 * no skills.
 */
export function collectSkillFiles(repoRoot) {
  return SKILL_ROOTS.flatMap((segments) =>
    TIERS.flatMap((tier) =>
      walkFiles(path.join(repoRoot, ...segments, tier), {
        filter: (_abs, dirent) => dirent.isFile() && dirent.name === 'SKILL.md',
        onError: () => {},
      }),
    ),
  );
}

/**
 * Payload root first, then local (payload wins). Returns rather than throws
 * so the caller names the offending key; `null` (author the skill) and
 * `{ reason: 'invalid-id' }` (fix the id; nothing was searched) need
 * different remedies.
 *
 * @returns {{ path: string, root: string } | { reason: 'invalid-id' } | null}
 */
export function resolveSkillFile(repoRoot, skillId) {
  if (typeof skillId !== 'string' || !SKILL_ID_RE.test(skillId)) {
    return { reason: 'invalid-id' };
  }
  for (const segments of SKILL_ROOTS) {
    const candidate = path.join(repoRoot, ...segments, skillId, 'SKILL.md');
    try {
      if (fs.statSync(candidate).isFile()) {
        return { path: candidate, root: segments.join('/') };
      }
    } catch {
      // Absent — try the next root.
    }
  }
  return null;
}

/** POSIX repo-relative roots in search order, for error messages. */
export const SKILL_SEARCH_ROOTS = Object.freeze(
  SKILL_ROOTS.map((segments) => segments.join('/')),
);

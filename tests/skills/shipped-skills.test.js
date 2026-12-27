import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { load } from 'js-yaml';
import { toPosix, walkFiles } from '../../.agents/scripts/lib/util/paths.js';

const SKILLS_ROOT = fileURLToPath(
  new URL('../../.agents/skills/', import.meta.url),
);

// `workflows/` is the generated Codex projection, with its own tests.
const SKILLS = walkFiles(SKILLS_ROOT, {
  skipDirs: ['workflows'],
  filter: (_abs, dirent) => dirent.name === 'SKILL.md',
});

/** Codex scans `.agents/skills/` itself and loads a skill only with both keys. */
describe('shipped skills', () => {
  it('are found', () => {
    assert.ok(SKILLS.length > 0);
  });

  for (const file of SKILLS) {
    const id = toPosix(path.relative(SKILLS_ROOT, path.dirname(file)));

    it(`${id} names its folder and describes itself`, () => {
      const [, yaml] =
        /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(
          fs.readFileSync(file, 'utf8'),
        ) ?? [];
      assert.ok(yaml, 'SKILL.md must open with frontmatter');
      const { name, description } = load(yaml);
      assert.equal(name, path.basename(path.dirname(file)));
      assert.equal(typeof description, 'string');
      assert.notEqual(description.trim(), '');
    });

    it(`${id} is linked from instructions.md`, () => {
      const instructions = fs.readFileSync(
        path.join(SKILLS_ROOT, '..', 'instructions.md'),
        'utf8',
      );
      assert.ok(instructions.includes(`(skills/${id}/SKILL.md)`));
    });
  }
});

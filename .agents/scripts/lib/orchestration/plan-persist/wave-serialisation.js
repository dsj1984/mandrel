/**
 * wave-serialisation.js — the wave table, and which of its parallelism
 * promises the dispatcher will refuse to keep.
 *
 * @module lib/orchestration/plan-persist/wave-serialisation
 */

import { detectCollision } from '../../wave-runner/footprint.js';
import { computeStoryWaves } from '../dependency-analyzer.js';

/**
 * @param {Array<{ slug: string, title?: string, depends_on?: string[] }>} tickets
 * @returns {Array<{ wave: number, stories: Array<{ slug: string, title: string }> }>}
 */
export function buildWaveTable(tickets) {
  const list = Array.isArray(tickets) ? tickets : [];
  if (list.length === 0) return [];
  const explicitDeps = new Map();
  for (const t of list) {
    explicitDeps.set(
      t.slug,
      (t.depends_on ?? []).filter((dep) => typeof dep === 'string'),
    );
  }
  const assignment = computeStoryWaves(
    list.map((t) => t.slug),
    explicitDeps,
  );
  const byWave = new Map();
  for (const t of list) {
    const wave = assignment.get(t.slug) ?? 0;
    if (!byWave.has(wave)) byWave.set(wave, []);
    byWave.get(wave).push({ slug: t.slug, title: t.title ?? t.slug });
  }
  return [...byWave.keys()]
    .sort((a, b) => a - b)
    .map((wave) => ({ wave, stories: byWave.get(wave) }));
}

/**
 * The predicate is the runtime's own `detectCollision`, never a reimplementation.
 *
 * @param {ReturnType<typeof buildWaveTable>} waveTable
 * @param {Array<{ slug: string, title?: string, body?: string, spec?: string, changes?: Array }>} stories
 * @returns {Array<{ wave: number, slugs: [string, string], paths: string[], source: string, declaredBy: Record<string, string> }>}
 */
export function predictWaveSerialisation(waveTable, stories) {
  const bySlug = new Map(
    (Array.isArray(stories) ? stories : []).map((s) => [s.slug, s]),
  );
  const out = [];
  for (const { wave, stories: members } of Array.isArray(waveTable)
    ? waveTable
    : []) {
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const a = bySlug.get(members[i].slug);
        const b = bySlug.get(members[j].slug);
        if (!a || !b) continue;
        const collision = detectCollision(a, b);
        if (collision) {
          out.push({
            wave,
            slugs: [members[i].slug, members[j].slug],
            ...collision,
          });
        }
      }
    }
  }
  return out;
}

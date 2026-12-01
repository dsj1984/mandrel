/**
 * review-survival.js — how many recorded review runs each finding id
 * survived in. The review cap reads the highest count among open CRITICALs:
 * a finding the worker's fixes did not remove.
 */

/**
 * @param {{ runs: Array<{ findings?: object[] }> }} history
 * @param {(run: object) => object[]} countedIn the findings a run counts.
 * @param {Set<string>} open the ids still open.
 * @returns {{ count: number, id: string|null }} the longest survivor.
 */
export function longestSurvivor(history, countedIn, open) {
  const survived = new Map();
  for (const run of history.runs) {
    for (const f of countedIn(run)) {
      if (open.has(f.id)) survived.set(f.id, (survived.get(f.id) ?? 0) + 1);
    }
  }
  let top = { count: 0, id: null };
  for (const [id, count] of survived) {
    if (count > top.count) top = { count, id };
  }
  return top;
}

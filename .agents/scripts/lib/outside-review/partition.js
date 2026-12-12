/**
 * Splits the files sent in full into partitions one request can carry. The
 * result depends only on the file list and the limit: every list is sorted
 * and no step reads a clock, the disk or an iteration order it did not set.
 */

import path from 'node:path';

import { buildGraph } from '../import-graph.js';
import { isTestName, stem } from './payload.js';

const ROOT_GROUP = '.';
const VIRTUAL_ROOT = path.resolve('/');

const topDir = (file) =>
  file.includes('/') ? file.slice(0, file.indexOf('/')) : ROOT_GROUP;

const inTestsDir = (file) => file.split('/').includes('__tests__');
const isTest = (file) => isTestName(file) || inTestsDir(file);

/** Relative static JS imports only; any other file has no edges. */
function importGraph(files) {
  const sources = new Map(
    files.map((file) => [path.resolve(VIRTUAL_ROOT, file.path), file.text]),
  );
  return buildGraph([...sources.keys()], VIRTUAL_ROOT, {
    readFile: (abs) => sources.get(abs),
  });
}

/**
 * Connected components, each keyed by its smallest member so the grouping
 * does not depend on the order the edges arrive in.
 *
 * @param {string[]} ids sorted
 * @param {Array<[string, string]>} edges
 * @returns {Map<string, string[]>} root → members, in `ids` order
 */
function components(ids, edges) {
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (id) => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root);
    parent.set(id, root);
    return root;
  };
  for (const [a, b] of edges) {
    const [low, high] = [find(a), find(b)].sort();
    parent.set(high, low);
  }
  const groups = new Map();
  for (const id of ids) {
    const root = find(id);
    groups.set(root, [...(groups.get(root) ?? []), id]);
  }
  return groups;
}

/**
 * The one file a test travels with: for `<name>.test.*` a file of the same
 * stem (the one it imports when several share it), for any other file under
 * `__tests__` the first file it imports. `null` when it tests nothing here.
 */
function pairedSource(file, { byStem, graph }) {
  const imported = graph.get(file) ?? [];
  if (isTestName(file)) {
    const named = byStem.get(stem(file)) ?? [];
    return (
      named.find((source) => imported.includes(source)) ?? named[0] ?? null
    );
  }
  return inTestsDir(file) ? (imported[0] ?? null) : null;
}

function pairEdges(paths, graph) {
  const byStem = new Map();
  for (const file of paths) {
    if (isTestName(file)) continue;
    byStem.set(stem(file), [...(byStem.get(stem(file)) ?? []), file]);
  }
  const edges = [];
  for (const file of paths) {
    const source = pairedSource(file, { byStem, graph });
    if (source) edges.push([file, source]);
  }
  return edges;
}

/**
 * A source file with the tests paired to it: the unit packing never splits.
 * Members past the limit are shed, the source last to go.
 */
function buildAtom(members, tokens, limit) {
  const ordered = [
    ...members.filter((file) => !isTest(file)),
    ...members.filter(isTest),
  ];
  const atom = { id: ordered[0], files: [], tokens: 0, shed: [] };
  for (const file of ordered) {
    if (atom.tokens + tokens.get(file) > limit) atom.shed.push(file);
    else {
      atom.files.push(file);
      atom.tokens += tokens.get(file);
    }
  }
  return atom;
}

const sumTokens = (units) =>
  units.reduce((total, unit) => total + unit.tokens, 0);

const group = (id, children) => ({ id, children, tokens: sumTokens(children) });

/** Directory → import component → atom, every level sorted by id. */
function buildTree(atoms, graph) {
  const atomOf = new Map();
  for (const atom of atoms) {
    for (const file of atom.files) atomOf.set(file, atom.id);
  }
  const byDir = new Map();
  for (const atom of atoms) {
    const dir = topDir(atom.id);
    byDir.set(dir, [...(byDir.get(dir) ?? []), atom]);
  }
  return [...byDir.keys()].sort().map((dir) => {
    const inDir = new Map(byDir.get(dir).map((atom) => [atom.id, atom]));
    const edges = [];
    for (const atom of inDir.values()) {
      for (const file of atom.files) {
        for (const target of graph.get(file) ?? []) {
          if (inDir.has(atomOf.get(target))) {
            edges.push([atom.id, atomOf.get(target)]);
          }
        }
      }
    }
    const linked = components([...inDir.keys()].sort(), edges);
    return group(
      dir,
      [...linked].map(([root, ids]) =>
        group(
          root,
          ids.map((id) => inDir.get(id)),
        ),
      ),
    );
  });
}

/**
 * Next-fit over the tree: a unit goes into the open partition when it fits,
 * into a fresh one when it fits only there, and is otherwise packed child by
 * child. Atoms are trimmed to the limit beforehand, so a leaf always fits.
 */
function pack(tree, limit) {
  const partitions = [];
  let open = null;
  const place = (unit) => {
    if (unit.tokens > limit) {
      for (const child of unit.children) place(child);
      return;
    }
    if (open && open.tokens + unit.tokens > limit) open = null;
    if (!open) {
      open = { files: [], tokens: 0 };
      partitions.push(open);
    }
    open.files.push(...leafFiles(unit));
    open.tokens += unit.tokens;
  };
  for (const unit of tree) place(unit);
  return partitions;
}

function leafFiles(unit) {
  return unit.children ? unit.children.flatMap(leafFiles) : unit.files;
}

/**
 * @param {{ files: Array<{ path: string, text: string }>, limitTokens: number,
 *   tokensOf: (file: { path: string, text: string }) => number }} args
 *   `limitTokens` is what one request has left for source once the shared
 *   prefix is counted.
 * @returns {{ partitions: Array<{ id: string, files: string[], tokens: number }>,
 *   notReviewed: string[] }} every input path is in exactly one partition or
 *   in `notReviewed` (a file no partition can hold).
 */
export function partitionFiles({ files, limitTokens, tokensOf }) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : 1));
  const paths = sorted.map((file) => file.path);
  const tokens = new Map(sorted.map((file) => [file.path, tokensOf(file)]));
  const graph = importGraph(sorted);
  const atoms = [...components(paths, pairEdges(paths, graph)).values()].map(
    (members) => buildAtom(members, tokens, limitTokens),
  );
  const packed = pack(
    buildTree(
      atoms.filter((atom) => atom.files.length > 0),
      graph,
    ),
    limitTokens,
  );
  return {
    partitions: packed.map((partition, index) => ({
      id: `P${index + 1}`,
      files: [...partition.files].sort(),
      tokens: partition.tokens,
    })),
    notReviewed: atoms.flatMap((atom) => atom.shed).sort(),
  };
}

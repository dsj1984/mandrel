/**
 * resolve-selection.js — turns a QA harness selector into a concrete,
 * deterministic scenario set under the project's feature folders:
 *
 *   - `feature:<id>` — one file whose stem, folder-relative path or
 *     repo-relative path equals `id` (case-insensitive; ambiguity throws);
 *   - `tag:<expression>` — scenarios satisfying a cucumber-style
 *     `@tag` / and / or / not / parens expression;
 *   - `domain:<name>` — every scenario at or below `<folder>/<name>/`, in
 *     every feature folder.
 *
 * Output is sorted by `(file, line)` so re-runs scope the identical set.
 */

import path from 'node:path';

import { listFeatureFiles, scanBddScenarios } from '../bdd-scenario-scanner.js';
import { toPosix } from '../util/paths.js';

function relFrom(root, file) {
  return toPosix(path.relative(root, file));
}

/** The case-insensitive form a feature id is compared in. */
function stem(relPath) {
  return toPosix(relPath)
    .replace(/\.feature$/i, '')
    .toLowerCase();
}

/**
 * @returns {{ type: string, value?: string }}
 */
function classifyToken(raw) {
  if (raw === '(' || raw === ')') {
    return { type: raw };
  }
  if (raw.startsWith('@')) {
    return { type: 'tag', value: raw };
  }
  const lower = raw.toLowerCase();
  if (lower === 'and' || lower === 'or' || lower === 'not') {
    return { type: lower };
  }
  throw new Error(
    `[resolve-selection] unknown operator "${raw}" in tag expression`,
  );
}

/**
 * @returns {Array<{ type: string, value?: string }>}
 */
function tokenizeTagExpression(expression) {
  const tokens = [];
  const re = /\s*(\(|\)|@[\w-]+|[A-Za-z]+)/g;
  let lastIndex = 0;
  for (
    let match = re.exec(expression);
    match !== null;
    match = re.exec(expression)
  ) {
    const between = expression.slice(lastIndex, match.index).trim();
    if (between.length > 0) {
      throw new Error(
        `[resolve-selection] unexpected token "${between}" in tag expression`,
      );
    }
    lastIndex = re.lastIndex;
    tokens.push(classifyToken(match[1]));
  }
  const tail = expression.slice(lastIndex).trim();
  if (tail.length > 0) {
    throw new Error(
      `[resolve-selection] unexpected token "${tail}" in tag expression`,
    );
  }
  return tokens;
}

/**
 * Recursive descent:
 *
 *   expr   := term  ( 'or'  term  )*
 *   term   := factor( 'and' factor)*
 *   factor := 'not' factor | '(' expr ')' | tag
 *
 * Tag atoms match case-insensitively (with the leading `@`).
 *
 * @returns {(tags: Set<string>) => boolean}
 */
export function parseTagExpression(expression) {
  if (typeof expression !== 'string' || expression.trim().length === 0) {
    throw new Error(
      '[resolve-selection] tag expression must be a non-empty string',
    );
  }
  const tokens = tokenizeTagExpression(expression);
  let pos = 0;

  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseExpr() {
    let left = parseTerm();
    while (peek() && peek().type === 'or') {
      next();
      const right = parseTerm();
      const l = left;
      left = (tags) => l(tags) || right(tags);
    }
    return left;
  }

  function parseTerm() {
    let left = parseFactor();
    while (peek() && peek().type === 'and') {
      next();
      const right = parseFactor();
      const l = left;
      left = (tags) => l(tags) && right(tags);
    }
    return left;
  }

  function parseFactor() {
    const tok = peek();
    if (!tok) {
      throw new Error('[resolve-selection] unexpected end of tag expression');
    }
    if (tok.type === 'not') {
      next();
      const operand = parseFactor();
      return (tags) => !operand(tags);
    }
    if (tok.type === '(') {
      next();
      const inner = parseExpr();
      const close = next();
      if (!close || close.type !== ')') {
        throw new Error('[resolve-selection] missing closing parenthesis');
      }
      return inner;
    }
    if (tok.type === 'tag') {
      next();
      const wanted = tok.value.toLowerCase();
      return (tags) => tags.has(wanted);
    }
    throw new Error(
      `[resolve-selection] unexpected token "${tok.type}" in tag expression`,
    );
  }

  const predicate = parseExpr();
  if (pos !== tokens.length) {
    throw new Error('[resolve-selection] trailing tokens in tag expression');
  }
  return predicate;
}

/**
 * @param {{ tags?: string[] }} scenario
 * @returns {Set<string>}
 */
function tagSetOf(scenario) {
  return new Set((scenario.tags ?? []).map((t) => t.toLowerCase()));
}

/**
 * Sorted, and each scenario once: one feature folder may sit inside another.
 *
 * @param {Array<{ file: string, line: number }>} scenarios
 * @returns {Array<object>}
 */
export function sortScenarios(scenarios) {
  const byPlace = new Map(scenarios.map((s) => [`${s.file}:${s.line}`, s]));
  return [...byPlace.values()].sort((a, b) =>
    a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1,
  );
}

const SELECTOR_RE = /^(feature|tag|domain):([\s\S]*\S)/;

/**
 * @param {string} raw `feature:<id>`, `tag:<expression>` or `domain:<name>`.
 * @returns {{ kind: 'feature'|'tag'|'domain', value: string }}
 */
function parseSelector(raw) {
  const match = SELECTOR_RE.exec(raw);
  if (!match) {
    throw new Error(
      `[resolve-selection] "${raw}" is not a selector; use feature:<id>, ` +
        'tag:<expression> or domain:<name>',
    );
  }
  return { kind: match[1], value: match[2].trim() };
}

/**
 * @param {{ featureRoots: string[], repoRoot: string, selector: string }} args
 *   Absolute paths; `selector` as {@link parseSelector} reads it.
 * @param {{ logger?: object }} [opts]
 * @returns {Array<{ file: string, line: number, scenarioTitle: string, tags: string[] }>}
 * @throws {Error} on a bad selector, an ambiguous id, or no matching scenario.
 */
export function resolveSelection({ featureRoots, repoRoot, selector }, opts) {
  const { kind, value } = parseSelector(selector);
  const matches = MATCHERS[kind](value, { featureRoots, repoRoot, opts });
  const scenarios = sortScenarios(
    scanBddScenarios({ featureRoots, ...opts }).filter(matches),
  );
  if (scenarios.length === 0) {
    throw new Error(
      `[resolve-selection] no scenarios matched "${selector}" under ` +
        featureRoots.map((root) => relFrom(repoRoot, root)).join(', '),
    );
  }
  return scenarios;
}

const MATCHERS = { feature: inFeature, tag: withTags, domain: inDomain };

function inFeature(id, { featureRoots, repoRoot, opts }) {
  const file = findFeature(id, { featureRoots, repoRoot, opts });
  return (scenario) => scenario.file === file;
}

/** A repo-relative path names one file, so it settles any ambiguity. */
function findFeature(id, { featureRoots, repoRoot, opts }) {
  const want = stem(id);
  const files = [...new Set(listFeatureFiles(featureRoots, opts))].sort();
  const exact = files.find((file) => stem(relFrom(repoRoot, file)) === want);
  if (exact) return exact;
  const matched = files.filter(
    (file) =>
      stem(path.basename(file)) === want ||
      featureRoots.some((root) => stem(relFrom(root, file)) === want),
  );
  if (matched.length > 1) {
    throw new Error(
      `[resolve-selection] feature id "${id}" is ambiguous; it matches ` +
        `${matched.map((file) => relFrom(repoRoot, file)).join(', ')}. ` +
        'Use one of these paths as the id.',
    );
  }
  return matched[0];
}

function withTags(expression) {
  const predicate = parseTagExpression(expression);
  return (scenario) => predicate(tagSetOf(scenario));
}

function inDomain(name, { featureRoots }) {
  // Trailing slash so "billing" never matches "billing-archive/".
  const prefix = `${toPosix(name).replace(/\/+$/, '')}/`;
  return ({ file }) =>
    featureRoots.some((root) => relFrom(root, file).startsWith(prefix));
}

/** Every folder between a feature folder and the file, outermost first. */
function domainsOf(rel) {
  const dirs = rel.startsWith('../') ? [] : rel.split('/').slice(0, -1);
  return dirs.map((_, i) => dirs.slice(0, i + 1).join('/'));
}

const sortedSet = (values) => [...new Set(values)].sort();

/**
 * What a sweep can be scoped to, each list sorted. Features are repo-relative
 * paths, so every one is a selector on its own.
 *
 * @param {{ featureRoots: string[], repoRoot: string }} args
 * @param {{ logger?: object }} [opts]
 * @returns {{ features: string[], domains: string[], tags: string[] }}
 */
export function listSelectable({ featureRoots, repoRoot }, opts) {
  const scenarios = scanBddScenarios({ featureRoots, ...opts });
  return {
    features: sortedSet(scenarios.map((s) => relFrom(repoRoot, s.file))),
    domains: sortedSet(
      scenarios.flatMap((s) =>
        featureRoots.flatMap((root) => domainsOf(relFrom(root, s.file))),
      ),
    ),
    tags: sortedSet(scenarios.flatMap((s) => s.tags)),
  };
}

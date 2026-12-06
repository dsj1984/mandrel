// Deterministic pre-classification: comments an agent must never judge.

const DIRECTIVE_RE = new RegExp(
  `^(?:${[
    'eslint',
    'biome-ignore',
    'prettier-ignore',
    'dprint-ignore',
    'oxlint',
    'deno-(?:lint|fmt)',
    'jshint',
    'jslint',
    'globals? ',
    'c8 ignore',
    'v8 ignore',
    'istanbul ignore',
    'node:coverage',
    'pragma:',
    '@ts-(?:check|nocheck|ignore|expect-error)',
    '@jsx',
    '@flow',
    '@noflow',
    '@vite-ignore',
    '@refresh ',
    'webpack[A-Z]',
    '[#@]?__(?:PURE|NO_SIDE_EFFECTS)__',
    '[#@]? ?source(?:Mapping)?URL=',
    '<(?:reference|amd-)',
    '#?(?:end)?region\\b',
    'shellcheck ',
    'yamllint ',
    'markdownlint-',
    'knip-ignore',
    'cspell:',
    'spell-checker:',
  ].join('|')})`,
);
const LICENSE_RE =
  /@license|@preserve|SPDX-License-Identifier|\bcopyright\s+(?:\(c\)|©|\d{4})/i;

/**
 * The comment's prose with its delimiters and JSDoc gutters stripped.
 * @param {string} text
 */
export function commentBody(text) {
  return text
    .replace(/^\/\*+!?|\*+\/$/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s*(?:\/\/+|#+|\*(?!\/))?\s?/, ''))
    .join('\n')
    .trim();
}

/** A merged `//` or `#` run is a directive when any of its lines is one. */
function directiveLines(text) {
  return /^(?:\/\/|#)/.test(text)
    ? text.split('\n').map(commentBody)
    : [commentBody(text)];
}

/**
 * @param {string} text the comment block as it appears in source
 * @returns {'directive' | 'license' | 'empty' | null}
 */
export function preclassify(text) {
  const body = commentBody(text);
  if (body === '') return 'empty';
  if (text.startsWith('/*!') || LICENSE_RE.test(body)) return 'license';
  return directiveLines(text).some((line) => DIRECTIVE_RE.test(line))
    ? 'directive'
    : null;
}

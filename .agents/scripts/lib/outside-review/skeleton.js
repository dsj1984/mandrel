/**
 * The codebase skeleton: one markdown artifact, byte-identical across runs on
 * the same tree. No timestamp, no absolute path, every list sorted.
 */

import path from 'node:path';

import { languageOf, parseJs } from '../comments/inventory.js';
import { buildGraph } from '../import-graph.js';
import { globMatcher } from '../util/glob-match.js';

const TREE_DEPTH = 4;
const VERBATIM_MAX_CHARS = 12_000;

const isVerbatim = globMatcher(
  [
    'AGENTS.md',
    'CLAUDE.md',
    'docs/decisions.md',
    'docs/architecture.md',
    'package.json',
    '.github/workflows/*.{yml,yaml}',
    '**/schema.prisma',
    '**/migrations/**/*.sql',
    '**/*.graphql',
    '**/openapi.*',
  ],
  { dot: true },
);

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

/** Source up to where `body` opens, so no implementation is carried. */
function head(source, node, body) {
  return oneLine(source.slice(node.start, body ? body.start : node.end));
}

function memberSignatures(source, classBody) {
  return classBody.body
    .filter((member) => member.type.endsWith('Method') && member.body)
    .map((member) => ({
      line: member.loc.start.line,
      text: `  ${head(source, member, member.body)}`,
    }));
}

function declaratorSignature(source, kind, declarator) {
  const body = declarator.init?.body;
  const text = body
    ? oneLine(source.slice(declarator.start, body.start))
    : oneLine(source.slice(declarator.id.start, declarator.id.end));
  return { line: declarator.loc.start.line, text: `export ${kind} ${text}` };
}

function declarationSignatures(source, node, declaration) {
  if (declaration.type === 'VariableDeclaration') {
    return declaration.declarations.map((declarator) =>
      declaratorSignature(source, declaration.kind, declarator),
    );
  }
  const line = node.loc.start.line;
  if (declaration.type === 'ClassDeclaration') {
    return [
      { line, text: head(source, node, declaration.body) },
      ...memberSignatures(source, declaration.body),
    ];
  }
  return [{ line, text: head(source, node, declaration.body) }];
}

function exportSignatures(source, node) {
  if (node.type === 'ExportAllDeclaration') {
    return [{ line: node.loc.start.line, text: head(source, node, null) }];
  }
  if (node.type === 'ExportNamedDeclaration') {
    return node.declaration
      ? declarationSignatures(source, node, node.declaration)
      : [{ line: node.loc.start.line, text: head(source, node, null) }];
  }
  if (node.type !== 'ExportDefaultDeclaration') return [];
  const declaration = node.declaration;
  if (/^(?:Function|Class)Declaration$/.test(declaration.type)) {
    return declarationSignatures(source, node, declaration);
  }
  return [{ line: node.loc.start.line, text: 'export default (expression)' }];
}

/**
 * @returns {Array<{ line: number, text: string }>|null} `null` when the file
 *   does not parse.
 */
function fileSignatures(file) {
  let ast;
  try {
    ast = parseJs(file.text, file.path);
  } catch {
    return null;
  }
  return ast.program.body.flatMap((node) => exportSignatures(file.text, node));
}

function collapsedKey(file) {
  const parts = file.split('/');
  return parts.length > TREE_DEPTH
    ? `${parts.slice(0, TREE_DEPTH).join('/')}/`
    : null;
}

/** Files past the depth limit fold into their ancestor, except a parse failure. */
function renderTree(files, failed) {
  const lines = [];
  const folded = new Map();
  for (const file of files) {
    const key = failed.has(file.path) ? null : collapsedKey(file.path);
    if (key) folded.set(key, (folded.get(key) ?? 0) + 1);
    else
      lines.push(
        failed.has(file.path) ? `${file.path} (parse failed)` : file.path,
      );
  }
  for (const [key, count] of folded) lines.push(`${key}… (${count} files)`);
  return lines.sort().map((line) => `- ${line}`);
}

function renderGraph(files) {
  const sources = new Map(
    files
      .filter((file) => file.path.endsWith('.js'))
      .map((file) => [path.resolve('/', file.path), file.text]),
  );
  const graph = buildGraph([...sources.keys()], path.resolve('/'), {
    readFile: (abs) => sources.get(abs),
  });
  return [...graph]
    .filter(([, edges]) => edges.length > 0)
    .map(([node, edges]) => `- ${node} -> ${edges.join(', ')}`);
}

function renderVerbatim(file) {
  const cut = file.text.length > VERBATIM_MAX_CHARS;
  const text = cut ? file.text.slice(0, VERBATIM_MAX_CHARS) : file.text;
  const note = cut
    ? `\n… truncated, ${file.text.length - VERBATIM_MAX_CHARS} characters omitted`
    : '';
  return {
    whole: !cut,
    text,
    block: `### ${file.path}\n\n~~~\n${text}\n~~~${note}`,
  };
}

const section = (title, lines) =>
  `## ${title}\n\n${lines.length > 0 ? lines.join('\n') : '_None._'}`;

/**
 * @param {Array<{ path: string, text: string }>} files payload files, sorted
 * @returns {{ markdown: string,
 *   segments: Array<{ path: string, line: number, text: string }>,
 *   whole: string[] }} `segments` is the file-derived text for the secret
 *   scan; `whole` names the files carried verbatim and uncut.
 */
export function buildSkeleton(files) {
  const failed = new Set();
  const segments = [];
  const whole = [];
  const declarations = [];
  const verbatim = [];
  for (const file of files) {
    if (languageOf(file.path) === 'js') {
      const signatures = fileSignatures(file);
      if (signatures === null) failed.add(file.path);
      else if (signatures.length > 0) {
        declarations.push(
          `### ${file.path}\n`,
          ...signatures.map((s) => `- L${s.line}: ${s.text}`),
          '',
        );
        segments.push(...signatures.map((s) => ({ path: file.path, ...s })));
      }
    }
    if (isVerbatim(file.path)) {
      const rendered = renderVerbatim(file);
      verbatim.push(rendered.block, '');
      segments.push({ path: file.path, line: 1, text: rendered.text });
      if (rendered.whole) whole.push(file.path);
    }
  }
  const markdown = [
    '# Codebase skeleton',
    section('File tree', renderTree(files, failed)),
    section('Import graph', renderGraph(files)),
    section('Exported declarations', declarations),
    section('Verbatim files', verbatim),
  ].join('\n\n');
  return { markdown: `${markdown.trimEnd()}\n`, segments, whole };
}

/**
 * `matchWebSurface` decides whether a change touches a screen, for the
 * handoff's app check and planning's `/prototype` offer. Two arms: a probe of
 * the project's own checkout, and the `webSurface.filePatterns` globs in
 * `audit-rules.json`. Both fail open.
 */

import assert from 'node:assert/strict';
import fs, { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import Ajv from 'ajv';

import {
  _resetWebSurfaceCache,
  matchesAnyFilePattern,
  matchWebSurface,
} from '../../.agents/scripts/lib/audit-suite/selector.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

/** The project-level arm of the shared screen test. */
const hasWebSurface = (args) => matchWebSurface(args).webSurface;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMAS_ROOT = path.join(HERE, '..', '..', '.agents', 'schemas');
const rules = JSON.parse(
  readFileSync(path.join(SCHEMAS_ROOT, 'audit-rules.json'), 'utf8'),
);
const schema = JSON.parse(
  readFileSync(path.join(SCHEMAS_ROOT, 'audit-rules.schema.json'), 'utf8'),
);

function fixtureRoot(files = {}) {
  const root = makeTempDir('mandrel-websurface-');
  for (const [rel, contents] of Object.entries(files)) {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, contents);
  }
  _resetWebSurfaceCache();
  return root;
}

// First in the file: the manifest reader caches its first successful read.
test('paths: an unreadable manifest is indeterminate and fails open', () => {
  const read = fs.readFileSync;
  mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (String(file).endsWith('audit-rules.json')) throw new Error('EACCES');
    return read(file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    const files = ['lib/a.js'];
    const capable = matchWebSurface({ files, hasWebSurfaceFn: () => true });
    assert.equal(capable.indeterminate, true);
    assert.equal(capable.detected, true);
    const flat = matchWebSurface({ files, hasWebSurfaceFn: () => false });
    assert.equal(flat.detected, false, 'a project with no frontend stays out');
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('probe: THIS repo has a web surface — the board page', () => {
  _resetWebSurfaceCache();
  // `mandrel ui` ships a rendered page (lib/cli/ui/board.html and .css).
  assert.equal(hasWebSurface({ config: null }), true);
});

test('probe signal 1: configured planning.navigation routeGlobs mark the project web-capable', () => {
  const root = fixtureRoot({ 'package.json': JSON.stringify({ name: 'cli' }) });
  const config = {
    planning: { navigation: { routeGlobs: ['app/routes/**'] } },
  };
  assert.equal(hasWebSurface({ config, projectRoot: root }), true);
});

test('probe signal 2: a declared web-framework dependency marks the project web-capable', () => {
  const root = fixtureRoot({
    'package.json': JSON.stringify({
      name: 'consumer',
      dependencies: { react: '^18.0.0', mandrel: '^2.0.0' },
    }),
  });
  assert.equal(hasWebSurface({ config: null, projectRoot: root }), true);
});

test('probe signal 2: a scoped web-framework dependency matches segment-wise', () => {
  const root = fixtureRoot({
    'package.json': JSON.stringify({
      name: 'consumer',
      devDependencies: { '@angular/core': '^17.0.0' },
    }),
  });
  assert.equal(hasWebSurface({ config: null, projectRoot: root }), true);
});

test('probe signal 3: a tracked .html file marks the project web-capable', () => {
  const root = fixtureRoot({
    'package.json': JSON.stringify({ name: 'consumer' }),
    'public/index.html': '<!doctype html><title>x</title>',
  });
  assert.equal(hasWebSurface({ config: null, projectRoot: root }), true);
});

test('probe: a .css under a test directory is NOT a web surface', () => {
  const root = fixtureRoot({
    'package.json': JSON.stringify({ name: 'cli' }),
    'tests/fixtures/snapshot.css': 'body{}',
    'src/index.js': 'export default 1;',
  });
  assert.equal(hasWebSurface({ config: null, projectRoot: root }), false);
});

test('probe: a .tsx in the synced .agents/ payload is NOT a web surface', () => {
  const root = fixtureRoot({
    'package.json': JSON.stringify({ name: 'cli' }),
    '.agents/mods/mandrel-status/hooks/register.tsx': 'export {};',
    'src/index.js': 'export default 1;',
  });
  assert.equal(hasWebSurface({ config: null, projectRoot: root }), false);
});

test('probe: a Node-only consumer is not web-capable', () => {
  const root = fixtureRoot({
    'package.json': JSON.stringify({
      name: 'cli',
      dependencies: { picomatch: '^4.0.0' },
      devDependencies: { '@biomejs/biome': '^1.0.0' },
    }),
    'bin/cli.js': '#!/usr/bin/env node\n',
  });
  assert.equal(hasWebSurface({ config: null, projectRoot: root }), false);
});

// Fail-open: an indeterminate probe treats the project as web-capable.
// An extra app check is recoverable; a silently skipped one is not.

test('probe: an unparseable package.json is indeterminate and fails open', () => {
  const root = fixtureRoot({ 'package.json': '{ this is not json' });
  assert.equal(hasWebSurface({ config: null, projectRoot: root }), true);
});

test('probe: an unreadable project root is indeterminate and fails open', () => {
  const root = path.join(tmpdir(), 'mandrel-websurface-does-not-exist-4579');
  _resetWebSurfaceCache();
  // No package.json (ENOENT — determinate "no declaration") and no readable
  // root for the scan (indeterminate) ⇒ fail open.
  assert.equal(hasWebSurface({ config: null, projectRoot: root }), true);
});

test('probe: an absent package.json alone does not fail open — the scan decides', () => {
  const root = fixtureRoot({ 'src/index.js': 'export default 1;' });
  // ENOENT is determinate: there is no declaration, so there is no signal.
  // The file scan then finds no web asset, and the project is Node-only.
  assert.equal(hasWebSurface({ config: null, projectRoot: root }), false);
});

const WEB_CAPABLE = Object.freeze({ hasWebSurfaceFn: () => true });

test('paths: the shipped web-surface globs are exactly these 20', () => {
  assert.deepEqual(rules.webSurface.filePatterns, [
    '**/*.html',
    '**/*.astro',
    '**/components/**/*.{js,jsx,ts,tsx,vue,svelte}',
    '**/app/**/{page,layout,route,head,default,template,loading,error,not-found}.{js,jsx,ts,tsx}',
    '**/pages/**/*.{js,jsx,ts,tsx,vue}',
    '**/routes/**/*.{jsx,tsx,vue,svelte}',
    '**/frontend/**/*.js',
    '**/sitemap*',
    '**/robots*',
    '**/app/**/{page,layout,route,head,default,template,loading,error,not-found,opengraph-image,twitter-image}.{js,jsx,ts,tsx}',
    '**/components/**/*.{tsx,jsx,vue,svelte}',
    '**/styles/**',
    '**/*.css',
    '**/*.{scss,sass,less}',
    '**/tailwind.config.{js,ts,cjs,mjs}',
    '**/theme/**',
    '**/tokens/**',
    '**/design-system/**',
    '**/playwright.config.{js,ts,cjs,mjs}',
    '**/cypress.config.{js,ts,cjs,mjs}',
  ]);
});

test('paths: a file under each web surface is detected, a backend file is not', () => {
  const screens = [
    'app/blog/[slug]/page.tsx',
    'app/sitemap.ts',
    'design-system/tokens.css',
    'pages/about.jsx',
    'playwright.config.ts',
    'public/index.html',
    'src/components/ui/Button.tsx',
    'src/routes/dashboard.tsx',
    'tailwind.config.ts',
  ];
  const match = matchWebSurface({
    files: [...screens, '.agents/scripts/deliver-run.js', 'docs/guide.md'],
    ...WEB_CAPABLE,
  });
  assert.equal(match.detected, true);
  assert.deepEqual(match.matchedPaths, screens);

  const backend = matchWebSurface({ files: ['lib/a.js'], ...WEB_CAPABLE });
  assert.equal(backend.detected, false);
  assert.equal(backend.indeterminate, false);
});

test('paths: an unknown change set is indeterminate and fails open', () => {
  const match = matchWebSurface({ files: null, ...WEB_CAPABLE });
  assert.equal(match.indeterminate, true);
  assert.equal(match.detected, true);
});

test('matchesAnyFilePattern: pinned single-glob behaviour', () => {
  const matches = (pattern, file) => matchesAnyFilePattern([pattern], [file]);
  assert.equal(matches('**.js', 'bundlejs'), false);
  assert.equal(matches('**/*.lock', 'yarn.lock'), true);
  assert.equal(matches('**/auth/*.js', 'src/auth/login.js'), true);
  assert.equal(matches('*.md', 'README.md'), true);
});

test('matchesAnyFilePattern: returns true when any pattern matches any file', () => {
  assert.equal(
    matchesAnyFilePattern(['*.ts', 'src/**/*.js'], ['src/lib/foo.js']),
    true,
  );
  assert.equal(matchesAnyFilePattern(['*.ts'], ['foo.js']), false);
  assert.equal(matchesAnyFilePattern([], ['foo.js']), false);
});

test('audit-rules.json validates against its schema and holds no per-lens entries', () => {
  const ajv = new Ajv({ strict: false });
  const validate = ajv.compile(schema);
  assert.equal(
    validate(rules),
    true,
    `validation errors: ${JSON.stringify(validate.errors, null, 2)}`,
  );
  assert.deepEqual(Object.keys(rules).sort(), [
    'sensitivePaths',
    'version',
    'webSurface',
  ]);
  assert.equal(validate({ ...rules, audits: {} }), false);
});

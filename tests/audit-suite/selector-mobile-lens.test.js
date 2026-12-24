/**
 * Contract tests for the `audit-mobile` lens: mobile and tablet UX is the one
 * concern the suite used to carry as a single unowned line inside
 * `audit-ux-ui` ("Check layouts at mobile, tablet, and desktop breakpoints"),
 * with no detectors, no runtime pass, and no dimension of its own.
 *
 * The body contract is locked here: the four neighbouring lenses keep their
 * concerns (accessibility owns the WCAG verdict, ux-ui the design system,
 * performance the vitals, quality the generic test verdicts), the verification
 * dimension keeps its coverage-vs-effectiveness split, and the runtime pass
 * resolves its target from config rather than a hardcoded URL.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LENS_PATH = path.resolve(
  HERE,
  '..',
  '..',
  '.agents',
  'workflows',
  'audit-mobile.md',
);
const lens = fs.readFileSync(LENS_PATH, 'utf8');
// The runtime-pass scaffold — target resolution, route sampling, median-of-3 —
// is written once in the shared lens core and cited by the lens,
// so the config-not-hardcoded-URL contract is asserted where it now lives.
const LENS_CORE_PATH = path.resolve(
  HERE,
  '..',
  '..',
  '.agents',
  'workflows',
  'helpers',
  'audit-lens-core.md',
);
const lensCore = fs.readFileSync(LENS_CORE_PATH, 'utf8');

test('lens: names all four of its dimensions', () => {
  for (const dimension of [
    'Layout & Viewport',
    'Touch Ergonomics',
    'Responsive Assets',
    'Mobile Verification',
  ]) {
    assert.ok(
      lens.includes(dimension),
      `lens omits the ${dimension} dimension`,
    );
  }
});

test('lens: defers each neighbouring lens its own concern', () => {
  for (const neighbour of [
    'audit-accessibility',
    'audit-ux-ui',
    'audit-performance',
    'audit-quality',
  ]) {
    assert.ok(lens.includes(neighbour), `lens never defers to ${neighbour}`);
  }
  // The WCAG target-size verdict is the sharpest overlap: this lens measures
  // the control, the accessibility lens rules on it.
  assert.match(lens, /2\.5\.8/);
});

test('lens: splits mobile verification into coverage and effectiveness', () => {
  assert.match(lens, /\*\*Coverage —/);
  assert.match(lens, /\*\*Effectiveness —/);
  // A green mobile project whose assertions are viewport-agnostic is the
  // finding the effectiveness half exists to catch.
  assert.match(lens, /false-confidence/);
});

test('lens: discovers a responsive baseline before detecting against it', () => {
  const step0 = lens.indexOf('## Step 0');
  const step1 = lens.indexOf('## Step 1');
  assert.ok(step0 !== -1, 'lens has no Step 0 baseline discovery');
  assert.ok(step0 < step1, 'baseline discovery must precede detection');
  assert.match(lens, /no responsive baseline declared/);
});

test('lens: resolves its runtime target from config, never a hardcoded URL', () => {
  // The lens cites the scaffold rather than restating it — and must not have
  // grown a second copy of the resolution it delegates.
  assert.match(lens, /audit-lens-core\.md#runtime-pass/);
  assert.doesNotMatch(lens, /resolveQaEnvironment/);
  assert.match(lensCore, /qa-ledger\.js start --mode explore --env/);
  assert.match(lensCore, /qa\.environments/);
  for (const text of [lens, lensCore]) {
    assert.ok(
      !/localhost:\d/.test(text),
      'neither the lens nor the scaffold may carry a hardcoded localhost target',
    );
  }
  // Emulation is corroboration, not a device certification.
  assert.match(lens, /emulated viewport is not a device/i);
});

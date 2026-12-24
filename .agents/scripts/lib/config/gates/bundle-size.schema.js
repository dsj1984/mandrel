/* node:coverage ignore file -- AJV schema declaration (data-as-code) */

import { GATE_TOLERANCE_DEFAULTS, gateBase } from './shared.js';

const BUNDLE_DECLARATION = {
  type: 'object',
  description: 'One built artifact the bundle-size gate weighs.',
  required: ['name', 'path'],
  properties: {
    name: {
      type: 'string',
      minLength: 1,
      description: 'Label the rollup row is keyed by.',
    },
    path: {
      type: 'string',
      minLength: 1,
      description: 'Glob or path of the built artifact to measure.',
    },
  },
  additionalProperties: false,
};

export const BUNDLE_SIZE_GATE = {
  type: 'object',
  description:
    'Built-artifact size ratchet for web targets. Off by default — it needs declared bundles.',
  properties: {
    ...gateBase({
      enabled: false,
      baselinePath: 'baselines/bundle-size.json',
      tolerance: GATE_TOLERANCE_DEFAULTS['bundle-size'],
      floors: { '*': {} },
    }),
    bundles: {
      type: 'array',
      items: BUNDLE_DECLARATION,
      description:
        'The artifacts to weigh. Empty means the gate has nothing to do. To cap the size of one, put its name in a component (`"components": { "app": ["app"] }`) and set that component\'s floor in KB: `"floors": { "app": { "totalKb": 200, "gzippedKb": 60 } }`.',
      default: [],
    },
  },
  additionalProperties: false,
};

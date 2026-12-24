/* node:coverage ignore file -- AJV schema declaration (data-as-code); flat literal helpers shared by per-gate sub-schemas */

import { SHELL_INJECTION_PATTERN_STRING } from '../../config-schema-shared.js';

export const SAFE_STRING = {
  type: 'string',
  not: { pattern: SHELL_INJECTION_PATTERN_STRING },
};

export const LIST_OR_EXTENDER_OF_STRINGS = {
  oneOf: [
    { type: 'array', items: { type: 'string' } },
    {
      type: 'object',
      properties: {
        append: { type: 'array', items: { type: 'string' } },
        prepend: { type: 'array', items: { type: 'string' } },
      },
      additionalProperties: false,
    },
  ],
};

const absolute = (value) => Object.freeze({ kind: 'absolute', value });
const percent = (value) => Object.freeze({ kind: 'percent', value });

/**
 * What a declared gate with no `tolerance` is judged by. The schemas publish
 * these as defaults and the resolver fills them in.
 */
export const GATE_TOLERANCE_DEFAULTS = Object.freeze({
  coverage: absolute(0),
  crap: absolute(0.05),
  mutation: percent(0),
  'bundle-size': percent(0),
  duplication: absolute(1),
});

const TOLERANCE_SCHEMA = {
  type: 'object',
  description:
    'How far a baseline row may worsen from its row on the base ref before the gate fails: a worsened axis is tolerated while it moved by less than this. Unset, the default applies; to report without failing, set a large value (floors still hold). It never softens a floor or `newFileMinimum`.',
  required: ['kind', 'value'],
  properties: {
    kind: {
      type: 'string',
      enum: ['absolute', 'percent'],
      description:
        "Whether `value` is raw metric units (`absolute`) or a percentage of the base row's value (`percent`). Under `percent`, any rise from a base value of 0 fails.",
    },
    value: {
      type: 'number',
      minimum: 0,
      description:
        'The tolerance magnitude. 0 means any worsening fails the gate.',
    },
  },
  additionalProperties: false,
};

/**
 * `"*"` is optional: the resolver injects the framework default when absent.
 */
const FLOORS_SCHEMA = {
  type: 'object',
  description:
    'Component-keyed absolute floors: `{ "<component>": { "<metric>": number } }` — the threshold half of the component mapping whose membership half is `components`. `"*"` is the project-wide catch-all component; the metric keyset is open so per-rollup keys flow through without each gate enumerating them. Floors are absolute — unlike `tolerance`, they are enforced regardless of the baseline.',
  additionalProperties: {
    type: 'object',
    additionalProperties: { type: 'number' },
  },
};

const COMPONENTS_SCHEMA = {
  type: 'object',
  description:
    'Component-keyed membership map — the membership half of the component mapping whose threshold half is `floors`: component name to the glob list whose rows roll up under it (matched against the row key: the file path, or the bundle name for bundle-size). `check-baselines` reports one rollup per component that matches a row and holds it to `floors.<component>`, falling back to `floors["*"]`. Defaults to `{ "*": ["**"] }` at the resolver layer.',
  additionalProperties: {
    type: 'array',
    items: { type: 'string', minLength: 1 },
  },
};

function baselinePathSchema(path) {
  if (path === null) return {};
  return {
    baselinePath: {
      ...SAFE_STRING,
      minLength: 1,
      description:
        "Repo-root-relative path to the gate's committed baseline artifact.",
      ...(path === undefined ? {} : { default: path }),
    },
  };
}

/**
 * Shape is shared; each gate supplies its own `default` annotations. A
 * `baselinePath` of `null` leaves that key out, for a gate that commits none.
 *
 * @param {{ enabled?: boolean, baselinePath?: string | null,
 *   tolerance?: object, floors?: object }} [defaults]
 * @returns {object} A fresh fragment.
 */
export function gateBase(defaults = {}) {
  return {
    enabled: {
      type: 'boolean',
      description:
        'When false, the checker exits 0 with a skip line and the gate is reported as `skipped`, never omitted.',
      ...(defaults.enabled === undefined ? {} : { default: defaults.enabled }),
    },
    ...baselinePathSchema(defaults.baselinePath),
    tolerance: {
      ...TOLERANCE_SCHEMA,
      ...(defaults.tolerance === undefined
        ? {}
        : { default: defaults.tolerance }),
    },
    floors: {
      ...FLOORS_SCHEMA,
      ...(defaults.floors === undefined ? {} : { default: defaults.floors }),
    },
    components: COMPONENTS_SCHEMA,
  };
}

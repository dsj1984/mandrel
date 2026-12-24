/**
 * Contract tests over the audit lens *prose*.
 *
 * The lens markdown is executable in the only sense that matters: it is the
 * prompt an auditor runs on. When the prose documents a narrower severity
 * vocabulary than the code recognises, the lens grades findings the pipeline
 * then discards — and no code test can catch it, because the defect is in the
 * instructions rather than the parser.
 *
 * So these assert three things the prose must keep saying:
 *
 *  1. Every level of the canonical scale appears in every place a lens is told
 *     what to grade on, and no place offers a truncated list (AC-1).
 *  2. The architecture and quality lenses carry the dead-wiring mandate, naming
 *     both of its concrete shapes (AC-7).
 *  3. `ci-remediation.md` defines the capacity verdict and still forbids
 *     rerunning to green under every verdict (AC-8).
 *  4. A scanner snippet never reports an installed scanner as missing because
 *     it found something, and asks `gh run list` for fields that exist.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { SEVERITIES } from '../../.agents/scripts/lib/findings/severity.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

const read = (rel) => readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const SEVERITY_VOCABULARY_SURFACES = [
  '.agents/workflows/helpers/audit-lens-core.md',
  '.agents/agents/auditor.md',
];

describe('the severity vocabulary is one vocabulary (Story #4877, AC-1)', () => {
  for (const surface of SEVERITY_VOCABULARY_SURFACES) {
    it(`${surface} documents every canonical level`, () => {
      const text = read(surface).toLowerCase();
      for (const level of SEVERITIES) {
        assert.ok(
          text.includes(`**${level}**`),
          `${surface} does not define the "${level}" level. A lens cannot grade ` +
            'on a level its instructions never mention, and the code treats ' +
            'anything outside SEVERITIES as no severity at all.',
        );
      }
    });

    it(`${surface} offers the full scale in its finding-block skeleton`, () => {
      const text = read(surface);
      assert.ok(
        text.includes('[Critical | High | Medium | Low | Info]'),
        `${surface}'s Severity field must offer all five levels — a truncated ` +
          'list is what taught lenses to invent below-Low words that parse as ' +
          'no severity and get dropped by every filtered run',
      );
    });

    it(`${surface} does not offer the old truncated four-level list`, () => {
      assert.ok(
        !read(surface).includes('[Critical | High | Medium | Low]'),
        `${surface} still carries the four-level list that omits Info`,
      );
    });
  }

  it('the shared core points at the code that owns the vocabulary', () => {
    const core = read('.agents/workflows/helpers/audit-lens-core.md');
    assert.ok(
      core.includes('lib/findings/severity.js'),
      'the core must name the module that owns the scale, so the prose is ' +
        'derivative of the code rather than a second source of truth',
    );
  });

  it('the architecture lens grades on the canonical scale, not a High/Medium/Low axis', () => {
    const lens = read('.agents/workflows/audit-architecture.md');
    assert.ok(
      lens.includes('Critical | High | Medium | Low | Info'),
      'the architecture lens must name the canonical five levels for its ' +
        'relabelled Impact axis',
    );
    assert.ok(
      !/grade \*\*Impact\*\* on a High \/ Medium \/ Low axis/.test(lens),
      'the architecture lens still restricts Impact to High/Medium/Low, which ' +
        'silently has no way to express a Critical or an Info finding',
    );
    assert.ok(
      !/keyed to High\/Medium\/Low severity/.test(lens),
      'the lens frontmatter still advertises the truncated scale',
    );
  });
});

describe('the dead-wiring mandate (Story #4877, AC-7)', () => {
  const MANDATED_LENSES = [
    '.agents/workflows/audit-architecture.md',
    '.agents/workflows/audit-quality.md',
  ];

  for (const lens of MANDATED_LENSES) {
    it(`${lens} mandates reporting code with no live production caller`, () => {
      const text = read(lens);
      assert.ok(
        /no live production caller|no live production path/i.test(text),
        `${lens} must explicitly mandate reporting shipped code that no live ` +
          'production caller reaches — the failure mode per-Story verification ' +
          'structurally cannot catch',
      );
      assert.ok(
        /mandatory/i.test(text),
        `${lens}'s dead-wiring dimension must be mandatory, not optional`,
      );
    });

    it(`${lens} names the produced-but-never-consumed artifact shape`, () => {
      assert.match(
        read(lens),
        /produced-but-never-consumed artifact/i,
        `${lens} must name the writer-with-no-reader shape concretely`,
      );
    });

    it(`${lens} names the optional-field-nothing-populates shape`, () => {
      assert.match(
        read(lens),
        /optional field nothing populates/i,
        `${lens} must name the unreachable-branch shape concretely`,
      );
    });
  }

  it('the shared core reconciles the mandate with its exclusion list', () => {
    // The core tells every lens to drop findings resting on entry points and
    // test seams. Without an explicit boundary the mandate and the exclusions
    // read as contradictory, and an auditor resolves the contradiction by
    // dropping the finding.
    const core = read('.agents/workflows/helpers/audit-lens-core.md');
    assert.match(
      core,
      /Boundary with the dead-wiring mandate/,
      'the core must state how its exclusion list bounds the dead-wiring mandate',
    );
  });
});

describe('the capacity verdict (Story #4877, AC-8)', () => {
  const rule = () => read('.agents/rules/ci-remediation.md');

  it('defines a capacity verdict', () => {
    assert.match(
      rule(),
      /### The `capacity` verdict/,
      'the rule must define the capacity verdict it previously had no landing for',
    );
  });

  it('routes capacity to a framework-gap filing and operator escalation', () => {
    const text = rule();
    const section = text.slice(text.indexOf('### The `capacity` verdict'));
    assert.match(
      section,
      /meta::framework-gap/,
      'the capacity verdict must route to a meta::framework-gap filing',
    );
    assert.match(
      section,
      /operator/,
      'the capacity verdict must escalate to the operator, who owns the runner pool',
    );
    assert.match(
      section,
      /agent::blocked/,
      'a capacity-blocked delivery must end at agent::blocked, not merged',
    );
  });

  it('requires capacity to be proven rather than inferred from a green re-run', () => {
    const text = rule();
    const section = text.slice(text.indexOf('### The `capacity` verdict'));
    assert.match(
      section,
      /proven, not inferred/i,
      'capacity must be proven — a green re-run is what a flaky test produces, ' +
        'so accepting it as evidence would launder every flake as capacity',
    );
    assert.match(
      section,
      /flaky, not capacity/i,
      'the rule must name the default verdict when the resource reading is absent',
    );
  });

  it('gates the one rerun on a RECORDED filing, never on the verdict alone', () => {
    // The failure mode this guards is `capacity` drifting
    // back into the excuse it was written to remove: the allowance must be
    // earned by the filing, spendable once, and refused for pre-existing.
    const text = rule();
    assert.match(
      text,
      /A rerun is earned by the filing, never by the hope\./,
      'the rule must say the FILING earns the rerun, not the claim',
    );
    assert.match(
      text,
      /Reaching the verdict is not enough/,
      'a verdict reached but unfiled must not license a rerun',
    );
    assert.match(
      text,
      /rerun the failed job \*\*once\*\*/,
      'the allowance must be exactly one rerun',
    );
    assert.match(
      text,
      /`pre-existing` earns none/,
      'a defect that reproduces on main can never be rerun away',
    );
    assert.match(
      text,
      /may \*\*not\*\*\s*\n?re-run a failed job/,
      'the no-rerun default must remain intact outside the allowance',
    );
  });

  it('enumerates every verdict with the evidence that reaches it', () => {
    const text = rule();
    assert.match(text, /## Verdicts/, 'the rule must enumerate its verdicts');
    for (const verdict of ['defect-in-diff', 'pre-existing', 'capacity']) {
      assert.ok(
        text.includes(`**${verdict}**`),
        `the verdict table must carry ${verdict}`,
      );
    }
  });
});

/**
 * The runtime-pass scaffold is written once.
 *
 * Two lenses carried the same four numbered steps verbatim. Duplicated prose is
 * duplicated in the sense that matters here: the tool-unavailable skip reason
 * was added to the shared scaffold, and a lens still restating the steps would
 * quietly keep instructing an auditor to report a runtime section it never ran.
 */
describe('the runtime-pass scaffold is shared, not restated (Story #5281)', () => {
  const RUNTIME_LENSES = [
    '.agents/workflows/audit-mobile.md',
    '.agents/workflows/audit-accessibility.md',
    '.agents/workflows/audit-data-model.md',
  ];
  const CORE = '.agents/workflows/helpers/audit-lens-core.md';

  it('the core carries the scaffold, its anchor, and both skip reasons', () => {
    const text = read(CORE);
    assert.match(text, /## Runtime pass scaffold \{#runtime-pass\}/);
    assert.match(text, /qa\.environments\.<env>\.baseUrl/);
    assert.match(text, /Sample routes from the navigability SSOT/);
    assert.match(text, /median-of-3/);
    assert.match(text, /browser tooling unavailable/);
  });

  for (const lens of RUNTIME_LENSES) {
    it(`${lens} cites the scaffold`, () => {
      assert.match(read(lens), /audit-lens-core\.md#runtime-pass/);
    });

    it(`${lens} restates neither target resolution nor route sampling`, () => {
      const text = read(lens);
      for (const restated of [
        /qa\.environments\.<env>\.baseUrl/,
        /resolveQaEnvironment/,
        /qa-ledger\.js start/,
        /Sample routes from the navigability SSOT/,
        /planning\.navigation\.navRegistry/,
      ]) {
        assert.doesNotMatch(
          text,
          restated,
          `${lens} still restates the shared scaffold. One copy of these steps ` +
            'is the point: a second one goes stale the next time the scaffold ' +
            'gains a step.',
        );
      }
    });
  }
});

/** The fenced bash block of `lens` that contains `marker`, dedented. */
function bashBlock(lens, marker) {
  const blocks = [
    ...read(`.agents/workflows/${lens}.md`).matchAll(
      /^ *```bash\n([\s\S]*?)^ *```/gm,
    ),
  ].map((m) => m[1].replace(/^ {3}/gm, ''));
  const block = blocks.find((b) => b.includes(marker));
  assert.ok(block, `${lens} has no bash block running ${marker}`);
  return block;
}

/**
 * Run `script` with only the `tools` on its PATH, each a stub that prints its
 * name (or the given output) and exits 1, as a scanner with findings does.
 */
function runWithTools(script, tools) {
  const root = makeTempDir('lens-snippet-');
  const bin = path.join(root, 'bin');
  mkdirSync(bin);
  for (const [name, output] of Object.entries(tools)) {
    const file = path.join(bin, name);
    writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${output}'\nexit 1\n`);
    chmodSync(file, 0o755);
  }
  // `grep` belongs to the shell, not to the scanners under test.
  const run = spawnSync(
    '/bin/bash',
    [
      '-c',
      `grep() { /usr/bin/env -i PATH=/usr/bin:/bin grep "$@"; }\n${script}`,
    ],
    { cwd: root, encoding: 'utf8', env: { PATH: bin } },
  );
  rmSync(root, { recursive: true, force: true });
  assert.equal(run.error, undefined);
  return run.stdout;
}

const POSIX_ONLY = {
  skip: process.platform === 'win32' && 'the lens snippets are POSIX shell',
};

describe(
  'a scanner that finds something is not reported missing (Story #6471)',
  POSIX_ONLY,
  () => {
    const RAN = 'FOUND SOMETHING';
    const MISSING = /not installed|unavailable|no secret scanner/;
    const SNIPPETS = [
      ['audit-devops', 'actionlint', /actionlint: not installed/],
      ['audit-devops', 'zizmor', /zizmor: not installed/],
      ['audit-devops', 'hadolint', /hadolint: not installed/],
      ['audit-devops', 'glab', /glab: not installed/],
      ['audit-security', 'gitleaks', /no secret scanner installed/],
      ['audit-security', 'trufflehog', /no secret scanner installed/],
    ];

    for (const [lens, tool, absent] of SNIPPETS) {
      it(`${lens}: ${tool}`, () => {
        const block = bashBlock(lens, `command -v ${tool}`)
          .replace('<Dockerfile paths>', 'Dockerfile')
          // The pipeline history after `glab ci lint` has its own message.
          .replace(/^glab ci list[\s\S]*$/m, '');
        const found = runWithTools(block, { [tool]: RAN });
        assert.match(found, new RegExp(RAN));
        assert.doesNotMatch(found, MISSING);
        assert.match(runWithTools(block, {}), absent);
      });
    }

    it('audit-security runs only the first secret scanner present', () => {
      const out = runWithTools(bashBlock('audit-security', 'trufflehog'), {
        gitleaks: 'LEAK',
        trufflehog: 'SECOND',
      });
      assert.equal(out, 'LEAK\n');
    });

    it('audit-privacy runs its fallback only when gitleaks is absent', () => {
      const block = bashBlock('audit-privacy', 'gitleaks');
      const tools = { gitleaks: 'LEAK', rg: 'FALLBACK' };
      assert.equal(runWithTools(block, tools), 'LEAK\n');
      assert.equal(runWithTools(block, { rg: 'FALLBACK' }), 'FALLBACK\n');
    });

    it('audit-security calls npm audit unavailable only without a result', () => {
      const block = bashBlock('audit-security', 'npm audit').replace(
        /^pip-audit[\s\S]*$/m,
        '',
      );
      const result = '{"metadata": {"vulnerabilities": {"high": 2}}}';
      assert.equal(runWithTools(block, { npm: result }), `${result}\n`);
      for (const tools of [{ npm: '{"message": "ECONNREFUSED"}' }, {}]) {
        assert.equal(runWithTools(block, tools), 'npm audit unavailable\n');
      }
    });
  },
);

describe('the CI history query (Story #6471)', () => {
  it('audit-devops asks gh run list for fields it returns', () => {
    const block = bashBlock('audit-devops', 'gh run list');
    const fields = /--json (\S+)/.exec(block)[1].split(',');
    assert.deepEqual(fields.sort(), [
      'conclusion',
      'startedAt',
      'updatedAt',
      'workflowName',
    ]);
  });
});

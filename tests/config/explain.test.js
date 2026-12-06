import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  getAgentrcDefaults,
  iterDefaultLeaves,
} from '../../.agents/scripts/lib/config/defaults.js';
import {
  explainConfig,
  isSecretKey,
  meaningFor,
} from '../../.agents/scripts/lib/config/explain.js';
import { makeTempDir } from '../../.agents/scripts/lib/test-temp.js';
import { parseArgs, runExplain } from '../../lib/cli/explain.js';

const VALID_SOURCES = new Set(['default', 'agentrc']);

describe('explainConfig — per-key report', () => {
  it('returns one entry per known config leaf key', () => {
    const report = explainConfig();
    const expectedKeys = [...iterDefaultLeaves(getAgentrcDefaults())].map(
      ([k]) => k,
    );
    const reportedKeys = report.map((e) => e.key);
    assert.deepEqual(reportedKeys, expectedKeys);
    assert.ok(report.length > 0, 'report must not be empty');
  });

  it('reports value, source and a one-line meaning for every key', () => {
    for (const entry of explainConfig()) {
      assert.ok(
        Object.hasOwn(entry, 'value'),
        `${entry.key} must carry a value field`,
      );
      assert.ok(
        VALID_SOURCES.has(entry.source),
        `${entry.key} source "${entry.source}" must be one of default|agentrc`,
      );
      assert.equal(
        typeof entry.meaning,
        'string',
        `${entry.key} meaning must be a string`,
      );
      assert.ok(
        entry.meaning.length > 0,
        `${entry.key} must carry a non-empty meaning`,
      );
      assert.ok(
        !entry.meaning.includes('\n'),
        `${entry.key} meaning must be a single line`,
      );
    }
  });

  it('attributes keys present in the resolved agentrc to the "agentrc" source', () => {
    // This repo's own .agentrc.json sets project.paths.agentRoot.
    const report = explainConfig();
    const agentRoot = report.find((e) => e.key === 'project.paths.agentRoot');
    assert.ok(agentRoot, 'project.paths.agentRoot must appear in the report');
    assert.equal(agentRoot.source, 'agentrc');
    assert.equal(agentRoot.value, '.agents');
  });

  it('falls back to the framework default for omitted keys', () => {
    const report = explainConfig();
    // delivery.execution.fullSuiteLock is not set in this repo's .agentrc.json.
    const entry = report.find(
      (e) => e.key === 'delivery.execution.fullSuiteLock',
    );
    assert.ok(entry, 'expected delivery.execution.fullSuiteLock in report');
    assert.equal(entry.source, 'default');
  });
});

describe('isSecretKey', () => {
  it('flags secret-shaped dotted paths', () => {
    assert.equal(isSecretKey('github.apiToken'), true);
    assert.equal(isSecretKey('some.secretValue'), true);
    assert.equal(isSecretKey('auth.password'), true);
    assert.equal(isSecretKey('service.credential'), true);
    assert.equal(isSecretKey('provider.apiKey'), true);
  });

  it('does not flag ordinary config paths', () => {
    assert.equal(isSecretKey('project.baseBranch'), false);
    assert.equal(isSecretKey('delivery.execution.timeoutMs'), false);
    assert.equal(isSecretKey('github.owner'), false);
  });
});

describe('explainConfig — secret redaction', () => {
  it('redacts the value and never prints it for a secret-shaped key', () => {
    const report = explainConfig();
    assert.ok(
      report.some((e) => e.redacted),
      'the defaults must carry at least one secret-shaped key',
    );
    for (const entry of report) {
      if (entry.redacted) {
        assert.equal(
          entry.value,
          null,
          `redacted key ${entry.key} must null its value`,
        );
      }
      assert.equal(
        entry.redacted,
        isSecretKey(entry.key),
        `${entry.key} redacted flag must match isSecretKey`,
      );
    }
  });

  it('reports the source even when the value is redacted', () => {
    const SENTINEL = 'sentinel-credential-ref-do-not-print';
    const cwd = makeTempDir('explain-redaction-');
    try {
      fs.writeFileSync(
        path.join(cwd, '.agentrc.json'),
        JSON.stringify({
          project: {
            paths: { agentRoot: '.agents', docsRoot: 'docs', tempRoot: 'temp' },
          },
          github: { owner: 'o', repo: 'r', operatorHandle: '@[USERNAME]' },
          qa: { personas: { admin: { credentialRef: SENTINEL } } },
        }),
      );
      const report = explainConfig({ cwd });
      const admin = report.find(
        (e) => e.key === 'qa.personas.admin.credentialRef',
      );
      const member = report.find(
        (e) => e.key === 'qa.personas.member.credentialRef',
      );
      assert.equal(admin.value, null);
      assert.equal(admin.redacted, true);
      assert.equal(admin.source, 'agentrc');
      assert.equal(member.value, null);
      assert.equal(member.source, 'default');
      assert.ok(!JSON.stringify(report).includes(SENTINEL));
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('meaningFor', () => {
  it('returns a non-empty single-line gloss for every known key', () => {
    for (const [key] of iterDefaultLeaves(getAgentrcDefaults())) {
      const meaning = meaningFor(key);
      assert.equal(typeof meaning, 'string');
      assert.ok(meaning.length > 0, `${key} must resolve to a meaning`);
    }
  });

  it('uses the longest-matching prefix gloss for wildcard floor keys', () => {
    const m = meaningFor('delivery.quality.gates.crap.floors.*.max');
    assert.match(m, /[Qq]uality-gate/);
  });

  it('falls back to a block gloss for an unmapped key under a known block', () => {
    assert.match(meaningFor('planning.somethingNew'), /plan/);
  });
});

describe('parseArgs', () => {
  it('defaults to human output', () => {
    assert.deepEqual(parseArgs([]), { json: false });
  });

  it('parses --json', () => {
    assert.deepEqual(parseArgs(['--json']), { json: true });
  });
});

describe('runExplain — output', () => {
  function harness(report) {
    let out = '';
    let err = '';
    let exitCode = null;
    const deps = {
      explain: () => report,
      write: (s) => {
        out += s;
      },
      errOut: (s) => {
        err += s;
      },
      exit: (c) => {
        exitCode = c;
      },
    };
    return {
      deps,
      get out() {
        return out;
      },
      get err() {
        return err;
      },
      get exitCode() {
        return exitCode;
      },
    };
  }

  it('prints a row per entry with source badge, value and meaning', () => {
    const report = [
      {
        key: 'project.baseBranch',
        value: 'main',
        source: 'agentrc',
        meaning: 'Default base branch.',
        redacted: false,
      },
    ];
    const h = harness(report);
    runExplain([], h.deps);
    assert.match(h.out, /\[agentrc\] project\.baseBranch = "main"/);
    assert.match(h.out, /Default base branch\./);
    assert.equal(h.exitCode, null);
  });

  it('prints <redacted> instead of the value for secret keys', () => {
    const report = [
      {
        key: 'delivery.apiToken',
        value: null,
        source: 'agentrc',
        meaning: 'A secret.',
        redacted: true,
      },
    ];
    const h = harness(report);
    runExplain([], h.deps);
    assert.match(h.out, /<redacted>/);
    assert.ok(!h.out.includes('"sk-'), 'no secret material may appear');
    assert.match(h.out, /\[agentrc\]/);
  });

  it('emits JSON when --json is passed', () => {
    const report = [
      {
        key: 'project.baseBranch',
        value: 'main',
        source: 'agentrc',
        meaning: 'Default base branch.',
        redacted: false,
      },
    ];
    const h = harness(report);
    runExplain(['--json'], h.deps);
    const parsed = JSON.parse(h.out);
    assert.deepEqual(parsed, report);
  });

  it('exits non-zero and writes to stderr on an explain failure', () => {
    let out = '';
    let err = '';
    let exitCode = null;
    runExplain([], {
      explain: () => {
        throw new Error('Failed to resolve .agentrc.json.');
      },
      write: (s) => {
        out += s;
      },
      errOut: (s) => {
        err += s;
      },
      exit: (c) => {
        exitCode = c;
      },
    });
    assert.equal(exitCode, 1);
    assert.match(err, /Failed to resolve/);
    assert.equal(out, '');
  });
});

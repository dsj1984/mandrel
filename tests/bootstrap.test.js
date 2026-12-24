import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const { Logger } = await import(
  pathToFileURL(path.join(ROOT, '.agents', 'scripts', 'lib', 'Logger.js')).href
);
const { runBootstrap } = await import(
  pathToFileURL(
    path.join(ROOT, '.agents', 'scripts', 'agents-bootstrap-github.js'),
  ).href
);

const {
  LABEL_TAXONOMY,
  PROJECT_FIELD_DEFS,
  PROJECT_VIEW_DEFS,
  STATUS_FIELD_OPTIONS,
} = await import(
  pathToFileURL(
    path.join(ROOT, '.agents', 'scripts', 'lib', 'label-taxonomy.js'),
  ).href
);

class MockProvider {
  constructor() {
    this.ensureLabelsCalls = [];
    this.ensureProjectFieldsCalls = [];
    this.ensureStatusFieldCalls = [];
    this.resolveOrCreateProjectCalls = [];
    this.getTicketCalls = [];
    this._labelResult = { created: [], skipped: [] };
    this._fieldResult = { created: [], skipped: [] };
    this._projectResult = {
      projectId: 'PVT_mock',
      projectNumber: 1,
      created: false,
    };
    this._statusResult = { status: 'unchanged', added: [] };
  }

  async getTicket(ticketId) {
    this.getTicketCalls.push(ticketId);
    // Simulate issue #1 not found — API is reachable
    throw new Error('[MockProvider] GET /issues/1 failed (404): Not Found');
  }

  async ensureLabels(labelDefs) {
    this.ensureLabelsCalls.push(labelDefs);
    return this._labelResult;
  }

  async ensureProjectFields(fieldDefs) {
    this.ensureProjectFieldsCalls.push(fieldDefs);
    return this._fieldResult;
  }

  async resolveOrCreateProject(opts) {
    this.resolveOrCreateProjectCalls.push(opts ?? {});
    return this._projectResult;
  }

  async ensureStatusField(options) {
    this.ensureStatusFieldCalls.push(options);
    return this._statusResult;
  }
}

describe('Bootstrap — LABEL_TAXONOMY', () => {
  it('contains all required type labels', () => {
    const names = LABEL_TAXONOMY.map((l) => l.name);
    // the type axis is Story plus the CONTAINER Epic. `type::epic` marks a grouping ticket with
    // no execution payload, and the `Epic: #N` footer stays refused.
    const typeLabels = names.filter((n) => n.startsWith('type::')).sort();
    assert.deepEqual(typeLabels, ['type::epic', 'type::story']);
  });

  it('contains all required agent state labels', () => {
    const names = LABEL_TAXONOMY.map((l) => l.name);
    assert.ok(names.includes('agent::ready'));
    assert.ok(names.includes('agent::executing'));
    assert.ok(names.includes('agent::done'));
  });

  it('contains status labels; the context axis is fully retired', () => {
    const names = LABEL_TAXONOMY.map((l) => l.name);
    assert.ok(names.includes('status::blocked'));
    assert.ok(!names.includes('context::prd'));
    assert.ok(!names.includes('context::tech-spec'));
    assert.ok(!names.includes('context::acceptance-spec'));
    assert.equal(names.filter((n) => n.startsWith('context::')).length, 0);
  });

  it('keeps the acceptance::n-a waiver label (survives Story #4324)', () => {
    const names = LABEL_TAXONOMY.map((l) => l.name);
    assert.ok(names.includes('acceptance::n-a'));
  });

  it('does not provision persona::* labels (concept deleted in v2)', () => {
    const personaLabels = LABEL_TAXONOMY.filter((l) =>
      l.name.startsWith('persona::'),
    );
    assert.deepEqual(personaLabels, []);
  });

  it('label count matches the Story-only taxonomy (no persona axis)', () => {
    const taxonomyBase = 10;
    assert.equal(LABEL_TAXONOMY.length, taxonomyBase);
  });

  it('contains the parking planning-phase agent labels', () => {
    const names = LABEL_TAXONOMY.map((l) => l.name);
    assert.ok(names.includes('agent::review-spec'));
    assert.ok(names.includes('agent::ready'));
  });

  it('does not include the retired trigger labels', () => {
    const names = LABEL_TAXONOMY.map((l) => l.name);
    assert.ok(!names.includes('agent::planning'));
    assert.ok(!names.includes('agent::decomposing'));
    assert.ok(!names.includes('agent::dispatching'));
    // 5.40.0 / Epic #1142 retired several taxonomy entries (the Epic
    // close-handoff label, opt-in auto-close modifier, the medium-risk
    // planning label, and the two execution-mode labels). Their absence is
    // verified by the label-count assertion above; we don't enumerate the
    // literal names here so a `grep` for the retired strings stays clean.
    const taxonomyLabels = new Set(names);
    for (const retired of [
      ['agent', 'review'],
      ['epic', 'auto-close'],
      ['risk', 'medium'],
      ['execution', 'sequential'],
      ['execution', 'concurrent'],
    ]) {
      assert.ok(
        !taxonomyLabels.has(retired.join('::')),
        `taxonomy must not include ${retired[0]}/${retired[1]}`,
      );
    }
  });

  it('every label has name, color (hex), and description', () => {
    for (const label of LABEL_TAXONOMY) {
      assert.ok(label.name, `Label missing name`);
      assert.match(
        label.color,
        /^#[0-9A-Fa-f]{6}$/,
        `${label.name} has invalid color`,
      );
      assert.ok(
        typeof label.description === 'string',
        `${label.name} missing description`,
      );
    }
  });

  it('uses correct colors per category', () => {
    const typeLabels = LABEL_TAXONOMY.filter((l) =>
      l.name.startsWith('type::'),
    );
    for (const l of typeLabels) {
      assert.equal(l.color, '#7057FF', `${l.name} should be purple`);
    }

    const agentLabels = LABEL_TAXONOMY.filter((l) =>
      l.name.startsWith('agent::'),
    );
    for (const l of agentLabels) {
      assert.equal(l.color, '#0E8A16', `${l.name} should be green`);
    }

    const blockedLabel = LABEL_TAXONOMY.find(
      (l) => l.name === 'status::blocked',
    );
    assert.equal(
      blockedLabel.color,
      '#D93F0B',
      'status::blocked should be red',
    );
  });
});

describe('Bootstrap — PROJECT_FIELD_DEFS', () => {
  it('has exactly 1 field definition', () => {
    assert.equal(PROJECT_FIELD_DEFS.length, 1);
  });

  it('defines Execution as single_select with correct options', () => {
    const exec = PROJECT_FIELD_DEFS.find((f) => f.name === 'Execution');
    assert.ok(exec);
    assert.equal(exec.type, 'single_select');
    assert.deepEqual(exec.options, ['sequential', 'concurrent']);
  });
});

describe('Bootstrap — STATUS_FIELD_OPTIONS', () => {
  it('contains the four Status options in canonical order', () => {
    assert.deepEqual(STATUS_FIELD_OPTIONS, [
      'Todo',
      'In Progress',
      'On Hold',
      'Done',
    ]);
  });
});

describe('Bootstrap — PROJECT_VIEW_DEFS (deleted in Story #4234)', () => {
  it('is no longer exported from label-taxonomy.js', () => {
    assert.equal(PROJECT_VIEW_DEFS, undefined);
  });
});

describe('Bootstrap — runBootstrap()', () => {
  const config = {
    github: {
      owner: 'test-owner',
      repo: 'test-repo',
      projectNumber: 1,
      projectOwner: 'test-owner',
    },
  };

  it('calls resolveOrCreateProject, ensureStatusField, ensureProjectFields, ensureLabels in order when withProjectBoard: true', async () => {
    const mock = new MockProvider();
    const result = await runBootstrap(config, {
      providerOverride: mock,
      quiet: true,
      githubAdminApproved: true,
      withProjectBoard: true,
    });

    assert.equal(mock.ensureLabelsCalls.length, 1);
    assert.equal(mock.resolveOrCreateProjectCalls.length, 1);
    assert.equal(mock.ensureStatusFieldCalls.length, 1);
    assert.deepEqual(mock.ensureStatusFieldCalls[0], STATUS_FIELD_OPTIONS);
    assert.equal(mock.ensureProjectFieldsCalls.length, 1);
    assert.equal(result.project.projectNumber, 1);
  });

  it('says why GitHub refused the board, without a token gh echoed', async (t) => {
    const info = [];
    t.mock.method(Logger, 'info', (m) => info.push(String(m)));
    const refusal = (stderr) => async () => {
      throw Object.assign(new Error('gh-exec: resource not found'), { stderr });
    };
    const noOwner = new MockProvider();
    noOwner.resolveOrCreateProject = refusal(
      "gh: Could not resolve to an Organization with the login of 'acme'.\n",
    );
    const noField = new MockProvider();
    noField.ensureStatusField = refusal('bad value ghp_MADEUP00000000000000\n');
    for (const providerOverride of [noOwner, noField]) {
      await runBootstrap(config, {
        providerOverride,
        githubAdminApproved: true,
        withProjectBoard: true,
      });
    }
    const log = info.join('\n');
    assert.match(
      log,
      /resolution failed: gh: Could not resolve to an Organization with the login of 'acme'\./,
    );
    assert.match(log, /provisioning failed: bad value \[redacted\]/);
    assert.doesNotMatch(log, /MADEUP/);
  });

  it('skips board calls when withProjectBoard is not set (opt-in default off)', async () => {
    const mock = new MockProvider();
    const result = await runBootstrap(config, {
      providerOverride: mock,
      quiet: true,
      githubAdminApproved: true,
    });

    assert.equal(mock.ensureLabelsCalls.length, 1);
    assert.equal(mock.resolveOrCreateProjectCalls.length, 0);
    assert.equal(mock.ensureStatusFieldCalls.length, 0);
    assert.equal(mock.ensureProjectFieldsCalls.length, 0);
    assert.ok(result.labels);
  });

  it('degrades gracefully when resolveOrCreateProject reports scopesMissing', async () => {
    const mock = new MockProvider();
    mock._projectResult = { scopesMissing: true };
    const result = await runBootstrap(config, {
      providerOverride: mock,
      quiet: true,
      githubAdminApproved: true,
      withProjectBoard: true,
    });

    assert.equal(result.project.scopesMissing, true);
    assert.equal(result.project.skipped, true);
    assert.equal(mock.ensureStatusFieldCalls.length, 0);
    assert.equal(mock.ensureProjectFieldsCalls.length, 0);
    assert.equal(mock.ensureLabelsCalls.length, 1);
  });

  it('reports status field status "updated" with added options', async () => {
    const mock = new MockProvider();
    mock._statusResult = {
      status: 'updated',
      added: ['Todo'],
    };
    const result = await runBootstrap(config, {
      providerOverride: mock,
      quiet: true,
      githubAdminApproved: true,
      withProjectBoard: true,
    });
    assert.equal(result.statusField.status, 'updated');
    assert.deepEqual(result.statusField.added, ['Todo']);
  });

  it('skips board provisioning when no projectNumber resolves and creation is declined (scopes)', async () => {
    const mock = new MockProvider();
    mock._projectResult = { scopesMissing: true };
    const result = await runBootstrap(
      {
        ...config,
        github: { ...config.github, projectNumber: null },
      },
      {
        providerOverride: mock,
        quiet: true,
        githubAdminApproved: true,
        withProjectBoard: true,
      },
    );
    assert.equal(result.project.skipped, true);
    assert.equal(result.project.scopesMissing, true);
  });
});

describe('Bootstrap — module exports', () => {
  it('exports runBootstrap function', () => {
    assert.equal(typeof runBootstrap, 'function');
  });

  it('exports LABEL_TAXONOMY array', () => {
    assert.ok(Array.isArray(LABEL_TAXONOMY));
  });

  it('exports PROJECT_FIELD_DEFS array', () => {
    assert.ok(Array.isArray(PROJECT_FIELD_DEFS));
  });

  it('exports STATUS_FIELD_OPTIONS array', () => {
    assert.ok(Array.isArray(STATUS_FIELD_OPTIONS));
    assert.equal(STATUS_FIELD_OPTIONS.length, 4);
  });

  it('does not export PROJECT_VIEW_DEFS (hard-cutover deleted in Story #4234)', () => {
    assert.equal(PROJECT_VIEW_DEFS, undefined);
  });
});

describe('Bootstrap — verifyApiAccess() (Story #2018, Bug 1)', () => {
  let isApiAccessNotFoundError;
  let verifyApiAccess;

  it('loads the helpers', async () => {
    const mod = await import(
      pathToFileURL(
        path.join(ROOT, '.agents', 'scripts', 'agents-bootstrap-github.js'),
      ).href
    );
    isApiAccessNotFoundError = mod.isApiAccessNotFoundError;
    verifyApiAccess = mod.verifyApiAccess;
    assert.equal(typeof isApiAccessNotFoundError, 'function');
    assert.equal(typeof verifyApiAccess, 'function');
  });

  it('isApiAccessNotFoundError matches GhNotFoundError by name', () => {
    const err = new Error('gh-exec: resource not found');
    err.name = 'GhNotFoundError';
    err.stderr = 'HTTP 404: Not Found';
    assert.equal(isApiAccessNotFoundError(err), true);
  });

  it('isApiAccessNotFoundError matches the bare "resource not found" message', () => {
    const err = new Error('gh-exec: resource not found');
    assert.equal(isApiAccessNotFoundError(err), true);
  });

  it('isApiAccessNotFoundError matches legacy "failed (404)" phrasing', () => {
    const err = new Error('GET /issues/1 failed (404): Not Found');
    assert.equal(isApiAccessNotFoundError(err), true);
  });

  it('isApiAccessNotFoundError rejects auth/scope/transport errors', () => {
    const authErr = new Error('gh-exec: gh is not authenticated');
    authErr.name = 'GhAuthError';
    assert.equal(isApiAccessNotFoundError(authErr), false);

    const scopeErr = new Error('gh-exec: gh token is missing a required scope');
    scopeErr.name = 'GhScopeError';
    assert.equal(isApiAccessNotFoundError(scopeErr), false);

    const rateErr = new Error('gh-exec: gh API rate limit exceeded');
    rateErr.name = 'GhRateLimitError';
    assert.equal(isApiAccessNotFoundError(rateErr), false);
  });

  it('verifyApiAccess swallows GhNotFoundError', async () => {
    const provider = {
      async getTicket() {
        const err = new Error('gh-exec: resource not found');
        err.name = 'GhNotFoundError';
        throw err;
      },
    };
    await verifyApiAccess(provider); // must not throw
  });

  it('verifyApiAccess rethrows non-not-found errors', async () => {
    const provider = {
      async getTicket() {
        const err = new Error('gh-exec: gh is not authenticated');
        err.name = 'GhAuthError';
        throw err;
      },
    };
    await assert.rejects(
      verifyApiAccess(provider),
      /API access verification failed/,
    );
  });
});

describe('Bootstrap — skipping the Projects V2 board (Story #5584)', async () => {
  const { approveCreation, renderDryRunPlan, resolveBoardDecoration } =
    await import(
      pathToFileURL(path.join(ROOT, '.agents', 'scripts', 'bootstrap.js')).href
    );
  const STATE = { flags: {}, interactive: true };
  const answersWith = (projectNumber) => ({
    owner: 'acme',
    repo: 'widget',
    projectNumber,
  });

  it('continues without a board when the new project is declined', async (t) => {
    const info = [];
    t.mock.method(Logger, 'info', (m) => info.push(String(m)));
    const answers = answersWith('Roadmap');
    const creation = { newRepo: false, newProject: true };
    const prompts = [];
    const ok = await approveCreation(STATE, answers, creation, async (m) => {
      prompts.push(m);
      return false;
    });
    assert.equal(ok, true);
    assert.equal(answers.projectNumber, '');
    assert.equal(creation.newProject, false);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Project V2 "Roadmap"/);
    assert.match(info.join('\n'), /skipping the Projects V2 board/);
  });

  it('still aborts when the new repo is declined', async (t) => {
    const errors = [];
    t.mock.method(Logger, 'error', (m) => errors.push(String(m)));
    const answers = answersWith('Roadmap');
    const creation = { newRepo: true, newProject: true };
    const prompts = [];
    const ok = await approveCreation(STATE, answers, creation, async (m) => {
      prompts.push(m);
      return false;
    });
    assert.equal(ok, false);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /repo acme\/widget/);
    assert.match(errors.join('\n'), /Repo creation declined/);
  });

  it('keeps an approved project and asks once per new resource', async () => {
    const answers = answersWith('Roadmap');
    const creation = { newRepo: true, newProject: true };
    const prompts = [];
    const ok = await approveCreation(STATE, answers, creation, async (m) => {
      prompts.push(m);
      return true;
    });
    assert.equal(ok, true);
    assert.equal(prompts.length, 2);
    assert.equal(answers.projectNumber, 'Roadmap');
    assert.equal(creation.newProject, true);
  });

  it('never prompts under --dry-run or with nothing to create', async () => {
    const never = async () => {
      throw new Error('must not prompt');
    };
    assert.equal(
      await approveCreation(
        { flags: { 'dry-run': true }, interactive: true },
        answersWith('Roadmap'),
        { newRepo: true, newProject: true },
        never,
      ),
      true,
    );
    assert.equal(
      await approveCreation(
        STATE,
        answersWith('7'),
        { newRepo: false, newProject: false },
        never,
      ),
      true,
    );
  });

  it('skips board decoration under --with-project-board when the project is skipped', (t) => {
    const info = [];
    t.mock.method(Logger, 'info', (m) => info.push(String(m)));
    for (const projectNumber of ['', undefined]) {
      assert.equal(
        resolveBoardDecoration({
          withProjectBoard: true,
          answers: { projectNumber },
        }),
        false,
      );
    }
    assert.match(info.join('\n'), /skipping board decoration/);
    assert.equal(
      resolveBoardDecoration({
        withProjectBoard: true,
        answers: { projectNumber: '7' },
      }),
      true,
    );
    assert.equal(
      resolveBoardDecoration({
        withProjectBoard: false,
        answers: { projectNumber: '7' },
      }),
      false,
    );
  });

  it('provisions labels and no board when the project is skipped', async (t) => {
    t.mock.method(Logger, 'info', () => {});
    const mock = new MockProvider();
    const result = await runBootstrap(
      {
        github: { owner: 'acme', repo: 'widget', projectNumber: null },
      },
      {
        providerOverride: mock,
        quiet: true,
        githubAdminApproved: true,
        withProjectBoard: resolveBoardDecoration({
          withProjectBoard: true,
          answers: { projectNumber: '' },
        }),
        hitlConfirm: async () => true,
      },
    );
    assert.equal(mock.ensureLabelsCalls.length, 1);
    assert.equal(mock.resolveOrCreateProjectCalls.length, 0);
    assert.equal(result.project.skipped, true);
  });

  for (const projectNumber of ['', undefined]) {
    it(`renders the dry-run skip lines for projectNumber=${JSON.stringify(projectNumber)}`, () => {
      const plan = renderDryRunPlan({
        flags: { 'assume-yes': true, 'no-project': true },
        gitInitialized: true,
        answers: { owner: 'acme', repo: 'widget', projectNumber },
        creation: { newRepo: false, newProject: false },
      });
      assert.match(plan, /project number {3}\(skip\)/);
      assert.match(plan, /new project {6}no/);
    });
  }
});

describe('Bootstrap — gh preflight runs with the configured GH_CONFIG_DIR (#5740)', () => {
  it('every preflight probe spawns gh with github.cliConfigDir applied', async () => {
    const fs = await import('node:fs');
    const { makeTempDir } = await import('../.agents/scripts/lib/test-temp.js');
    const { preflightGh } = await import(
      '../.agents/scripts/lib/bootstrap/gh-preflight.js'
    );
    const project = makeTempDir('mandrel-preflight-gh-env-');
    const store = path.join(project, 'gh-store');
    fs.mkdirSync(store);
    fs.writeFileSync(
      path.join(project, '.agentrc.local.json'),
      JSON.stringify({ github: { cliConfigDir: 'gh-store' } }),
    );
    const saved = {
      anchor: process.env.AP_AGENTRC_CWD,
      dir: process.env.GH_CONFIG_DIR,
    };
    process.env.AP_AGENTRC_CWD = project;
    delete process.env.GH_CONFIG_DIR;
    try {
      const spawned = [];
      const spawnImpl = (file, args, opts) => {
        spawned.push({ file, args, env: opts.env });
        return {
          status: 0,
          stdout: args[0] === '--version' ? 'gh version 2.60.0' : '',
          stderr: '',
        };
      };
      await preflightGh({ spawnImpl });
      assert.deepEqual(
        spawned.map((s) => s.args.join(' ')),
        ['--version', 'auth status'],
      );
      for (const call of spawned) {
        assert.equal(call.file, 'gh');
        assert.equal(call.env.GH_CONFIG_DIR, store, call.args.join(' '));
      }
    } finally {
      if (saved.anchor === undefined) delete process.env.AP_AGENTRC_CWD;
      else process.env.AP_AGENTRC_CWD = saved.anchor;
      if (saved.dir === undefined) delete process.env.GH_CONFIG_DIR;
      else process.env.GH_CONFIG_DIR = saved.dir;
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});

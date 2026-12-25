/**
 * Router contract guards for the unified `/mandrel-deliver` workflow prose.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { assertDocMentions, assertDocOmits } from './helpers/doc-assert.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DELIVER_MD = path.join(
  REPO_ROOT,
  '.agents',
  'workflows',
  'mandrel-deliver.md',
);
const DELIVER_STORY_MD = path.join(
  REPO_ROOT,
  '.agents',
  'workflows',
  'helpers',
  'deliver-story.md',
);

const DELIVER_RUN_MD = path.join(
  REPO_ROOT,
  '.agents',
  'workflows',
  'helpers',
  'deliver-run.md',
);

describe('unified /mandrel-deliver router', () => {
  it('routes every Story through helpers/deliver-story.md', () => {
    const md = readFileSync(DELIVER_MD, 'utf8');
    assert.match(
      md,
      /helpers\/deliver-story\.md/,
      'router must name the unified Story helper',
    );
    assert.doesNotMatch(md, /deliver-epic-single\.md|deliver-epic\.md/);
  });

  it('hard-errors on wrong-typed tickets', () => {
    const md = readFileSync(DELIVER_MD, 'utf8');
    assertDocMentions(
      md,
      /neither `type::story` nor `type::epic`/,
      'must name the accepted type set it refuses outside of',
    );
    assertDocMentions(md, /hard error/, 'refusal must be a hard error');
    assertDocOmits(
      md,
      /Epic: #N/,
      'the v1 footer refusal belongs to resolve-stories.js alone (#5341)',
    );
  });

  it('starts the backlog sweep once per run, unwaited and without the fast-forward', () => {
    const md = readFileSync(DELIVER_MD, 'utf8');
    const calls = md.match(/boot-sweep\.js[^`\n]*/g) ?? [];
    assert.deepEqual(calls, ['boot-sweep.js --no-fast-forward']);
    const classify = md.slice(
      md.indexOf('0. **Classify and announce.**'),
      md.indexOf('1. **Resolve the set.**'),
    );
    assertDocMentions(
      classify,
      /Once per run, for ids and a prompt alike[\s\S]*boot-sweep\.js[\s\S]*background[\s\S]*Never\s+wait for it/,
      'step 0 is the one step ids and a prompt share',
    );
  });

  it('documents the container-Epic expansion as an input shape', () => {
    const md = readFileSync(DELIVER_MD, 'utf8');
    assertDocMentions(
      md,
      /`type::epic`/,
      'the Inputs table must carry the Epic-id shape',
    );
    assertDocMentions(
      md,
      /open.{0,40}child Stories|child Stories/i,
      'must say an Epic resolves to its OPEN children',
    );
  });

  it('the Story helper documents the direct PR-to-main branch model', () => {
    const md = readFileSync(DELIVER_STORY_MD, 'utf8');
    assert.match(md, /type::story/);
    assertDocMentions(
      md,
      /PR against main|PR to `main`|Merge target \| `main`/,
      'the helper must document the direct PR-to-main merge target',
    );
  });

  it('deliver-story stays on the single-story init/close path (no epic/ wave merge)', () => {
    const md = readFileSync(DELIVER_STORY_MD, 'utf8');
    assert.match(md, /single-story-init\.js/);
    assert.match(md, /single-story-close\.js/);
    assert.match(md, /story-handoff\.js/);
    // Reject the Epic-era CLIs; allow `single-story-init.js` /
    // `single-story-close.js`.
    assert.doesNotMatch(md, /(?<!single-)story-init\.js/);
    assert.doesNotMatch(md, /(?<!single-)story-close\.js/);
    assertDocOmits(
      md,
      /helpers\/deliver-epic|git merge --no-ff|epic\/<id> (branch|integration branch)/,
      'the Epic-era helper, wave merge, and integration branch must not reappear',
    );
  });

  it('sequences N>1 via resolve-stories + deliver-run, and ends on `done: true`', () => {
    // The doc names the resolver and the beat, and no longer names
    // the tick the beat wraps — driving a run from the tick directly reopens
    // the init window the run ledger closes.
    const router = readFileSync(DELIVER_MD, 'utf8');
    assert.match(router, /resolve-stories\.js/);
    assert.match(router, /helpers\/deliver-run\.md/);
    const md = readFileSync(DELIVER_RUN_MD, 'utf8');
    assert.match(md, /resolve-stories\.js/);
    assert.match(md, /deliver-run\.js/);
    assert.match(md, /`done: true`/);
    assertDocOmits(md, /epilogue/i, 'nothing runs after the last beat');
    assertDocOmits(
      md,
      /stories-wave-tick\.js/,
      'the multi-Story run goes through deliver-run.js, not the tick underneath it',
    );
    assertDocOmits(
      md,
      /resolveEpicDeliveryRoute|wave-tick\.js --check-idle/,
      'the Epic-era route resolver and idle check are retired',
    );
  });

  it('keeps --concurrency opt-in so a local override is not silently defeated', () => {
    // `resolveCapPrecedence` takes the `--concurrency` flag before it ever
    // reads config, so any explicit value outranks
    // `delivery.deliverRunner.concurrencyCap` (including a `.agentrc.local.json`
    // override). The canonical sequencing command must therefore NOT hardcode
    // the flag — an executing agent that fills in `<n>` (typically the
    // documented default 3) would defeat the operator's configured cap.
    const md = readFileSync(DELIVER_RUN_MD, 'utf8');
    const commandTemplate = md.match(
      /deliver-run\.js \\\n\s*--stories <id,id,\.\.\.>[^\n]*/,
    );
    assert.ok(commandTemplate, 'the beat command template must be present');
    assert.doesNotMatch(
      commandTemplate[0],
      /--concurrency/,
      'the default sequencing command must not hardcode --concurrency',
    );
    assertDocMentions(
      md,
      /Do not add `--concurrency` unless the operator explicitly asked/,
      'the opt-in contract for --concurrency must be spelled out',
    );
    assert.match(md, /\.agentrc\.local\.json/);
  });
});

describe('/mandrel-deliver takes only Story ids (Story #4540)', () => {
  it('documents no --run, --dep, or hand-built DAG', () => {
    const md = readFileSync(DELIVER_MD, 'utf8');
    // The retirement note may name them; the invocation surface may not.
    const withoutTombstone = md.replace(
      /> \*\*Retired \(Story #4540\)\.\*\*[\s\S]*?\n\n/,
      '',
    );
    assertDocOmits(
      withoutTombstone,
      /`--run <planRunId>`|\| `--run`|--dep <from>/,
      'the ids-only entry point must not advertise --run or --dep',
    );
    assert.doesNotMatch(
      withoutTombstone,
      /resolve-plan-run\.js/,
      'the label resolver is deleted',
    );
  });

  it('never instructs the host to read depends_on from bodies by hand', () => {
    const md = readFileSync(DELIVER_MD, 'utf8');
    assertDocOmits(
      md,
      /read `depends_on` \/ `blocked by` from each body/,
      'the graph is resolved from live state, not transcribed by the host',
    );
    assertDocMentions(
      md,
      /discovered, not declared|resolved.*from live state/i,
      'the doc must say the graph is discovered from live state',
    );
  });

  it('drives the beat from live state rather than hand-maintained flags (Story #4594)', () => {
    const md = readFileSync(DELIVER_RUN_MD, 'utf8');
    assert.match(md, /deliver-run\.js \\\n\s*--stories <id,id,\.\.\.>/);
    assertDocOmits(
      md,
      /Seed the first beat/,
      'the seed footgun is structurally impossible — it must not be re-documented',
    );
    assertDocOmits(
      md,
      /--done <csv> --in-flight <n>/,
      'the loop must not ask the host to maintain done / in-flight by hand',
    );
    assertDocOmits(
      md,
      /--dispatched/,
      'the dispatched list is the run ledger, never the operator’s bookkeeping',
    );
  });

  it('documents the wedged verdict as distinct from waiting and from a cycle', () => {
    const md = readFileSync(DELIVER_RUN_MD, 'utf8');
    assert.match(md, /wedged/);
    assert.match(md, /cycleError/);
  });
});

describe('multi-Story order and resume after a context summary', () => {
  it('announces a multi-Story order and proceeds, while a bare invocation still asks', () => {
    const run = readFileSync(DELIVER_RUN_MD, 'utf8');
    const md = readFileSync(DELIVER_MD, 'utf8');
    assertDocMentions(
      run,
      /Present the resolved order and proceed — do not wait for confirmation/,
      'the run must present the order and continue',
    );
    assertDocOmits(
      run,
      /Present the order; wait unless `--yes`/,
      'the confirmation wait must be gone',
    );
    assertDocMentions(
      md,
      /List the open `agent::ready` Stories and ask which to deliver/,
      'a bare invocation must still ask',
    );
  });

  it('deliver-story Step 1 re-derives progress from git log after a context summary', () => {
    const md = readFileSync(DELIVER_STORY_MD, 'utf8');
    assertDocMentions(
      md,
      /After a context summary, re-derive progress from `git log` on `story-<id>` before continuing/,
      'Step 1 must name the post-summary re-derive',
    );
  });
});

/* node:coverage ignore file -- AJV schema declaration (data-as-code); MI < 70 is inherent to large flat schema literals, no business logic to test */

import { ACCEPTANCE_EVAL_DEFAULTS } from './config/acceptance-eval.js';
import {
  AGENT_MODEL_PATTERN,
  ROLE_AGENT_NAMES,
} from './config/agent-models.js';
import { CI_DELIVERY_DEFAULTS } from './config/ci.js';
import { DELIVERY_ROUTING_DEFAULTS } from './config/delivery-routing.js';
import {
  PULL_REQUEST_DELIVERY_DEFAULTS,
  TRAILER_KEY_PATTERN,
} from './config/pull-request.js';
import { WORKTREE_ISOLATION_DEFAULTS } from './config/worktree-isolation.js';
import { SHELL_INJECTION_PATTERN_STRING } from './config-schema-shared.js';
import {
  CODE_REVIEW_SCHEMA,
  QUALITY_SCHEMA,
} from './config-settings-schema-quality.js';
import { EFFORT_LEVELS } from './dispatch/launch-options.js';

const SAFE_STRING = {
  type: 'string',
  not: { pattern: SHELL_INJECTION_PATTERN_STRING },
};

const EXECUTION_SCHEMA = {
  type: 'object',
  description:
    'Serialization and capacity admission of the suite spawns delivery drives.',
  properties: {
    fullSuiteLock: {
      type: 'boolean',
      description:
        "Serialize full-suite spawns (`npm test` / the coverage gate's `captureScript`) behind a repository-level advisory lock shared by every worktree, so two concurrent deliveries do not run two suites against the same cores (see `capacity` / `workloads` for declared runs that may overlap). The lock queues, it never overlaps: a wait that expires with a live holder spawns nothing and exits 75 (resumable), naming the holder. A dead or non-heartbeating holder is taken over, and a broken lockfile proceeds unserialized, so the lock can never fail a delivery. Set false — or export `MANDREL_FULL_SUITE_LOCK=0` for one invocation — to disable.",
      default: true,
    },
    capacity: {
      type: 'integer',
      minimum: 1,
      description:
        "Story #5668. The admission budget, in weight units (CPU workers), shared by every suite spawn across this repository's worktrees and sessions — runs in other repositories on the host are not counted. Unset → the host's `os.availableParallelism()`. A declared workload is admitted while the live weights plus its own fit, first-in-first-out: nothing overtakes an earlier live waiter, so a queued full suite is never starved — except a `workloads[].backfill` run, which may pass earlier declared waiters it fits beside, only while the oldest has waited under 300 s.",
    },
    workloads: {
      type: 'array',
      description:
        "Story #5668. Suite commands declared safe to run alongside others. A spawn whose argv (whitespace-normalized) EXACTLY equals `command` takes that `weight` and `resources`; anything else — and every spawn when this list is empty, the default — runs exclusively (full capacity, today's serialization). Isolation is never inferred from a flag or prefix; a weight comes from the entry, or from its `tiers` as sized by its own `sizeCommand`. `weight` must count the run's nested worker pool (`--workers 4` → 4), and a full suite needs its own entry before anything can overlap it. Two runs naming a common `resources` entry (a database fixture, a shared coverage file) never overlap; worktree-local outputs need none. A weight above `capacity` refuses the run with exit 78 — nothing spawns, no credit is recorded. An expired wait still exits 75, resumably. Scheduling never changes a run's credit identity. `MANDREL_FULL_SUITE_LOCK=0` (one invocation) or `fullSuiteLock: false` turns admission off entirely; reach for the env hatch only when you have checked the runs share nothing.",
      items: {
        type: 'object',
        required: ['command', 'weight'],
        properties: {
          command: {
            ...SAFE_STRING,
            minLength: 1,
            description:
              'The exact suite argv, as `project.commands.test` spells it (or `<pm> run <captureScript>` for coverage capture).',
          },
          weight: {
            type: 'integer',
            minimum: 1,
            description:
              'CPU workers the run occupies, including its nested pool.',
          },
          resources: {
            type: 'array',
            uniqueItems: true,
            items: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' },
            description:
              'Names of shared resources this run needs exclusively.',
          },
          tiers: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              required: ['maxFiles', 'weight'],
              properties: {
                maxFiles: { type: 'integer', minimum: 0 },
                weight: { type: 'integer', minimum: 1 },
              },
              additionalProperties: false,
            },
            description:
              'Story #5963. Slice-size tiers: the run books the weight of the first tier (ascending `maxFiles`) whose `maxFiles` covers the count `sizeCommand` prints; none, a sizing failure or a tier weight above `weight` books the full `weight`. Requires `sizeCommand`.',
          },
          sizeCommand: {
            ...SAFE_STRING,
            minLength: 1,
            description:
              "Story #5963. Argv (no shell, 60 s bound) printing the slice's test-file count as its last stdout line; run in the spawn's cwd and env just before reserving. Requires `tiers`.",
          },
          backfill: {
            type: 'boolean',
            default: false,
            description:
              'Story #5963. Let this run be admitted ahead of earlier waiters when every one is declared, fits beside it within `capacity` and shares no resource with it, and the oldest has waited under 300 s.',
          },
        },
        dependencies: { tiers: ['sizeCommand'], sizeCommand: ['tiers'] },
        additionalProperties: false,
      },
      default: [],
    },
    preflightConcurrency: {
      type: 'integer',
      minimum: 1,
      default: 1,
      description:
        "Story #5997. The most handoff preflight checks that may run at once. `1` (the default) is the serial preflight. Above 1, typecheck, lint and format (close's independent gates) may also run in up to N − 1 extra lanes, each admitted through suite admission with no wait under close's argv for that gate; a miss hands the check back to the serial lane. When lanes are admitted (and not under `--report-all`), the handoff's duplication re-score scan also overlaps preflight instead of running before it: a moved row is committed at a join before the independent baseline compare runs, and the preflight credits re-key onto that commit. Set it per host in `.agentrc.local.json`: whether a host can afford a second CPU-heavy check is a per-host fact.",
    },
  },
  additionalProperties: false,
};

const DOCS_FRESHNESS_SCHEMA = {
  type: 'object',
  description:
    'Documentation-freshness scope: the files a change of consequence is expected to touch. Read by the audit-documentation lens to seed its target set; no delivery gate enforces it.',
  properties: {
    paths: {
      type: 'array',
      items: { ...SAFE_STRING, minLength: 1 },
      description:
        'Repo-relative documentation paths the audit-documentation lens adds to its target set.',
      default: ['README.md'],
    },
  },
  additionalProperties: false,
};

const DELIVER_RUNNER_SCHEMA = {
  type: 'object',
  description: 'Bounded-concurrency knob for the /mandrel-deliver fan-out.',
  properties: {
    concurrencyCap: {
      type: 'integer',
      minimum: 1,
      description:
        'Maximum ready Stories dispatched by /mandrel-deliver at once. Default 3. Moderate by design — keeps host-quota consumption predictable while allowing a small ready-set fan-out. Set 1 for strictly sequential delivery; raise further on hosts with adequate parallel-agent quota. See deliver.md for the sequencing model and throughput tradeoff.',
      // Runtime reads DEFAULT_DELIVER_RUNNER; a parity test keeps them equal.
      default: 3,
    },
    footprintGuard: {
      type: 'string',
      enum: ['enforce', 'advisory'],
      description:
        "How a file-footprint collision affects dispatch. 'enforce' (default, and the behaviour to keep unless you have a reason) withholds a Story whose footprint races a peer admitted this beat or one still in flight — the guard encodes delivery-time-only knowledge (open implementation windows, foreign leases, ground that moved since planning) that no depends_on edge can carry. 'advisory' still DETECTS every collision and reports each would-be withhold in the tick envelope, but lets dispatch follow the declared depends_on edges alone — a deliberate throughput trade for a run whose ordering is fully declared. See stories-wave-tick.js and helpers/deliver-reference.md.",
      default: 'enforce',
    },
  },
  additionalProperties: false,
};

const WORKTREE_ISOLATION_SCHEMA = {
  type: 'object',
  description:
    'Per-Story git worktree provisioning. Each Story is implemented in its own checkout so concurrent siblings never share a working tree.',
  properties: {
    enabled: {
      type: 'boolean',
      description:
        'When true, `single-story-init.js` materializes a worktree per Story. False implements every Story in the main checkout, which is only safe for strictly serial delivery.',
      default: WORKTREE_ISOLATION_DEFAULTS.enabled,
    },
    root: {
      type: 'string',
      minLength: 1,
      description:
        'Directory the per-Story worktrees are created under: repo-relative (resolved against the main checkout), absolute, or `~`-prefixed. Outside the repository they go under `<root>/<main checkout dir name>/`. Precedence: `MANDREL_WORKTREE_ROOT` env > `.agentrc.local.json` > `.agentrc.json` > `.worktrees`. Refused when it holds shell meta-characters, resolves inside a `.git` directory, is the filesystem root or home directory, or resolves to or above the main checkout. Required whenever `enabled` is explicitly true.',
      default: WORKTREE_ISOLATION_DEFAULTS.root,
    },
    nodeModulesStrategy: {
      type: 'string',
      enum: ['per-worktree', 'clone', 'symlink', 'pnpm-store'],
      description:
        'How each worktree gets its dependencies. `clone` copy-on-writes the main checkout tree (fast, cross-platform); `per-worktree` runs a full install; `symlink` links the shared tree (POSIX only unless `allowSymlinkOnWindows`); `pnpm-store` re-links from the pnpm content store.',
      // Not imported: the runtime constant is `per-worktree` on win32.
      default: 'clone',
    },
    primeFromPath: {
      type: ['string', 'null'],
      minLength: 1,
      description:
        'Absolute path to an existing `node_modules` tree to prime new worktrees from, instead of the main checkout. `null` uses the main checkout.',
      default: WORKTREE_ISOLATION_DEFAULTS.primeFromPath,
    },
    allowSymlinkOnWindows: {
      type: 'boolean',
      description:
        'Permit the `symlink` strategy on win32, where it needs Developer Mode or elevation. Off by default so a Windows consumer fails over to a strategy that works.',
      default: WORKTREE_ISOLATION_DEFAULTS.allowSymlinkOnWindows,
    },
    reapOnSuccess: {
      type: 'boolean',
      description:
        "Remove the Story's worktree once its PR merges. False keeps it for post-mortem inspection.",
      default: WORKTREE_ISOLATION_DEFAULTS.reapOnSuccess,
    },
    bootstrapFiles: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      description:
        "Gitignored files copied from the main checkout into every new worktree. A worktree checks out tracked files only, so local secrets would otherwise be missing. `.agentrc.local.json` is not copied by default: a worktree reads the main checkout's live overlay.",
      default: [...WORKTREE_ISOLATION_DEFAULTS.bootstrapFiles],
    },
  },
  additionalProperties: false,
  allOf: [
    {
      if: {
        properties: { enabled: { const: true } },
        required: ['enabled'],
      },
      // biome-ignore lint/suspicious/noThenProperty: JSON Schema if/then keyword
      then: { required: ['root'] },
    },
  ],
};

const CLOSE_SCHEMA = {
  type: 'object',
  description:
    'Close-time posture (Story #5954). `baseSync` decides whether close and a handoff re-run merge `origin/<baseBranch>` before validating; the `revalidate*` keys decide what close re-runs after that merge.',
  properties: {
    baseSync: {
      type: 'string',
      enum: ['always', 'on-conflict'],
      description:
        "`always` (default) merges `origin/<baseBranch>` on every close, as before. `on-conflict` first runs a conflict-only probe and skips the merge when it is conflict-free (`git merge-tree --write-tree`) and the incoming and Story paths are disjoint (raw paths, `baselines/` and renames included); `check-baselines` then compares against the merge-base and the terminal envelope's `baseSync` says why. Any other probe answer merges as today. A handoff applies the probe only on a re-run. Opt in only behind a merge queue that re-tests the merged tree and with no up-to-date-branch requirement: a semantic conflict the probe cannot see surfaces in CI, and coverage is measured on the pre-merge tree.",
      default: 'always',
    },
    revalidateAfterBaseSync: {
      type: 'string',
      enum: ['full', 'ci'],
      description:
        "What close re-runs after base-sync merged `origin/<baseBranch>`. `full` (default) re-runs every gate, as before. `ci` defers `typecheck`, `lint` and the coverage capture to the CI checks named in `revalidateCiChecks` — never spawned, reported `deferred`, the capture writing `Coverage-deferred: base-sync-ci` — but only for a conflict-free merge commit whose pre-sync head carries `typecheck` and `lint` pass evidence, with no incoming path under `revalidateAlwaysPaths` and, when the capture is registered, a `coverage.ciRatchetCheck`. Any other close re-runs everything and the terminal envelope's `revalidation` names why.",
      default: 'full',
    },
    revalidateCiChecks: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      uniqueItems: true,
      description:
        'The CI check names (check-run or status context) a `revalidateAfterBaseSync: "ci"` deferral leans on. Absent or empty, the mode falls back to a full re-run.',
    },
    revalidateAlwaysPaths: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      description:
        'Globs (dotfiles included) for whole-repo invariants: a base merge bringing in any matching path always re-runs every gate under `revalidateAfterBaseSync: "ci"`.',
    },
  },
  additionalProperties: false,
};

const MERGE_WATCH_SCHEMA = {
  type: 'object',
  description:
    "Knobs consumed by the close-and-land merge wait (Story #4543). `mode` (Story #4698) selects the close-time merge posture. `maxWaitSeconds` bounds ONE invocation of the merge wait and its expiry returns a resumable `pending` terminal with no label mutation; `maxBudgetSeconds` bounds the CUMULATIVE wait across resumes (anchored at the latest of the PR's createdAt, its latest auto-merge arm and its merge-queue entry, so a `--wait` resume does not restart the clock while a re-close that re-arms or a queue entry gets a fresh budget) and exhausting it is the genuine give-up that classifies and blocks. The poll cadence is internal (at most 30s while checks run, at most 10s once they are green and the PR is unmerged); it and the cap of 3 behind-the-base updates are not configurable.",
  properties: {
    mode: {
      type: 'string',
      enum: ['sync', 'async'],
      description:
        'Close-time merge-wait posture (Story #4698). `sync` (default) keeps the in-close foreground merge wait unchanged. `async` caps the per-invocation wait to a short ~60s probe window — long enough to catch an instant merge and, via the head-anchored required-check predicate, an instantly-red required check — then returns the resumable `pending` terminal (exit 3) with a `nextCommand`. Opt in when slow CI makes the foreground wait routinely expire: the worker launches `nextCommand` in the background instead of burning the host tool slot polling. `maxBudgetSeconds` (the cumulative give-up) is unchanged.',
    },
    maxWaitSeconds: {
      type: 'integer',
      minimum: 1,
      description:
        'Per-invocation merge-wait bound (seconds). Default 300 (5 minutes) — chosen to fit inside a single host tool invocation (~10 min ceiling) alongside the close gates that precede the wait. Expiry yields `pending` (exit 3), never a block. Headless callers with no host ceiling raise this to land in one block.',
    },
    maxBudgetSeconds: {
      type: 'integer',
      minimum: 1,
      description:
        "Cumulative wall-clock budget (seconds) across merge-wait resumes, anchored at the latest of the PR's createdAt, its latest auto-merge arm (`autoMergeRequest.enabledAt`) and its merge-queue entry (`mergeQueueEntry.enqueuedAt`, read over GraphQL), so a re-close that re-arms or a queue entry starts a fresh budget; with none readable it falls back to the invocation start. A PR queued longer than this blocks as `checks-pending-timeout`. Default 3600 (60 minutes). Exhausting this classifies the block and transitions the Story to agent::blocked.",
      default: 3600,
    },
  },
  additionalProperties: false,
};

const ROUTING_SCHEMA = {
  type: 'object',
  description:
    'v2 delivery-spawn routing: role-scoped boot contexts and the ceremony profile. The v1 singleDelivery epic-route kill-switch was removed in Stage 6; the freshCriticSampleRate sampling floor was retired in Story #5313 and the derived-level ceremony routing in Story #5343.',
  properties: {
    roleScopedAgents: {
      type: 'boolean',
      description:
        'Epic #4478 (M7-B). Kill-switch for the role-scoped boot contexts. When true (default), a converted delivery spawn (`story-worker`, `acceptance-critic`) boots on its own `.claude/agents/<role>.md` system prompt instead of re-paying the full entry-doc (AGENTS.md or CLAUDE.md) @-import closure. When false, every converted spawn falls back to `subagent_type: general-purpose` — the instant, code-rollback-free per-consumer revert, and the universal escape for hosts that ignore `.claude/agents/`. The fallback is the full-closure agent that ran before M7-B, so flipping it off never drops a gate.',
      default: DELIVERY_ROUTING_DEFAULTS.roleScopedAgents,
    },
    ceremonyProfile: {
      type: 'string',
      enum: ['minimal', 'standard', 'strict'],
      description:
        'Acceptance-ceremony depth — who authors the Story acceptance verdict. minimal and standard (default) = the inline self-eval, whatever the diff touches; strict = a fresh-context maker-blind critic. Review depth is a separate decision and still derives `deep` for any sensitive path (review-depth.js).',
      default: DELIVERY_ROUTING_DEFAULTS.ceremonyProfile,
    },
    closeAndLand: {
      type: 'boolean',
      description:
        'When true (default), single-story-close lands through merge in one close. Opt out per-run with --no-wait-merge.',
      default: DELIVERY_ROUTING_DEFAULTS.closeAndLand,
    },
    sessionTitles: {
      type: 'boolean',
      description:
        'When true (default), plan, deliver, orchestrate, audit and QA runs retitle the top-level host session with a stage glyph (○ planning, ◔ planned, ◑ in progress, ◕ landing, ● done, ⊗ blocked) via session-title.js, on hosts that expose a session-title tool (the Claude desktop app; CLI, Codex and cloud sessions stay untitled). Allowlist mcp__ccd_session_mgmt__set_session_title in .claude/settings.json so a rename needs no prompt; the doctor session-title-allowlist advisory reports when it is missing. False makes session-title.js answer apply: false, so no step renames anything.',
      default: DELIVERY_ROUTING_DEFAULTS.sessionTitles,
    },
    agentModels: {
      type: 'object',
      description:
        'Per-role model override for the role-scoped agents, keyed by role name (`story-worker`, `acceptance-critic`, `plan-critic`, `auditor`, `comment-classifier`; any other key is a validation error). A value is a Claude Code agent model: an alias (`sonnet`, `opus`, `haiku`), a full model id, or `inherit` (the operator\'s session model). It replaces the role file\'s `model:` frontmatter default when `sync-claude-agents` projects `.claude/agents/<role>.md`. Defaults: story-worker, acceptance-critic and plan-critic `inherit` (a checker runs at least as strong as the maker); auditor `sonnet` (a read-heavy lens sweep); comment-classifier `sonnet` (a high-volume judging pass). Nothing here selects or changes the operator\'s session model, and a one-Story run stays inline in that session. A multi-Story close records the dispatched story-worker\'s resolved model as `telemetry.workerModel` beside `workerTokens` (null for an inline close), so opting workers down, e.g. `{ "story-worker": "sonnet" }`, is decided from measured outcomes.',
      propertyNames: { enum: [...ROLE_AGENT_NAMES] },
      additionalProperties: { type: 'string', pattern: AGENT_MODEL_PATTERN },
      default: {},
    },
  },
  additionalProperties: false,
};

const CI_DELIVERY_SCHEMA = {
  type: 'object',
  description:
    'CI-aware delivery namespace (Story #4356, Epic #4355): the merge posture and the advisory-check policy.',
  properties: {
    autoMerge: {
      type: 'string',
      enum: ['trust-ci', 'strict'],
      description:
        "Story #4356 (Epic #4355). Merge posture. 'trust-ci' (default) merges once required checks pass; 'strict' skips arming auto-merge, so the operator owns the merge; it adds no review gate.",
      default: CI_DELIVERY_DEFAULTS.autoMerge,
    },
    blockOnAdvisoryFailure: {
      type: 'boolean',
      description:
        'Story #5096. When true (default), delivery refuses to arm — and disarms — GitHub native auto-merge while a non-required (advisory) check is genuinely red on the PR head and GitHub reports the PR mergeable anyway (mergeStateStatus=UNSTABLE). `--auto` waits on REQUIRED contexts only, so without this a red advisory quality gate merges unattended. Set false to restore the pre-#5096 behaviour verbatim.',
      default: CI_DELIVERY_DEFAULTS.blockOnAdvisoryFailure,
    },
    advisoryAllowlist: {
      type: 'array',
      items: { type: 'string' },
      description:
        'Story #5096. Check-run names exempt from blockOnAdvisoryFailure — a red run whose name matches exactly never blocks arming. Matching is exact; an unnamed run can never match and always blocks.',
      default: [...CI_DELIVERY_DEFAULTS.advisoryAllowlist],
    },
    rerunAdvisory: {
      type: 'integer',
      minimum: 0,
      description:
        'Story #5266. How many times close may re-run a failed advisory workflow run before blocking on it, per close invocation. Default 0: close spends no CI minutes and issues no GitHub mutation on an advisory red unless asked. At n > 0 the failed run(s) are re-run within that allowance and the merge wait re-polls inside its existing budget, landing or blocking on the re-run verdict. Overridden per invocation by --rerun-advisory <n>.',
      default: CI_DELIVERY_DEFAULTS.rerunAdvisory,
    },
  },
  additionalProperties: false,
};

const PULL_REQUEST_DELIVERY_SCHEMA = {
  type: 'object',
  description:
    'Story #5875. What close writes into the pull request it opens, beyond the title and the `Closes #<id>` line.',
  properties: {
    bodyTrailers: {
      type: 'array',
      items: { type: 'string', pattern: TRAILER_KEY_PATTERN },
      uniqueItems: true,
      description:
        'Story #5875. Git-trailer keys close lifts from the Story branch commits into the PR body, for a consumer whose required check reads a body line (e.g. `Policy-impact`). For each key the last branch commit carrying `<Key>: <value>` as a trailer wins, and the line is appended after the auto-opened marker and before any `BREAKING CHANGE:` footer. A key no commit carries appends nothing and logs one info line. Workers record the value with `git commit --trailer`. Default [] leaves the body unchanged.',
      default: [...PULL_REQUEST_DELIVERY_DEFAULTS.bodyTrailers],
    },
  },
  additionalProperties: false,
};

const HANDOFF_CHECK_ITEMS = {
  type: 'object',
  properties: {
    cmd: { type: 'string', minLength: 1 },
    args: { type: 'array', items: { type: 'string' } },
  },
  required: ['cmd'],
  additionalProperties: false,
};

const HANDOFF_SCHEMA = {
  type: 'object',
  description:
    "Story #5960. What `story-handoff.js` runs beyond close's own gates.",
  properties: {
    firstChecks: {
      type: 'array',
      items: HANDOFF_CHECK_ITEMS,
      description:
        "Story #6099. Cheap consumer checks the handoff preflight runs first, in order, beside close's independent baseline compare: each `{ cmd, args? }` runs in the worktree without a shell, with `MANDREL_HANDOFF_STEP=preflight`. A non-zero exit settles `fix-required` naming the check and quoting its failure rows, before typecheck, lint, format, quality-preview, the ratchets or the held review start; under `--report-all` the rest still run. Listing `node .agents/scripts/check-comment-citations.js` here installs the comment-citation checker, which then owns that rule in the held review and the review cap (the reviewer prompt in `.agents/scripts/lib/orchestration/review-providers/code-review.js`). Default [] runs only the compare first.",
      default: [],
    },
    postSeatChecks: {
      type: 'array',
      items: HANDOFF_CHECK_ITEMS,
      description:
        "Story #5960. Consumer checks the handoff re-runs in its post-capture step, after the seat commits the Story's new baseline rows: each `{ cmd, args? }` runs in the worktree without a shell, with `MANDREL_HANDOFF_STEP=post-capture`, and a non-zero exit settles `fix-required`. Declare the check a consumer downgrades during `preflight` (keyed on `MANDREL_HANDOFF_STEP`) here, so a row the seat did not write still fails the handoff; while any is declared the preflight `lint` credit is withheld until they pass at HEAD. Skipped under a coverage deferral, which records the held `lint` pass instead, so a downgraded check is not re-asserted on that host (CI must run it). Default [] runs nothing extra.",
      default: [],
    },
    earlyReview: {
      type: 'boolean',
      default: false,
      description:
        'Start the held review once the preflight fast lane (`firstChecks`, the overlapped re-score join and the baseline compare) is clean, beside the remaining preflight checks, so a first run can return a preflight finding and a review CRITICAL in one envelope. Only when the run is not `--report-all`, no review deposit exists or the existing one matches the diff, and the probe could size the three-dot diff (a diff over `delivery.codeReview.maxChunkChars` starts early too, reviewed in chunks); otherwise the review starts after a clean preflight. It trades extra review computations, made stale by the preflight fix, for fewer handoff runs. Default false.',
    },
  },
  additionalProperties: false,
};

const ORCHESTRATE_COMMAND_PROPS = {
  cmd: { type: 'string', minLength: 1 },
  args: { type: 'array', items: { type: 'string' } },
};

const ORCHESTRATE_SCHEMA = {
  type: 'object',
  description:
    'Story #6040. Project facts `/mandrel-orchestrate` cannot derive: how this repository re-queues an ejected PR, and the release veto. Thresholds and authority defaults are constants, not config.',
  properties: {
    requeueCommand: {
      type: 'object',
      properties: ORCHESTRATE_COMMAND_PROPS,
      required: ['cmd'],
      additionalProperties: false,
      description:
        'Story #6040. `{ cmd, args? }` the inventory offers for an eligible ejected PR; `{pr}` in an arg is replaced by the PR number. Run without a shell, and only when the operator granted `requeue`. Unset, the inventory reports `command: null`.',
    },
    releaseVeto: {
      type: 'object',
      properties: {
        prLabel: { type: 'string', minLength: 1 },
        ...ORCHESTRATE_COMMAND_PROPS,
      },
      required: ['prLabel', 'cmd'],
      additionalProperties: false,
      description:
        'Story #6040. `{ prLabel, cmd, args? }`: on a PR carrying `prLabel`, the inventory runs `cmd` (no shell, main checkout) and a non-zero exit holds a re-queue or auto-merge arm on that PR. Unset, no PR is vetoed.',
    },
  },
  additionalProperties: false,
};

const REFACTOR_STAGE_SCHEMA = {
  type: 'object',
  description:
    'Opt-in, config-gated post-green refactor checkpoint wired into story-deliver (Story #3430, Epic #3418). Strictly additive and default-OFF: when disabled, story-deliver behaves exactly as before. Advisory only — never changes existing close-validation gate semantics.',
  properties: {
    enabled: {
      type: 'boolean',
      description:
        'When true, story-deliver runs an advisory post-green refactor stage (core/code-review-and-quality skill, Post-Green Refactor Pass) after the suite is green. Default false — when unset the stage is skipped and close-validation gate semantics are unchanged.',
      default: false,
    },
  },
  additionalProperties: false,
};

const ACCEPTANCE_EVAL_SCHEMA = {
  type: 'object',
  description:
    'Story #3819. Bounded per-Story acceptance self-eval loop. After the implementation commits land and before the Story-implementation phase flips to `closing`, an independent (fresh-context) critic pass scores the caller-injected change set against each inline `acceptance[]` item, redrafts the unmet items, and re-evaluates — capped at `maxRounds` redraft rounds (0 = scored once, no redraft), then escalates to `agent::blocked` when criteria remain unmet. There is no `enabled` flag: the scoring pass is a hard cutover (always on).',
  properties: {
    maxRounds: {
      type: 'integer',
      minimum: 0,
      description:
        'Maximum number of redraft rounds before escalation. Default 2; 0 means the verdict is scored once with no redraft round (Story #5313 dropped the hard ceiling and the floor-of-one clamp). It also sets the held-review cap (below 1 counts as 1): story-handoff blocks with `review-cap` when one CRITICAL survives this many review rounds (a re-raise counts only when a verifier confirmed it, or none ran), after twice this many stalled rounds (an earlier open CRITICAL still there), or after four times this many CRITICAL rounds of any kind.',
      default: ACCEPTANCE_EVAL_DEFAULTS.maxRounds,
    },
  },
  additionalProperties: false,
};

// `retroProposals` defaults off: the auto-filer's output was mostly noise.
const FEEDBACK_LOOP_SCHEMA = {
  type: 'object',
  description:
    'Opt-in toggles for anything posted to the tracker unasked: the retro auto-file graduator and the per-Story outcome record. Both default to OFF (Story #5341).',
  properties: {
    retroProposals: {
      type: 'boolean',
      description:
        'When true, the retro auto-files its actionable routed proposals as meta::<framework-gap|consumer-improvement> + friction::<category> issues via the graduator pre-parsed-findings seam, and the rendered retro sections list the filed issue numbers instead of paste-ready gh command stanzas. Defaults to false (Story #5341), which renders the command stanzas instead.',
      default: false,
    },
    outcomeRecord: {
      type: 'boolean',
      description:
        'When true, every close and confirm-merge attempt upserts one `story-outcome` structured comment on the Story issue: a JSON record of each attempt (status, cause, failed gates, mandrel version) plus a carried-forward summary, read back by story-outcomes-report.js. Defaults to false, which makes no extra GitHub call.',
      default: false,
    },
  },
  additionalProperties: false,
};

// Families with no recoverable Story id (audits, plan dirs) use a fixed
// 7-day age floor.
const TEMP_RETENTION_SCHEMA = {
  type: 'object',
  description:
    'Story #4794. Auto-purge of spent temp artifacts once their Story lands. ' +
    'Classification is an allowlist: only the declared classes below are ever ' +
    'deleted, so unrecognized files under tempRoot are reported with their ' +
    'size and left alone (`/clean-temp` is the operator path for them). ' +
    'signals.ndjson is never purged by any path.',
  properties: {
    enabled: {
      type: 'boolean',
      description:
        "Master switch. Default true — reclaiming a landed Story's gate " +
        'transcripts and validation evidence is the behaviour, and this knob ' +
        'turns it off. When false every purge path is a reported no-op.',
      default: true,
    },
    classes: {
      type: 'object',
      description:
        'Per-class opt-out. Each defaults to true; set one false to keep that ' +
        'family while the rest are purged.',
      properties: {
        orchestrationLogs: {
          type: 'boolean',
          description:
            '<tempRoot>/orchestration/*.log — close gate transcripts and ' +
            'terse-result detail dumps.',
          default: true,
        },
        validationEvidence: {
          type: 'boolean',
          description:
            'Per-Story validation-evidence.json, lifecycle.ndjson, and ' +
            'manifest.md under the standalone and per-run story trees.',
          default: true,
        },
        auditResults: {
          type: 'boolean',
          description:
            '<tempRoot>/audits/ — audit lens reports (audit-results/) and audit working artifacts.',
          default: true,
        },
        planDirs: {
          type: 'boolean',
          description:
            '<tempRoot>/plan-<slug>/ — abandoned plan authoring dirs. ' +
            'Age-floored only; the current run is always excluded.',
          default: true,
        },
        scratch: {
          type: 'boolean',
          description:
            '<tempRoot>/scratch/ — agent-authored scratch. ' +
            '`scratch/story-<id>/` is purged when that Story lands; any ' +
            'other `scratch/` entry is age-floored.',
          default: true,
        },
      },
      additionalProperties: false,
    },
  },
  additionalProperties: false,
};

const ENVIRONMENT_CAPACITY = { type: 'integer', minimum: 1 };

/** 43 characters, so `model::<m>` fits GitHub's 50-character label limit. */
const DISPATCH_MODEL = {
  type: 'string',
  pattern: AGENT_MODEL_PATTERN,
  maxLength: 43,
};

const DISPATCH_MODELS_SCHEMA = {
  type: 'array',
  description:
    "Extra model aliases or full model ids a `model::<m>` Story label may pick for `mandrel dispatch`, beyond `opus`, `sonnet`, `haiku` and every environment's own `model`. A label naming any other model refuses the launch.",
  items: DISPATCH_MODEL,
  uniqueItems: true,
  default: [],
};

const ENVIRONMENTS_SCHEMA = {
  type: 'object',
  description:
    'Named delivery environments for `mandrel dispatch`, keyed by name (lowercase letters, digits and hyphens, at most 31 characters). `target` is where the delivery runs and `capacity` how many Stories may hold the environment at once (default 1). A `local` entry may set `command`, the argv started for a Story with `{id}` replaced by the Story id and `{sessionId}` by a fresh UUID per launch (default `["claude", "-p", "/mandrel-deliver {id}", "--session-id", "{sessionId}", "--name", "◑ #{id}", "--output-format", "stream-json", "--verbose", "--model={model}", "--effort={effort}"]`), spawned without a shell. A `local` entry may also set `model` and `effort` (`low`, `medium`, `high`, `xhigh` or `max`), the defaults its `{model}` / `{effort}` placeholders take; a Story\'s `model::` / `effort::` label overrides them, and an argv element whose placeholder resolves to nothing is dropped. A `claude-cloud` entry fires a Claude Code routine instead: it requires `routine` (the routine id, `trig_…`) and `tokenEnv` (the NAME of the environment variable holding the routine token, never the token) and takes no `command`. Unset, one implicit `local` environment with capacity 1 is used. `.agentrc.local.json` adds or overrides an entry through the usual merge.',
  propertyNames: { pattern: '^[a-z0-9][a-z0-9-]{0,30}$' },
  additionalProperties: {
    oneOf: [
      {
        type: 'object',
        properties: {
          target: { const: 'local' },
          capacity: ENVIRONMENT_CAPACITY,
          command: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', minLength: 1 },
          },
          model: DISPATCH_MODEL,
          effort: { enum: [...EFFORT_LEVELS] },
        },
        required: ['target'],
        additionalProperties: false,
      },
      {
        type: 'object',
        properties: {
          target: { const: 'claude-cloud' },
          capacity: ENVIRONMENT_CAPACITY,
          routine: { type: 'string', pattern: '^trig_[A-Za-z0-9_]+$' },
          tokenEnv: { type: 'string', pattern: '^[A-Z][A-Z0-9_]*$' },
        },
        required: ['target', 'routine', 'tokenEnv'],
        additionalProperties: false,
      },
    ],
  },
};

export const DELIVERY_SCHEMA = {
  type: 'object',
  description:
    'Everything `/mandrel-deliver` and `single-story-close` consume: worktree isolation, runner concurrency, docs freshness, quality gates, merge/CI watch, review ceremony, and the feedback loop.',
  properties: {
    execution: EXECUTION_SCHEMA,
    docsFreshness: DOCS_FRESHNESS_SCHEMA,
    tempRetention: TEMP_RETENTION_SCHEMA,
    deliverRunner: DELIVER_RUNNER_SCHEMA,
    worktreeIsolation: WORKTREE_ISOLATION_SCHEMA,
    // Gate-level schemas (`config/gates/*.schema.js`) compose in here.
    quality: QUALITY_SCHEMA,
    mergeWatch: MERGE_WATCH_SCHEMA,
    close: CLOSE_SCHEMA,
    codeReview: CODE_REVIEW_SCHEMA,
    refactorStage: REFACTOR_STAGE_SCHEMA,
    acceptanceEval: ACCEPTANCE_EVAL_SCHEMA,
    feedbackLoop: FEEDBACK_LOOP_SCHEMA,
    ci: CI_DELIVERY_SCHEMA,
    pullRequest: PULL_REQUEST_DELIVERY_SCHEMA,
    handoff: HANDOFF_SCHEMA,
    orchestrate: ORCHESTRATE_SCHEMA,
    routing: ROUTING_SCHEMA,
    environments: ENVIRONMENTS_SCHEMA,
    dispatchModels: DISPATCH_MODELS_SCHEMA,
  },
  additionalProperties: false,
};

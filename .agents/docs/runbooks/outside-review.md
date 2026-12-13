# Outside-model review

`outside-review.js` sends your codebase to a model from a different family
than the one that wrote it, and writes what comes back as an audit report. It looks for what an author cannot check in its own work:
unrecorded decisions, unchallenged first designs, shortcuts past a gate, one
concern solved several ways, and tests that assert the implementation.

It is opt-in. Nothing in delivery runs it, and it never gates a close.

```bash
node .agents/scripts/outside-review.js                            # asks
node .agents/scripts/outside-review.js --provider openai          # dry run
node .agents/scripts/outside-review.js --provider openai --send   # sends
```

## Modes

`--mode` picks how much is sent and to whom.

| Mode | Sends | Calls |
| --- | --- | --- |
| `quick` (default) | The skeleton, plus any source `--scope` or `--since` adds, in one request. | One reviewer call, plus one if you name a challenge provider. |
| `standard` | The skeleton and the full source of every file in scope, split into partitions. | One ledger call, then one reviewer call per partition. |
| `fleet` | The same as `standard`, to two or more providers. | One ledger call, one reviewer call per partition per provider, up to one challenge call per provider, and one synthesis call. |

`quick` is cheap and reads signatures. `standard` and `fleet` read bodies and
tests, so their findings rest on the code itself. In `fleet`, agreement between
providers ranks a finding higher.

```bash
node .agents/scripts/outside-review.js --provider openai --mode standard
node .agents/scripts/outside-review.js --provider openai --provider gemini \
  --mode fleet --budget-tokens 400000 --send
```

`fleet` takes `--provider` once for each provider. The first one named makes
the ledger and synthesis calls, and `--model`, `--base-url`, `--api-key-env`
and `--context-tokens` apply to it alone; the others use their presets. The
script makes every call itself as a plain API request, so a run behaves the
same in any agent host, in CI and in a bare shell.

### What a partitioned run does

1. **Ledger.** The first provider reads the skeleton and lists the design
   decisions the code appears to rest on. Every later call receives that list.
2. **Review.** The files in scope are split into partitions and each is
   reviewed in its own call. Every reviewer request starts with the same
   charter, skeleton and ledger, so a provider that caches a matching prefix
   bills it once.
3. **Challenge.** In `fleet`, each finding is argued against by a provider that
   did not raise it, taken in rotation. A finding every provider raised on its
   own is not challenged. `standard` challenges only when you pass
   `--challenge-provider`; `fleet` ignores that flag.
4. **Synthesis.** In `fleet`, the script first merges findings that share a
   file, a dimension and nearby lines, records every provider that raised
   each, and keeps the highest severity any of them gave. The first provider is then asked to rank them and mark near-duplicates.
   Its reply can only reorder and merge: a reply that adds a finding, changes a
   severity, loses a finding, merges findings of different severity or carries
   other text is discarded, and the script's own order stands. The report says
   which happened, and lists each finding merged as a duplicate among the
   dropped.

### Partitions

Files are grouped by top-level directory, then by which files import each
other, and packed so that a request stays under 60 percent of the smallest
context window among the providers. The same tree and limit always produce the
same partitions. A test travels with the file it tests. A file too large for
any partition is not sent in full and is listed in the report under
**Not reviewed**.

`--scope full` (the default) reviews every sendable file. A `--scope` glob or
a `--since` ref narrows the review to the matching files and their paired
tests.

### The token budget

`standard` and `fleet` do not send without `--budget-tokens <n>`. Run the mode
without `--send` first: the dry run prints the partition count, the calls each
role makes per provider, the token estimate, and the budget that covers the
estimate with a 25 percent margin. The wizard offers that figure as the
default.

Before each call the script adds the call's estimated input to the tokens
already spent, counted from each reply's reported usage (or the estimate when
a provider reports none). A call that would cross the budget is not made. Calls
already in flight finish, and the report is written from what came back: its
summary reads `Partial: budget reached` with the partitions reviewed out of the
total, and the script exits 3.

### Resuming

Every reply is stored under `temp/audits/outside/<runId>/calls/`, keyed by a
hash of the provider, model and request. `--resume <runId>` reuses them: a
stored call makes no request and spends no budget, so resuming a partial run
with a larger budget pays only for what is missing. The partial-run message
prints the exact flag. A stored call holds the request and the reply, never a
key or an authorization header.

### Concurrency and rate limits

`--concurrency <n>` sets how many calls run at once per provider (default 4).
A 429 from a provider halves that provider's concurrency for the rest of the
run, down to 1, and the call is retried with backoff. Other providers are not
slowed.

### `--by-dimension`

`--by-dimension` splits each reviewer call into one call per charter
dimension. There are five dimensions, so it makes five times the reviewer
calls and sends each partition five times. Leave it off unless a single call
per partition is returning shallow findings; check the cost with a dry run
first.

## Progress

A sending run prints one line as each call settles:

```text
[outside-review] call 7 of 62: review-p3-openrouter-shortcut-1 (openrouter) 412,345 in / 9,120 out; 2,904,551 of 46,254,440 budget tokens
```

It names the call, its provider and its tokens, and under a budget the
running total. A reply taken from a resumed run says so and spends nothing; a
call the budget refuses says it was not sent. A reply that fails validation
is asked once more, so the count can pass the planned number.

## The wizard

Run the script in a terminal with no `--provider` and it asks for what the
flags left out, so you can pass some inputs and be asked for the rest. A run
with `--provider` (or the three flags of an unlisted endpoint) never asks.
Without a terminal a missing `--provider` exits 1 and names the flag.

Every answer is checked when you give it, and a wrong one is asked again
with the reason:

- A list is picked from by number or name. A list longer than 20 is not
  printed: type part of a name to narrow it, then pick.
- A yes/no question takes `y` or `n` (Enter takes the default) and nothing
  else.
- The model must be one the provider lists, whenever the list could be
  fetched. A preset default the provider no longer lists is not offered.
- A `--scope` or `--exclude` glob must match a file that can be sent, and `--since`
  must be a git ref in this checkout.
- The budget and the concurrency are whole numbers of 1 or more.
- `--resume` is picked from the stored runs, and is not asked when there are
  none.
- A remembered answer that no longer passes its check is not offered.

On any path, flags included, a `--scope` that matches no tracked file is
refused, and a `standard` or `fleet` run with no source file to review refuses
to send.

The questions come in this order:

1. **Mode.** `quick`, `standard` or `fleet`. It comes first because later
   questions depend on it.
2. **Provider.** Every preset is listed with whether its key variable is set.
   `fleet` takes two or more: type them on one line, by number or name,
   separated by spaces (`1 2`). The other modes take one. The wizard asks
   again until the count fits the mode.
3. **Model.** The ids the provider's `/models` endpoint returns; pick one by
   number or type any id. When the list cannot be fetched you type the id, with
   the preset's default offered. In `fleet` the model applies to the first
   provider; the others use their preset's default.
4. **Scope**, then the optional inputs: a `--since` ref, `--exclude` globs
   (separated by spaces), `--effort` and, outside `fleet`, a challenge
   provider.
   Once the scope, since and exclude answers are in, the wizard scans what
   they select for secret patterns. On a match it lists each `path:line` and
   offers to exclude those files and continue; a no ends the run. Nothing that
   matches is ever sent, and the excluded files are remembered as the next
   run's default.
5. **Partitioned-mode questions**, asked only for `standard` and `fleet`:
   whether to split reviewer calls by dimension, the token budget (the
   estimate plus a quarter is offered, and it counts the by-dimension answer),
   the concurrency and a run id to resume.
6. **Confirm.** The file count, call count, token estimate and each destination
   host, and for a partitioned mode the partitions, the calls per role per
   provider and the budget. Answering `y` is your consent to send, in place of `--send`. Any other
   answer exits 0 with nothing sent. A dollar estimate of the input is shown
   only when the provider's model list carries prices, which `openrouter`'s
   does.

Press Enter to take the default shown in brackets; type `-` to clear one. Your
answers are saved to `temp/audits/outside/last-answers.json` and offered as the
defaults next time. That file never holds a key.

### `--questions`

`--questions` prints the same question set as one JSON array and exits, asking
and sending nothing. It needs no terminal. Each entry is
`{ id, flag, kind, prompt, choices, default }`, where `kind` is `select`,
`multiselect`, `text` or `confirm`, and each provider choice carries
`apiKeyEnv` and `keyPresent`. A host workflow uses it to ask through its own
question UI and then passes the answers back as flags. It has no question that
asks for a key.

## The dry run

Without `--send` the script makes no network call. It writes the skeleton and
a manifest, then prints the file count, bytes, token estimate (characters
divided by four), call count and destination host. In `standard` and `fleet`
it prints the plan as well: partitions, calls per role per provider and the
budget. Read
`temp/audits/outside/<runId>/skeleton.md` to see exactly what would leave the
machine before you send anything.

## Providers

| Name | Base URL | Key variable |
| --- | --- | --- |
| `openai` | `https://api.openai.com/v1` | `OPENAI_API_KEY` |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta/openai` | `GEMINI_API_KEY` |
| `openrouter` | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` |

Each preset carries a default model and a context window. `--model` and
`--context-tokens` override them; check both against the provider's current
model list, because the shipped values age.

Add your own presets in `.agents/local/outside-review/providers.json`:

```json
{
  "providers": {
    "house": {
      "baseUrl": "https://llm.internal.example/v1",
      "apiKeyEnv": "HOUSE_LLM_KEY",
      "defaultModel": "house-1",
      "contextTokens": 128000
    }
  }
}
```

A local preset cannot reuse a shipped name. For a one-off endpoint, skip the
preset and pass `--base-url`, `--api-key-env` and `--model`; the endpoint must
speak the OpenAI Chat Completions API. A base URL must be `https:` unless the
host is `localhost`, `127.0.0.1` or `[::1]`.

## Credentials

Each provider's key is looked for in this order:

1. The environment variable the preset names, after the project's `.env` is
   loaded.
2. One line on stdin, with `--api-key-stdin`.
3. In the wizard only, a prompt that does not echo what you type.

A typed or piped key is used for that one run and held in memory only. No key
is ever written to a log line, an error, a stored artifact, the answers file or
the report. `--api-key <value>` is refused: a key on the command line lands in
shell history and the process list.

```bash
pass show openai/key | node .agents/scripts/outside-review.js \
  --provider openai --send --api-key-stdin
```

`--api-key-stdin` reads the first line of a piped stdin. Because it uses up
stdin, nothing can be asked: every other input must be a flag. It is refused
unless exactly one selected provider (the reviewer or the challenger) lacks
its environment variable, and refused when stdin is a terminal.

### Saving a typed key

After a call succeeds with a key you typed, the wizard offers to append it to
`.env`. The offer is made only when `git check-ignore -q .env` succeeds, so a
key cannot be saved into a file git would commit. Saying yes appends one
`NAME=value` line, and creates `.env` with mode 0600 when it does not exist. A
name already defined in `.env` is left as it is. Saying no leaves disk
untouched.

## What is sent

Candidates are the files `git ls-files` lists, so nothing gitignored is ever
sent. `.env*` files, lockfiles, binary files and files over 256 KiB are always
left out, and `--exclude <glob>` (repeatable) removes more.

The skeleton holds a depth-limited file tree, the relative-import graph, the
exported declarations of JS and TS files with their bodies stripped, and a
capped copy of `AGENTS.md`, `CLAUDE.md`, `docs/decisions.md`,
`docs/architecture.md`, `package.json`, CI workflows and schema or migration
files.

Every piece of file text that would be sent is scanned for private-key headers
and common provider token prefixes. One hit refuses the run and names the
`path:line`. There is no override: remove the secret or exclude the file.

## Scope

In `quick` mode:

| Flag | Sends |
| --- | --- |
| `--scope full` (default) | The skeleton only. |
| `--scope <glob>` | The skeleton, plus the full source of matching files and their paired tests. |
| `--since <ref>` | The skeleton, plus the full source of files changed since the ref and their paired tests. |

A test is paired when it is named `<name>.test.*` or `<name>.spec.*`, or sits
under a `__tests__` directory and imports the file. A payload over 60 percent
of the context window is refused with both numbers; narrow the scope.

## Other flags

- `--effort <level>` sets the provider's reasoning effort. It is left out of
  the request when you do not pass it.
- `--challenge-provider <name>` adds one adversarial call that argues against
  each finding. Findings it marks as stylistic preference are dropped. It may
  name the reviewing provider.

## The report

The report is written to `temp/audits/audit-results/audit-outside-results.md`
in the audit finding format, so `/audit-to-stories` reads it like any lens
report (it files under the `custom` lens).

The script, not the model, decides what survives. A finding is kept only when
its evidence names a tracked file and the cited symbol or quote is found there;
the line shown is the line the script found. Everything dropped is listed with
its reason on the self-cross-check line. Severity stops at High: an unverified
finding cannot be Critical.

Each finding carries three extra fields:

- **Raised by:** each provider and model that raised it.
- **Survived challenge:** `yes`, `raised by all` (a `fleet` finding every
  provider raised, which is not challenged), or `not run`.
- **Verified:** `source` when every cited file was sent in full to the call
  that raised it, otherwise `skeleton-only`.

Within a severity, findings more providers raised come first. For a `standard`
or `fleet` run the summary also lists the calls made and reused, the tokens
spent against the budget, the files not reviewed, and whether the run was
partial.

The skeleton, manifest, replies and `findings.json` for each run are kept
under `temp/audits/outside/<runId>/`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Report written, dry run, or send declined. |
| 1 | Refused or failed. |
| 3 | Partial report: the token budget was reached. |

## Recording your own verdicts

After checking findings against the code, record the outcome in a JSON file
keyed by the finding ids in `findings.json`:

```json
{
  "verdicts": {
    "F1": { "verdict": "confirmed", "note": "read the module" },
    "F2": { "verdict": "refuted", "note": "the ADR exists" }
  }
}
```

```bash
node .agents/scripts/outside-review.js --verdicts verdicts.json
```

This re-renders the report from the latest run with no network call (add a
`runId` field to pick another run). A confirmed finding shows
`Verified: source (host)`; a refuted one moves to the dropped list with your
note. Do not edit the report by hand: its tally is cross-checked.

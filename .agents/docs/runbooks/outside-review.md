# Outside-model review

`outside-review.js` sends a skeleton of your codebase to a model from a
different family than the one that wrote it, and writes what comes back as an
audit report. It looks for what an author cannot check in its own work:
unrecorded decisions, unchallenged first designs, shortcuts past a gate, one
concern solved several ways, and tests that assert the implementation.

It is opt-in. Nothing in delivery runs it, and it never gates a close.

```bash
node .agents/scripts/outside-review.js                            # asks
node .agents/scripts/outside-review.js --provider openai          # dry run
node .agents/scripts/outside-review.js --provider openai --send   # sends
```

## The wizard

Run the script in a terminal with no `--provider` and it asks for what the
flags left out, so you can pass some inputs and be asked for the rest. A run
with `--provider` (or the three flags of an unlisted endpoint) never asks.
Without a terminal a missing `--provider` exits 1 and names the flag.

The questions come in this order:

1. **Provider.** Every preset is listed with whether its key variable is set.
2. **Model.** The ids the provider's `/models` endpoint returns; pick one by
   number or type any id. When the list cannot be fetched you type the id, with
   the preset's default offered.
3. **Scope**, then the optional inputs: a `--since` ref, `--exclude` globs
   (separated by spaces), `--effort` and a challenge provider.
4. **Confirm.** The file count, call count, token estimate and each destination
   host. Answering `y` is your consent to send, in place of `--send`. Any other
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
divided by four), call count and destination host. Read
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

- **Raised by:** the provider and model.
- **Survived challenge:** `yes`, or `not run`.
- **Verified:** `source` when every cited file was sent in full, otherwise
  `skeleton-only`.

The skeleton, manifest, raw replies and `findings.json` for each run are kept
under `temp/audits/outside/<runId>/`.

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

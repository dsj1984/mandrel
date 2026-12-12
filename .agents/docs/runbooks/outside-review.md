# Outside-model review

`outside-review.js` sends a skeleton of your codebase to a model from a
different family than the one that wrote it, and writes what comes back as an
audit report. It looks for what an author cannot check in its own work:
unrecorded decisions, unchallenged first designs, shortcuts past a gate, one
concern solved several ways, and tests that assert the implementation.

It is opt-in. Nothing in delivery runs it, and it never gates a close.

```bash
node .agents/scripts/outside-review.js --provider openai          # dry run
node .agents/scripts/outside-review.js --provider openai --send   # sends
```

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

The key is read only from the environment variable the preset names, after the
project's `.env` is loaded. There is no key flag: `--api-key` is refused. The
key is never written to a log line, an error, a stored artifact or the report.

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

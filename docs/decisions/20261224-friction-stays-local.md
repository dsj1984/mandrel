# ADR 20261224-friction-stays-local: Friction records stay on disk for a reader to open; nothing files, rolls up or ledgers them

**Status:** Accepted
**Date:** 2026-12-24
**Surface:** `.agents/scripts/lib/observability/signals-writer.js`
**Story:** #6457
**Supersedes:** [`20260806-lifecycle-bus-retired`](20260806-lifecycle-bus-retired.md)

### Context

After every landing Mandrel read a month of friction records, drafted issues
from them, and wrote a report. Next to that it kept a merge ledger, and offered
webhook and comment events for it. Counted on 2026-12-24:

- The filer had opened six issues in this repository, all between 2026-07-29
  and 2026-08-02. Five were closed as not planned, and two named a test
  fixture. In a consumer repository most of what it filed was closed as not
  planned too, including every recent one.
- No code or workflow read the report it wrote when it filed nothing.
- No code outside tests read `lifecycle.ndjson`. The friction comment and the
  close envelope already said the same thing.
- `merge.unlanded` and `merge.flip-failed` could be allowlisted for a webhook,
  and nothing sent them.

### Decision

- **The filer goes whole:** the proposal composer, the code that filed, the
  roll-up after each landing and each run, its toggle, the `recovered` markers
  that only cancelled incidents out for it, and the `source` tag that only it
  read. The per-run epilogue goes too: without the roll-up it only repeated
  what each close reports as `tail.epicRollup`.
- **The friction records stay.** The runtime still writes them, and close
  telemetry, the opt-in outcome record, the hotspot ranking and
  `/mandrel-leverage` read them.
- **The merge ledger goes,** with its schemas, its document and its two events.
  This is what `20260806-lifecycle-bus-retired` had kept when it deleted the
  bus. A merge that does not land posts its friction comment, and a block an
  operator must clear sends the blocked alert.
- **A list of names holds only names something writes.** The comment types and
  the event allowlists lose every entry without a writer. Both check writes
  only, so old comments stay readable.
- **CI-gap filing and planning's feedback read stay,** and send their requests
  through `gh-exec.js` like everything else.

### Consequences

- A project that had filing turned on stops getting those issues. Someone who
  wants the records reviewed runs `/mandrel-leverage`.
- Records on disk that carry a `source` tag or a `recovered` marker stay valid,
  and the readers keep skipping the markers.
- The temp purge still removes a `lifecycle.ndjson` an older version left.
- A new reader of friction must act on what it reads, and a new store beside
  the records needs a reader first.

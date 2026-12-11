# ADR 20260519-adapter-layer-removed: Delete the `IExecutionAdapter` abstraction (superseded)

**Status:** Superseded by [ADR 20260828-5077a](20260828-5077a.md)
**Date:** 2026-05-19
**Full text:** `git show mandrel-v2.34.0:docs/decisions.md`

Deleted the `IExecutionAdapter` abstraction — that half holds and is not revisited — and named the dispatch manifest as the replacement cross-runtime contract. No producer ever wrote one; the Story's own GitHub surface is the dispatch record.

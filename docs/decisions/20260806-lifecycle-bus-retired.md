# ADR 20260806-lifecycle-bus-retired: Delete the lifecycle bus; the close path owns its side effects directly (superseded)

**Status:** Superseded by [`20261224-friction-stays-local`](20261224-friction-stays-local.md)
**Date:** 2026-08-06
**Full text:** `git show mandrel-v2.148.0:docs/decisions/20260806-lifecycle-bus-retired.md`

Deleted the lifecycle event bus, whose listeners had all moved into the close path as direct calls, and kept only an append-only ledger of merges that did not land. The bus stays deleted. The ledger went later, because nothing ever read it.

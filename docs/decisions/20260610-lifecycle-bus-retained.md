# ADR 20260610-lifecycle-bus-retained: Keep the lifecycle bus; collapse-by-deletion is already done (superseded)

**Status:** Superseded by [`20260806-lifecycle-bus-retired`](20260806-lifecycle-bus-retired.md)
**Date:** 2026-06-10
**Full text:** `git show mandrel-v2.140.0:docs/decisions.md`

Kept the lifecycle bus for the close-tail, where schema validation before any side effect and emitted-before-completed ordering earned their cost, and declined a rewrite to direct calls. The v2 cutover moved every close-tail side effect into the close path, leaving the bus with no publisher, and Story #5024 deleted it.

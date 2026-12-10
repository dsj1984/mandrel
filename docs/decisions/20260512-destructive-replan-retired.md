# ADR 20260512-destructive-replan-retired: Epic #1182 — retire `delete-epic.js`; re-plan = edit-spec + reconcile (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](20260726-v2-story-collapse.md)
**Date:** 2026-05-12
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Retired `delete-epic.js` in favour of a declarative `epic.yaml` edited then reconciled, so re-planning was never destructive. The v2 collapse removed the Epic spec, the reconciler, and the whole re-plan surface; a Story is re-planned by editing its `## Spec` in place.

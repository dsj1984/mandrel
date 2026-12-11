# ADR 20260611-two-tier-hierarchy: Remove the Feature tier (Epic → Story) (superseded)

**Status:** Superseded by [ADR 20260726-v2-story-collapse](20260726-v2-story-collapse.md)
**Date:** 2026-06-11
**Full text:** `git show mandrel-v2.16.0:docs/decisions.md`

Deleted the Feature tier end to end and published Epic → Story as the only shape (`epic-spec.schema.json` v4.0.0, `stories[]` at the spec root). The v2 collapse then removed the Epic tier as well, so no tier hierarchy survives.

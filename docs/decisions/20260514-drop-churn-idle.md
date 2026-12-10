# ADR 20260514-drop-churn-idle: Drop `churn` + `idle` from active perf-signal taxonomy (superseded)

**Status:** Superseded by [ADR 20260828-5077b](20260828-5077b.md)
**Date:** 2026-05-14
**Full text:** `git show mandrel-v2.34.0:docs/decisions.md`

Dropped `churn` and `idle` from the active perf-signal taxonomy, pinned the wired set as `{rework, retry, hotspot}`, and promised leftover config keys would be ignored rather than rejected. `hotspot` went with Epic #4406 and the `delivery.signals` block is now closed, so those keys fail AJV validation.

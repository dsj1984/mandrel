# API & Endpoint Conventions

This rule applies when designing, changing, or reviewing a REST or GraphQL API
surface.

**The project's own convention wins.** Every shape below is a default. When the
project documents a convention, or its existing endpoints already share one,
follow that instead and do not migrate a surface to these defaults unasked. Use
a default where the project has none, and never mix two shapes on one surface.

**Three things are forbidden under any convention:** an unbounded list, a leaked
internal detail, and a skipped authorization check. The sections below say what
each means.

## Payload Formatting

- JSON keys and query parameters: `camelCase` (`?sortBy=createdAt`).
- URLs: lowercase `kebab-case` with plural nouns and no verbs
  (`GET /api/user-profiles`, not `GET /api/getUserProfiles`).
- Booleans: an `is`/`has`/`can` prefix. Enum values: `UPPER_SNAKE_CASE`.

## Response Envelope

The default shape of a handled error response:

```json
{
  "success": false,
  "error": {
    "code": "ERROR_CODE_SNAKE_CASE",
    "message": "Human-readable explanation of why it failed.",
    "details": { }
  }
}
```

- `success` is a literal `false`. A successful response may omit the envelope
  and return the resource directly, but never carries `success: false`.
- `error.code` is a machine-readable `UPPER_SNAKE_CASE` identifier
  (`VALIDATION_ERROR`, `RESOURCE_NOT_FOUND`).
- `error.message` is one human-readable sentence.
- `error.details` is optional structured context (a Zod flatten output, the
  conflicting field name). Omit it when empty.

**Never leak internal detail.** No error, whatever its shape or status, carries
a stack trace, an internal identifier or an implementation detail.

## HTTP Status Codes

Use the standard meanings and invent no project-specific codes. The defaults
that settle a choice: **400** for a validation failure, **401** for a missing or
invalid token, **403** for an authenticated caller without permission, **404**
for a resource that does not exist, **409** for a duplicate or a version
conflict, **201** for a `POST` that created a resource.

## Validation Status

A validation failure, schema parse errors and missing required fields included,
returns **400** with `error.code = "VALIDATION_ERROR"`. Field errors may go in
`error.details`.

**Authorization is never skipped, and it comes first.** Every protected endpoint
checks it server-side
([`security-baseline.md`](security-baseline.md) § Authorization). A caller who
may not invoke the endpoint gets the 401 or 403 without validation running.

## Pagination

**Every list endpoint is bounded.** It paginates, and it clamps or rejects a
page size above its documented maximum; it never honours one unbounded.

Offset and cursor pagination are both acceptable. Follow the one the project
uses; choose a cursor (`cursor` in, `nextCursor` out) for a large or
fast-changing collection. The default for a project with neither is `page`
(1-based) and `pageSize`, with this envelope:

```json
{
  "items": [],
  "pagination": {
    "page": 1,
    "pageSize": 20,
    "totalItems": 137,
    "totalPages": 7
  }
}
```

## Authoring Checklist

Before opening a PR that adds or edits an API surface:

- [ ] The surface follows the project's own convention, or the defaults above
      where it has none.
- [ ] Every endpoint has typed input and output schemas, committed with the
      implementation.
- [ ] Every list is bounded, no error leaks internal detail, and every
      protected endpoint checks authorization.
- [ ] New fields are additive and optional (backward compatible). When a
      removal is unavoidable, use expand–contract: ship the replacement,
      migrate consumers, then delete the old surface in a later release.
- [ ] Every public function or endpoint states its caller obligations
      (input preconditions, required call ordering, ownership) in its
      JSDoc/TSDoc or schema, and the contract tier carries a negative test
      for each obligation the surface rejects.

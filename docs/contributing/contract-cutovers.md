# Contract Cutovers — No Shim Layer

This rule applies when a change alters one of Mandrel's own contracts: a config
or baseline shape, a schema, a lifecycle payload, a ticket label, a dispatch
artifact, or the public API of a script. It does not govern a consumer's product
API, which keeps the expand–contract rule in
[`api-conventions.md`](../../.agents/rules/api-conventions.md).

Mandrel ships as the `mandrel` npm package. Consumers pin an exact lockfile
version, so they opt into a break when they upgrade.

1. **Hard cutovers only.** A contract change ships as a single in-tree migration
   of every producer and consumer. There is no parallel old-shape support code,
   no read-side tolerance branch, and no feature flag that toggles between the
   two shapes.
2. **The PR diff IS the migration.** The PR that lands on `main` already moved
   every internal call site; consumers adopt the new shape by upgrading
   (`mandrel update`).
3. **No deprecation ledger, no version-windowed sunsets.** The old shape is
   deleted in the same PR. Nothing is tracked as "to be removed in vX.Y", and
   two shapes never run side by side for a release window.

When authoring one:

- If you are tempted to add a "legacy shape" branch to a parser or resolver,
  **don't**: update every call site instead, and delete the old shape in the
  same PR.
- If you cannot land every call site in one PR, such as a cross-repository
  change, the contract change is too large for one cutover. Split the contract
  itself, not the rollout.
- A schema version is an **identifier**, so a consumer can detect "I cannot read
  this artifact". It is not an invitation to keep several readers alive.

## Making the break visible

A hard cutover is only honest if the consumer can find out about it. Declare it
as
[`git-conventions-reference.md` § Declaring a breaking change](../../.agents/rules/git-conventions-reference.md#declaring-a-breaking-change)
says. Removing a key from a block that is `additionalProperties: false` is a
break: a config that was silently ignored before now fails validation.

Consumers whose on-disk state must change also need a migration: a retired
config key is one entry in `lib/migrations/retired-keys.js`, and anything else
is a step, described in
[`lib/migrations/README.md`](../../lib/migrations/README.md).

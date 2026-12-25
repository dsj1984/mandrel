# Migrations

What an upgrade changes in a consumer project beyond `.agents/`. There are two
kinds, and one runner ([`index.js`](./index.js)) applies both.

## Retiring a config key

Add one entry to [`retired-keys.js`](./retired-keys.js). No step file, no
registry edit, and no test of its own:

```js
{
  path: 'delivery.routing.ceremonyProfile',      // a key, or a whole block
  reason: 'a fresh reviewer now judges every Story',
  retiredIn: '2.148.0',                          // write the next minor version
  movedTo: 'delivery.codeReview.maxRounds',      // only when the value has a new home
}
```

- Remove the key from the config schema in the same change.
  `__tests__/retired-keys.test.js` fails when the list names a key the schema
  still accepts, or a `movedTo` it does not know.
- Every migration run applies the whole list, whatever the version range: the
  installed schema refuses every key on it. `retiredIn` is for readers.
- The list runs after the registered steps, so a step can still read a block
  that an entry removes. Use that when a value has to be changed on the way.
- Entries apply in order. To keep one key of a retired block, put the entry
  that moves it before the entry that removes the block.
- A move never overwrites a value already set at the new path. Parent blocks
  left empty go too, except a top-level one.
- `.agentrc.json` and `.agentrc.local.json` are each cleaned on their own, and
  a file without a retired key is not rewritten.
- Each entry that applies prints one line: the file, the key, the old value,
  and its new path or the `reason`.

## Anything else: a registered step

A file in `steps/`, added to the `migrations` array (sorted by `version`):

```js
{
  version: '1.4.0',                  // the version the step brings the project to
  description: 'rename foo to bar',  // printed as `migrated 1.4.0: rename foo to bar`
  detect(ctx) { return boolean },    // true while the step still needs applying
  apply(ctx) { /* make the change */ },
}
```

`ctx` carries `projectRoot`, `fs` and `log`.

Two rules keep reruns safe, because every `mandrel sync` probes every step
again:

- **`detect` returns `false` once `apply` has run on the same project.** A step
  that keeps matching fires on every sync, and `mandrel update` reports it as
  drift forever.
- **Match only state the current version rejects or no longer uses, never a
  value that is still valid.** Otherwise a sync undoes a project's own setting.

## When migrations run

`mandrel sync` applies what is pending right after it copies `.agents/`, before
anything reads the config. `mandrel update` runs that `sync` from the new
version and has no migration phase of its own. `mandrel migrate` does the same
on demand. npm's postinstall only copies files: it never migrates.

The last version whose migrations all succeeded is kept in
`.agents/.mandrel-migrated-version`, which the support floor below is checked
against. A run probes every step and every retired key, whatever that version
is. A step that throws leaves the file alone, so the next run tries again.

`mandrel migrate --from <version> --to <version>` instead selects the
registered steps with `from < version <= to`. Updaters released before `sync`
migrated by itself still call it.

## The support floor

An upgrade may start from 2.97.0 or later, and no step for 2.97.0 or earlier
ships any more. `mandrel sync`, npm's postinstall and `mandrel migrate` refuse
an older project before they write anything. They judge the recorded migrated
version, else `.agents/.mandrel-version`, and refuse nothing when neither
exists. The message sends the project through one release first, the waypoint.

Both versions are constants in [`../cli/sync.js`](../cli/sync.js). To raise the
floor, delete the steps at or below it and check that the waypoint still
carries them: it must be a published release that has every step being deleted
and whose own floor admits the projects being turned away.

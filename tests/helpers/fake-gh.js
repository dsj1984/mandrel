/**
 * Fake of the `lib/gh-exec.js` `gh` facade for the single-story-close suites.
 * `handler(args)` gets the argv the real `gh` would have received and returns
 * a value or throws. A `--json` call resolves to the handler result (`[]` when
 * nullish); any other call resolves to `{ stdout, stderr: '', code: 0 }`.
 *
 * `api` and `pr.view` are opt-in because production code branches on whether
 * the member exists.
 */
export function makeFakeGh(handler, { api = false, view = false } = {}) {
  const dispatch = async (args) => {
    const raw = handler(args);
    if (args.includes('--json')) return raw ?? [];
    const stdout = typeof raw === 'string' ? raw : (raw?.stdout ?? '');
    return { stdout, stderr: '', code: 0 };
  };
  const json = (fields) =>
    Array.isArray(fields) && fields.length ? ['--json', fields.join(',')] : [];
  const gh = {
    pr: {
      list: (flags = [], fields) =>
        dispatch(['pr', 'list', ...flags, ...json(fields)]),
      create: (flags = []) => dispatch(['pr', 'create', ...flags]),
      merge: (id, flags = []) =>
        dispatch(['pr', 'merge', String(id), ...flags]),
    },
  };
  if (api) gh.api = () => dispatch(['api', '-X', 'POST', 'graphql']);
  if (view) {
    gh.pr.view = (id, fields) =>
      dispatch(['pr', 'view', String(id), ...json(fields)]);
  }
  return gh;
}

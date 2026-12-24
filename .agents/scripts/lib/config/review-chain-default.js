/**
 * The one default review chain: the factory's unset/empty fallback and the
 * runtime schema's declared default. `llm-review` (the first available of
 * `claude` and `codex`, the delivery host's first) is `optional` so hosts
 * with neither CLI record a missing verdict instead of failing.
 */
export const DEFAULT_REVIEW_PROVIDERS = Object.freeze([
  Object.freeze({
    name: 'llm-review',
    scopes: Object.freeze(['story']),
    optional: true,
  }),
]);

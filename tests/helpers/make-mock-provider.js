/**
 * Shared mock-provider factory for orchestration unit tests.
 *
 * `makeMockProvider` centralises the safe defaults so unrelated tests
 * are insulated from new gate labels:
 *
 *   - `labels` defaults to `['acceptance::n-a']` — the canonical waiver
 *     label that lets the acceptance-spec reconciler short-circuit
 *     without scanning features. Tests that do not care about acceptance
 *     coverage inherit the waiver for free.
 *   - The returned `getTicket(id)` echoes the requested `id` and merges
 *     the resolved `labels`, `title`, and `body` into the ticket shape.
 *   - Any override key (e.g. `getTicket`, `getEpic`, `getTicketDependencies`)
 *     **replaces** the corresponding default field rather than merging
 *     into it. This is intentional: tests that need bespoke behaviour
 *     opt in by supplying their own implementation.
 */

const DEFAULT_LABELS = ['acceptance::n-a'];

export function makeMockProvider({
  labels = DEFAULT_LABELS,
  title = 'Test Ticket',
  body = '',
  ...overrides
} = {}) {
  const resolvedLabels = Array.isArray(labels) ? [...labels] : DEFAULT_LABELS;

  const defaults = {
    async getTicket(id) {
      return {
        id,
        title,
        body,
        labels: [...resolvedLabels],
      };
    },
  };

  return { ...defaults, ...overrides };
}

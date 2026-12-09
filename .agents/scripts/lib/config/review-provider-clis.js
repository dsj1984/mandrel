/** Each review provider's CLIs, in probe order with no host. Built-ins only. */
const clis = {
  'code-review': ['claude'],
  'security-review': ['claude'],
  codex: ['codex'],
  'llm-review': ['claude', 'codex'],
};

for (const order of Object.values(clis)) Object.freeze(order);

const REVIEW_PROVIDER_CLIS = Object.freeze(clis);

/**
 * A provider's probe order for the delivery host: the host's own CLI first
 * when the provider can use it, otherwise the host-less order.
 *
 * @param {string} name
 * @param {string|null} [host]
 * @returns {ReadonlyArray<string>|undefined}
 */
export function probeOrderFor(name, host = null) {
  const order = REVIEW_PROVIDER_CLIS[name];
  if (!order || !host || !order.includes(host)) return order;
  return [host, ...order.filter((cli) => cli !== host)];
}

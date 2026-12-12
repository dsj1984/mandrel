// Test doubles for the outside-review provider seam.

/** Not hex and not token-shaped, so only the key scrub can remove it. */
export const TEST_KEY = `key-${'zq'.repeat(14)}`;

export function response(status, body, headers = {}) {
  return {
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

/** A 200 Chat Completions body whose message content is `content` as JSON. */
export function chatReply(content, usage = {}) {
  return response(200, {
    choices: [
      {
        message: {
          role: 'assistant',
          content:
            typeof content === 'string' ? content : JSON.stringify(content),
        },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 20, ...usage },
  });
}

/**
 * A fetch double that answers from `queue` in order and records each call
 * with its parsed JSON body. An entry may be a function of the call.
 */
export function fakeFetch(queue) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const call = { url, init, body: JSON.parse(init.body) };
    calls.push(call);
    const next = queue.shift();
    if (next === undefined) throw new Error('fakeFetch: no response queued');
    return typeof next === 'function' ? next(call) : next;
  };
  return { fetchImpl, calls };
}

/** A fetch double for runs that must stay off the network. */
export function forbiddenFetch() {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url) => {
      calls.push(url);
      throw new Error('network call attempted');
    },
  };
}

export function finding(overrides = {}) {
  return {
    title: 'Retry policy is decided twice',
    dimension: 'concept-duplication',
    severity: 'medium',
    evidence: [{ path: 'src/a.js', symbol: 'add' }],
    currentState: 'Two modules each define their own retry loop.',
    recommendation: 'Keep one and import it.',
    acceptanceSignal: 'grep finds a single retry loop.',
    ...overrides,
  };
}

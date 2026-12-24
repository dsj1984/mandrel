import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..', '..');

const cacheMod = await import(
  pathToFileURL(
    path.join(ROOT, '.agents', 'scripts', 'providers', 'github', 'cache.js'),
  ).href
);

const { createInlineTicketCache } = cacheMod;

function ticket(id, extra = {}) {
  return { id, title: `Ticket #${id}`, labels: ['type::task'], ...extra };
}

describe('providers/github/cache.js — createInlineTicketCache', () => {
  it('insert: set() stores a ticket and has()/peek() retrieve it', () => {
    const cache = createInlineTicketCache();
    cache.set(42, ticket(42));
    assert.strictEqual(cache.has(42), true);
    assert.deepStrictEqual(cache.peek(42)?.id, 42);
    assert.strictEqual(cache.has(43), false);
    assert.strictEqual(cache.peek(43), undefined);
  });

  it('peekFresh: returns the ticket when within maxAgeMs', () => {
    let nowVal = 1000;
    const cache = createInlineTicketCache({ now: () => nowVal });
    cache.set(1, ticket(1));
    nowVal = 1500;
    const got = cache.peekFresh(1, 1000);
    assert.strictEqual(got?.id, 1);
  });

  it('peekFresh: maxAgeMs eviction branch — returns undefined when entry is stale', () => {
    let nowVal = 1000;
    const cache = createInlineTicketCache({ now: () => nowVal });
    cache.set(1, ticket(1));
    nowVal = 1000 + 5000; // 5s later
    const got = cache.peekFresh(1, 1000); // 1s window — stale
    assert.strictEqual(
      got,
      undefined,
      'stale entry must evict via peekFresh boundary',
    );
  });

  it('peekFresh: rejects non-finite / negative maxAgeMs', () => {
    const cache = createInlineTicketCache();
    cache.set(1, ticket(1));
    assert.strictEqual(cache.peekFresh(1, Number.NaN), undefined);
    assert.strictEqual(cache.peekFresh(1, Number.POSITIVE_INFINITY), undefined);
    assert.strictEqual(cache.peekFresh(1, -1), undefined);
  });

  it('primeIfAbsent: stores when absent and is a no-op when present', () => {
    const cache = createInlineTicketCache();
    cache.primeIfAbsent(ticket(7));
    assert.strictEqual(cache.has(7), true);

    cache.primeIfAbsent({ id: 7, title: 'updated' });
    assert.strictEqual(cache.peek(7)?.title, 'Ticket #7');
  });

  it('primeIfAbsent: ignores non-ticket shapes', () => {
    const cache = createInlineTicketCache();
    cache.primeIfAbsent(null);
    cache.primeIfAbsent({});
    cache.primeIfAbsent({ id: 'not-a-number' });
    assert.strictEqual(cache.has(0), false);
  });

  it('primeIfAbsent: lazily materialises labelSet from labels when missing', () => {
    const cache = createInlineTicketCache();
    cache.primeIfAbsent({ id: 9, labels: ['a', 'b'] });
    const stored = cache.peek(9);
    assert.ok(stored.labelSet instanceof Set);
    assert.deepStrictEqual([...stored.labelSet], ['a', 'b']);
  });

  it('load: shares the read in flight, stores its answer, and forgets it', async () => {
    const cache = createInlineTicketCache();
    const read = Promise.withResolvers();
    const loading = cache.load(5, () => read.promise);
    assert.strictEqual(cache.pending(5), loading);
    read.resolve(ticket(5));
    await loading;
    assert.strictEqual(cache.pending(5), undefined);
    assert.strictEqual(cache.peek(5)?.id, 5);
  });

  it('load: a failed read rejects and leaves nothing behind', async () => {
    const cache = createInlineTicketCache();
    await assert.rejects(
      cache.load(5, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.strictEqual(cache.pending(5), undefined);
    assert.strictEqual(cache.has(5), false);
  });

  for (const [name, supersede] of [
    ['set', (cache) => cache.set(5, ticket(5, { title: 'newer' }))],
    ['invalidate', (cache) => cache.invalidate(5)],
    [
      'a newer load',
      (cache) => cache.load(5, async () => ticket(5, { title: 'newer' })),
    ],
  ]) {
    it(`load: ${name} supersedes the read in flight, answered or failed`, async () => {
      for (const settle of ['resolve', 'reject']) {
        const cache = createInlineTicketCache();
        const read = Promise.withResolvers();
        const older = cache.load(5, () => read.promise);
        await supersede(cache);
        const kept = cache.peek(5);
        if (settle === 'resolve') {
          read.resolve(ticket(5, { title: 'older' }));
          assert.strictEqual((await older).title, 'older');
        } else {
          read.reject(new Error('late'));
          await assert.rejects(older, /late/);
        }
        assert.strictEqual(cache.peek(5), kept);
        assert.notStrictEqual(kept?.title, 'older');
      }
    });
  }

  it('invalidate: removes a single entry', () => {
    const cache = createInlineTicketCache();
    cache.set(1, ticket(1));
    cache.set(2, ticket(2));
    cache.invalidate(1);
    assert.strictEqual(cache.has(1), false);
    assert.strictEqual(cache.has(2), true);
  });
});

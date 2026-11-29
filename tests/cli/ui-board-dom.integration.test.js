// tests/cli/ui-board-dom.integration.test.js — the `mandrel ui` page driven
// in happy-dom: board.html with board.js evaluated against a stub server,
// real events dispatched and DOM state asserted.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Window } from 'happy-dom';

import { runDispatch } from '../../.agents/scripts/dispatch.js';
import { makeDispatchBoard } from '../helpers/dispatch-board.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.resolve(__dirname, '..', '..', 'lib', 'cli', 'ui');
const PAGE = fs
  .readFileSync(path.join(UI_DIR, 'board.html'), 'utf8')
  .replace(/<script[^>]*><\/script>/, '');
const SCRIPT_URL = pathToFileURL(path.join(UI_DIR, 'board.js')).href;

/** The board state the server would send, from the real status read model. */
async function boardState() {
  const board = makeDispatchBoard([
    { id: 7, labels: ['type::story', 'agent::ready'] },
  ]);
  const { out, deps } = board.capture();
  await runDispatch(['--status', '--json'], deps);
  return { ...JSON.parse(out.join('')), repository: 'o/r' };
}

const GLOBALS = ['window', 'document', 'fetch', 'setInterval', 'clearInterval'];
let saved = null;
let page = null;
let loads = 0;

const settle = async () => {
  for (let i = 0; i < 20; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/**
 * Load the page with `hidden` as the document's visibility. `requests` lists
 * every fetched path; `intervals` every installed refresh callback.
 */
async function loadPage({ hidden = false } = {}) {
  const state = await boardState();
  const window = new Window({ url: 'http://127.0.0.1:4100/' });
  window.document.write(PAGE);
  const visibility = { hidden };
  Object.defineProperty(window.document, 'hidden', {
    configurable: true,
    get: () => visibility.hidden,
  });
  const requests = [];
  const intervals = new Map();
  let nextTimer = 1;
  saved = Object.fromEntries(GLOBALS.map((k) => [k, globalThis[k]]));
  Object.assign(globalThis, {
    window,
    document: window.document,
    fetch: async (url) => {
      requests.push(String(url));
      if (String(url).startsWith('/api/state')) {
        return { status: 200, json: async () => state };
      }
      if (String(url).startsWith('/api/story')) {
        return { status: 404, json: async () => ({ error: 'not-found' }) };
      }
      throw new Error('offline');
    },
    setInterval: (fn) => {
      const id = nextTimer++;
      intervals.set(id, fn);
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
  });
  loads += 1;
  await import(`${SCRIPT_URL}?load=${loads}`);
  await settle();
  page = { window, document: window.document, requests, intervals, visibility };
  return page;
}

afterEach(async () => {
  if (saved) Object.assign(globalThis, saved);
  saved = null;
  await page?.window.happyDOM.close();
  page = null;
});

const byTestId = (document, id) =>
  document.querySelector(`[data-testid="${id}"]`);

function key(target, value, window) {
  const event = new window.KeyboardEvent('keydown', {
    key: value,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

const stateRequests = (requests) =>
  requests.filter((r) => r.startsWith('/api/state'));

describe('the board page in a DOM', () => {
  it('renders the Story card from the state read', async () => {
    const { document } = await loadPage();
    assert.ok(byTestId(document, 'card-7'));
    assert.equal(document.getElementById('repository').textContent, 'o/r');
  });

  it('AC-8: a click on the card body opens the detail panel; Esc closes it', async () => {
    const { document, window, requests } = await loadPage();
    const panel = byTestId(document, 'side-panel');
    assert.equal(panel.hidden, true);
    byTestId(document, 'card-7').querySelector('.card-title').click();
    await settle();
    assert.equal(panel.hidden, false);
    assert.ok(requests.some((r) => r.startsWith('/api/story?id=7')));
    assert.match(panel.textContent, /#7/);
    key(document.body, 'Escape', window);
    assert.equal(panel.hidden, true);
  });

  it('a click on the card body again closes the detail panel', async () => {
    const { document } = await loadPage();
    const card = byTestId(document, 'card-7');
    const panel = byTestId(document, 'side-panel');
    card.click();
    await settle();
    assert.equal(panel.hidden, false);
    card.click();
    assert.equal(panel.hidden, true);
  });

  for (const value of ['Enter', ' ']) {
    it(`opens the detail panel from ${JSON.stringify(value)} on a focused card`, async () => {
      const { document, window } = await loadPage();
      const card = byTestId(document, 'card-7');
      const event = key(card, value, window);
      await settle();
      assert.equal(event.defaultPrevented, true);
      assert.equal(byTestId(document, 'side-panel').hidden, false);
    });
  }

  it('the side panel close button closes it', async () => {
    const { document } = await loadPage();
    const panel = byTestId(document, 'side-panel');
    byTestId(document, 'card-7').click();
    await settle();
    assert.equal(panel.hidden, false);
    byTestId(document, 'side-panel-close').click();
    assert.equal(panel.hidden, true);
  });

  it('AC-8: / focuses the search outside a text control and Esc clears it', async () => {
    const { document, window } = await loadPage();
    const search = byTestId(document, 'board-search');
    const slash = key(document.body, '/', window);
    assert.equal(slash.defaultPrevented, true);
    assert.equal(document.activeElement, search);

    search.value = 'zzz';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.equal(byTestId(document, 'card-7'), null);
    key(search, 'Escape', window);
    assert.equal(search.value, '');
    assert.ok(byTestId(document, 'card-7'));
  });

  it('/ typed inside the search is not taken', async () => {
    const { document, window } = await loadPage();
    const search = byTestId(document, 'board-search');
    search.focus();
    assert.equal(key(search, '/', window).defaultPrevented, false);
  });

  it('collapses an empty column and keeps a column with a card open', async () => {
    const { document } = await loadPage();
    const collapsed = (id) =>
      byTestId(document, `column-${id}`).classList.contains('collapsed');
    assert.equal(collapsed('ready'), false);
    assert.equal(collapsed('blocked'), true);
  });

  it('marks the page as dragging while a card is dragged', async () => {
    const { document, window } = await loadPage();
    const card = byTestId(document, 'card-7');
    const drag = (type) =>
      card.dispatchEvent(
        new window.DragEvent(type, {
          bubbles: true,
          dataTransfer: new window.DataTransfer(),
        }),
      );
    drag('dragstart');
    assert.equal(document.body.classList.contains('dragging'), true);
    drag('dragend');
    assert.equal(document.body.classList.contains('dragging'), false);
  });
});

describe('AC-6: polling follows visibility', () => {
  it('installs no refresh while hidden, then refreshes once and resumes on becoming visible', async () => {
    const { document, window, requests, intervals, visibility } =
      await loadPage({ hidden: true });
    assert.equal(intervals.size, 0);
    const before = stateRequests(requests).length;

    visibility.hidden = false;
    document.dispatchEvent(new window.Event('visibilitychange'));
    await settle();
    assert.equal(stateRequests(requests).length, before + 1);
    assert.equal(intervals.size, 1);

    visibility.hidden = true;
    document.dispatchEvent(new window.Event('visibilitychange'));
    await settle();
    assert.equal(intervals.size, 0);
    assert.equal(stateRequests(requests).length, before + 1);
  });

  it('a visible page polls the state on its interval', async () => {
    const { requests, intervals } = await loadPage();
    const before = stateRequests(requests).length;
    const [tick] = intervals.values();
    await tick();
    assert.equal(stateRequests(requests).length, before + 1);
  });
});

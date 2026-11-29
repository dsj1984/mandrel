/**
 * Wire a pure worker message handler onto a `worker_threads` port. A falsy
 * port (module imported by a test) is a no-op.
 *
 * @param {import('node:worker_threads').MessagePort|null|undefined} port
 * @param {(msg: unknown) => {kind: 'exit'} | {kind: 'reply', message: object}} handle
 * @returns {void}
 */
export function serveWorkerMessages(port, handle) {
  if (!port) return;
  port.on('message', (msg) => deliver(port, handle(msg)));
}

function deliver(port, out) {
  if (out.kind === 'exit') port.close();
  else port.postMessage(out.message);
}

/**
 * @param {unknown} err
 * @returns {string}
 */
export function errorText(err) {
  return typeof err?.message === 'string' ? err.message : String(err);
}

/**
 * A provider key the operator types or pipes instead of exporting. The value
 * is returned to the caller and held nowhere here; the one write to disk is
 * an appended `.env` line, and only where git ignores that file. Every check
 * that cannot be proven safe refuses.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

import { spawnChild } from '../child-exec.js';
import { askLine } from './wizard.js';

const ENV_FILE = '.env';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** What `env-loader` reads back unchanged from an unquoted value. */
const ENV_SAFE_VALUE = /^[\x21\x24-\x26\x28-\x5b\x5d-\x7e]+$/;

const discard = () =>
  new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });

/**
 * One line read with terminal echo off. Readline's echo goes to a discarding
 * stream and the terminal is in raw mode, so the typed characters are drawn
 * nowhere. Refuses when raw mode cannot be turned on and confirmed.
 *
 * @param {{ input: NodeJS.ReadStream, output: { write: (s: string) => void } }} io
 * @param {string} prompt
 * @returns {Promise<string>} the trimmed line; empty when nothing was typed
 */
export async function readSecret({ input, output }, prompt) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    throw new Error(
      'cannot read a key here: terminal echo cannot be turned off',
    );
  }
  const rl = createInterface({ input, output: discard(), terminal: true });
  return new Promise((resolve, reject) => {
    if (input.isRaw !== true) {
      reject(new Error('cannot read a key: terminal echo is still on'));
      return;
    }
    output.write(prompt);
    rl.once('line', (line) => resolve(line.trim()));
    rl.once('SIGINT', () => reject(new Error('cancelled at the key prompt')));
    rl.once('close', () => reject(new Error('input closed at the key prompt')));
  }).finally(() => {
    rl.close();
    output.write('\n');
  });
}

/**
 * `--api-key-stdin`: one line from a piped stdin, for the single selected
 * provider whose variable is unset.
 *
 * @param {{ input: NodeJS.ReadableStream,
 *   targets: Array<{ apiKeyEnv: string }>,
 *   env: Record<string, string|undefined> }} args
 * @returns {Promise<{ name: string, key: string }>}
 */
export async function readPipedKey({ input, targets, env }) {
  if (input.isTTY) {
    throw new Error(
      '--api-key-stdin refused: stdin is a terminal, which would echo the key; pipe it, or drop the flag to be asked at a hidden prompt',
    );
  }
  const lacking = [
    ...new Set(targets.map((target) => target.apiKeyEnv)),
  ].filter((name) => !env[name]);
  if (lacking.length !== 1) {
    throw new Error(
      lacking.length === 0
        ? '--api-key-stdin refused: every selected provider already has its key in the environment'
        : `--api-key-stdin refused: one line cannot supply ${lacking.length} keys (${lacking.join(', ')}); set all but one in the environment`,
    );
  }
  const key = (await askLine({ input }, '')).trim();
  if (key.length === 0) {
    throw new Error('--api-key-stdin refused: the line on stdin is empty');
  }
  return { name: lacking[0], key };
}

/**
 * Whether a key may be saved: true only when git itself reports `.env`
 * ignored. A tracked `.env`, a directory outside a repository and a git that
 * cannot run all answer false.
 *
 * @param {string} root
 * @param {{ spawn?: typeof spawnChild }} [opts]
 */
export function envFileIgnored(root, { spawn = spawnChild } = {}) {
  const result = spawn('git', ['check-ignore', '-q', ENV_FILE], { cwd: root });
  return result.status === 0;
}

const definesName = (text, name) =>
  text
    .split('\n')
    .some((line) => new RegExp(`^\\s*(export\\s+)?${name}\\s*=`).test(line));

/** `null` when absent; throws when `.env` is anything but a regular file. */
function readEnvFile(file) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isFile()) throw new Error(`${ENV_FILE} is not a regular file`);
  return fs.readFileSync(file, 'utf8');
}

/**
 * Append `NAME=value` to `<root>/.env`, creating it with mode 0600. Never
 * rewrites a line: a name already defined there is refused. No message
 * carries the value.
 *
 * @param {string} root
 * @param {string} name
 * @param {string} key
 * @returns {{ saved: boolean, reason?: string }}
 */
export function saveKeyToEnv(root, name, key) {
  if (!ENV_NAME.test(name)) {
    return { saved: false, reason: 'the variable name is not a valid one' };
  }
  if (!ENV_SAFE_VALUE.test(key)) {
    return {
      saved: false,
      reason: `the key has a character a ${ENV_FILE} line cannot hold unquoted`,
    };
  }
  const file = path.join(root, ENV_FILE);
  const existing = readEnvFile(file);
  if (existing === null) {
    // `wx`: a file that appeared since the check is not written through.
    fs.writeFileSync(file, `${name}=${key}\n`, { mode: 0o600, flag: 'wx' });
    return { saved: true };
  }
  if (definesName(existing, name)) {
    return { saved: false, reason: `${name} is already defined there` };
  }
  const gap = existing === '' || existing.endsWith('\n') ? '' : '\n';
  fs.appendFileSync(file, `${gap}${name}=${key}\n`);
  return { saved: true };
}

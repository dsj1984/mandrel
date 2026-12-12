/**
 * Provider presets, the transport invariants and the one retrying call. The
 * API key is read here and never leaves through a message or an artifact.
 */

import fs from 'node:fs';
import path from 'node:path';

import { redactErrorMessage } from '../error-redactor.js';
import { createAjv } from '../util/ajv.js';
import { defaultSleep } from '../util/sleep.js';
import { openaiChatWire } from './wire-openai-chat.js';

/** A native adapter is one more entry here. */
const WIRES = Object.freeze({ 'openai-chat': openaiChatWire });
const DEFAULT_WIRE = 'openai-chat';

const SHIPPED_PRESETS = Object.freeze({
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY',
    defaultModel: 'gpt-6.3-astra',
    contextTokens: 1_050_000,
    wire: DEFAULT_WIRE,
  },
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    apiKeyEnv: 'GEMINI_API_KEY',
    defaultModel: 'gemini-4-carbon',
    contextTokens: 1_000_000,
    wire: DEFAULT_WIRE,
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKeyEnv: 'OPENROUTER_API_KEY',
    defaultModel: 'openai/gpt-6.3-astra',
    contextTokens: 1_050_000,
    wire: DEFAULT_WIRE,
  },
});

const LOCAL_PRESETS_FILE = '.agents/local/outside-review/providers.json';

/** Context window assumed for an endpoint that has no preset. */
const UNLISTED_CONTEXT_TOKENS = 128_000;
const UNLISTED_NAME = 'custom';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const MAX_RETRIES = 3;
const BACKOFF_BASE_MS = 1000;
const MAX_RETRY_AFTER_MS = 60_000;
const REQUEST_TIMEOUT_MS = 600_000;
const MODELS_TIMEOUT_MS = 15_000;
/** Printable ASCII only: a model id is echoed to the operator's terminal. */
const MODEL_ID = /^[\x21-\x7e]{1,200}$/;
const ERROR_BODY_CHARS = 300;

const PRESETS_SCHEMA = {
  type: 'object',
  required: ['providers'],
  additionalProperties: false,
  properties: {
    providers: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['baseUrl', 'apiKeyEnv', 'defaultModel', 'contextTokens'],
        additionalProperties: false,
        properties: {
          baseUrl: { type: 'string', minLength: 1 },
          apiKeyEnv: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*$' },
          defaultModel: { type: 'string', minLength: 1 },
          contextTokens: { type: 'integer', minimum: 1 },
          wire: { enum: Object.keys(WIRES) },
        },
      },
    },
  },
};

function readLocalPresets(root, readFileFn) {
  try {
    return readFileFn(path.resolve(root, LOCAL_PRESETS_FILE));
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Shipped presets plus the consumer's. A local file that fails its schema or
 * redefines a shipped name throws.
 *
 * @param {string} root
 * @param {{ readFileFn?: (file: string) => string }} [opts]
 * @returns {Record<string, typeof SHIPPED_PRESETS.openai>}
 */
export function loadPresets(root, { readFileFn } = {}) {
  const raw = readLocalPresets(
    root,
    readFileFn ?? ((file) => fs.readFileSync(file, 'utf8')),
  );
  if (raw === null) return { ...SHIPPED_PRESETS };
  const parsed = JSON.parse(raw);
  const validate = createAjv({ allErrors: true }).compile(PRESETS_SCHEMA);
  if (!validate(parsed)) {
    const detail = validate.errors
      .map((e) => `${e.instancePath || '/'} ${e.message}`)
      .join('; ');
    throw new Error(`${LOCAL_PRESETS_FILE} is invalid: ${detail}`);
  }
  const local = {};
  for (const [name, preset] of Object.entries(parsed.providers)) {
    if (Object.hasOwn(SHIPPED_PRESETS, name)) {
      throw new Error(
        `${LOCAL_PRESETS_FILE} may not redefine the shipped preset "${name}"`,
      );
    }
    local[name] = { wire: DEFAULT_WIRE, ...preset };
  }
  return { ...SHIPPED_PRESETS, ...local };
}

function parseContextTokens(value) {
  if (value === null || value === undefined) return null;
  const tokens = Number(value);
  if (Number.isInteger(tokens) && tokens > 0) return tokens;
  throw new Error(
    `--context-tokens must be a positive integer (got "${value}")`,
  );
}

function unlistedPreset(values) {
  if (!values.baseUrl || !values.apiKeyEnv || !values.model) {
    throw new Error(
      'name a --provider, or give --base-url, --api-key-env and --model for an unlisted endpoint',
    );
  }
  return {
    wire: DEFAULT_WIRE,
    contextTokens: UNLISTED_CONTEXT_TOKENS,
    defaultModel: values.model,
  };
}

/**
 * Refuses anything but `https:`, except on a loopback host.
 *
 * @returns {string} the destination host
 */
function assertTransport(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error('the base URL is not a valid URL');
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error(
      `refusing base URL on host ${url.host}: it must be https unless the host is loopback`,
    );
  }
  return url.host;
}

/**
 * The resolved provider for one call; flags override the preset's fields.
 *
 * @param {{ provider?: string|null, baseUrl?: string|null, model?: string|null,
 *   apiKeyEnv?: string|null, contextTokens?: string|null }} values
 * @param {Record<string, object>} presets
 */
export function resolveProvider(values, presets) {
  const preset = values.provider
    ? presets[values.provider]
    : unlistedPreset(values);
  if (!preset) throw new Error(`unknown provider "${values.provider}"`);
  const baseUrl = values.baseUrl ?? preset.baseUrl;
  return {
    name: values.provider ?? UNLISTED_NAME,
    baseUrl,
    host: assertTransport(baseUrl),
    apiKeyEnv: values.apiKeyEnv ?? preset.apiKeyEnv,
    model: values.model ?? preset.defaultModel,
    contextTokens:
      parseContextTokens(values.contextTokens) ?? preset.contextTokens,
    wire: preset.wire,
  };
}

/** @returns {string} the key; throws naming the variable when it is unset. */
export function readApiKey(provider, env) {
  const key = env[provider.apiKeyEnv];
  if (typeof key === 'string' && key.length > 0) return key;
  throw new Error(
    `no API key: set ${provider.apiKeyEnv} in the environment or in .env`,
  );
}

/** Text safe to print or persist: the key value replaced, then redacted. */
function scrubSecret(text, apiKey) {
  const body = String(text ?? '');
  return redactErrorMessage(apiKey ? body.split(apiKey).join('[KEY]') : body);
}

/** Seconds or an HTTP date; `null` when absent or unreadable. */
function retryAfterMs(header, now) {
  if (!header) return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(header) - now();
  return Number.isFinite(ms)
    ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS)
    : null;
}

const isRetryable = (status) => status === 429 || status >= 500;

// A ref'd timer, cleared in `finally`: `AbortSignal.timeout` is unref'd and
// would let the process exit under a hanging request.
async function fetchText(
  fetchImpl,
  { url, init },
  timeoutMs = REQUEST_TIMEOUT_MS,
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
    return {
      status: response.status,
      retryAfter: response.headers?.get?.('retry-after') ?? null,
      body: await response.text(),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One model call. A 429 or 5xx is retried up to three times with exponential
 * backoff (`Retry-After` wins when present); a 400 that rejects the structured
 * format is retried once without it. Every thrown message is scrubbed.
 *
 * @param {{ provider: ReturnType<typeof resolveProvider>, apiKey: string,
 *   messages: object[], schema?: object|null, effort?: string|null,
 *   fetchImpl: typeof fetch, sleep?: (ms: number) => Promise<void>,
 *   now?: () => number }} args
 * @returns {Promise<{ text: string, usage: { input: number, output: number }, raw: string }>}
 */
export async function callProvider({
  provider,
  apiKey,
  messages,
  schema = null,
  effort = null,
  fetchImpl,
  sleep = defaultSleep,
  now = Date.now,
}) {
  const wire = WIRES[provider.wire];
  const request = { ...provider, apiKey, messages, effort, schema };
  try {
    const body = await sendWithRetries(wire, request, {
      fetchImpl,
      sleep,
      now,
    });
    return { ...wire.parseReply(body), raw: scrubSecret(body, apiKey) };
  } catch (err) {
    throw new Error(scrubSecret(err?.message ?? err, apiKey));
  }
}

const isOk = (status) => status >= 200 && status < 300;

/** USD per prompt token, or `null` when the entry carries no usable price. */
function promptPrice(pricing) {
  const price = Number.parseFloat(pricing?.prompt);
  return Number.isFinite(price) && price >= 0 ? price : null;
}

/**
 * The provider's model list (`GET {baseUrl}/models`). Any failure throws a
 * scrubbed message; the caller falls back to asking for the id.
 *
 * @param {{ provider: ReturnType<typeof resolveProvider>, apiKey: string,
 *   fetchImpl: typeof fetch }} args
 * @returns {Promise<Array<{ id: string, promptPrice: number|null }>>}
 */
export async function listModels({ provider, apiKey, fetchImpl }) {
  try {
    const reply = await fetchText(
      fetchImpl,
      {
        url: `${provider.baseUrl.replace(/\/+$/, '')}/models`,
        init: { method: 'GET', headers: { Authorization: `Bearer ${apiKey}` } },
      },
      MODELS_TIMEOUT_MS,
    );
    if (!isOk(reply.status)) {
      throw new Error(`${provider.host} answered ${reply.status}`);
    }
    const { data } = JSON.parse(reply.body);
    if (!Array.isArray(data)) throw new Error('the reply lists no models');
    return data
      .filter((m) => typeof m?.id === 'string' && MODEL_ID.test(m.id))
      .map((model) => ({
        id: model.id,
        promptPrice: promptPrice(model.pricing),
      }));
  } catch (err) {
    throw new Error(scrubSecret(err?.message ?? err, apiKey));
  }
}

/** @returns {Promise<string>} the 2xx body; `request.schema` is cleared on a structured-format rejection */
async function sendWithRetries(wire, request, { fetchImpl, sleep, now }) {
  for (let retries = 0; ; ) {
    const reply = await fetchText(fetchImpl, wire.buildRequest(request));
    if (isOk(reply.status)) return reply.body;
    if (request.schema && wire.rejectsStructured(reply.status, reply.body)) {
      request.schema = null;
    } else if (isRetryable(reply.status) && retries < MAX_RETRIES) {
      const backoff = BACKOFF_BASE_MS * 2 ** retries;
      retries += 1;
      await sleep(retryAfterMs(reply.retryAfter, now) ?? backoff);
    } else {
      throw new Error(
        `${request.host} answered ${reply.status}: ${reply.body.slice(0, ERROR_BODY_CHARS)}`,
      );
    }
  }
}

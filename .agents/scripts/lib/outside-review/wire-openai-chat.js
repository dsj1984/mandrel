/**
 * The `openai-chat` wire: OpenAI-compatible Chat Completions. It only builds
 * the request and reads the reply; retries and validation belong to the caller.
 */

const STRUCTURED_REJECTION = /response_format|json_schema|response schema/i;

/**
 * `strict` stays off: the findings schema has optional evidence fields, which
 * strict mode forbids, and every reply is validated locally anyway.
 *
 * @param {{ baseUrl: string, apiKey: string, model: string,
 *   messages: Array<{ role: string, content: string }>,
 *   schema?: { name: string, schema: object }|null, effort?: string|null }} args
 * @returns {{ url: string, init: { method: string, headers: object, body: string } }}
 */
function buildRequest({ baseUrl, apiKey, model, messages, schema, effort }) {
  const body = { model, messages };
  if (schema) {
    body.response_format = {
      type: 'json_schema',
      json_schema: { name: schema.name, schema: schema.schema },
    };
  }
  if (effort) body.reasoning_effort = effort;
  return {
    url: `${baseUrl.replace(/\/+$/, '')}/chat/completions`,
    init: {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    },
  };
}

/**
 * @param {string} bodyText the 2xx response body
 * @returns {{ text: string, usage: { input: number, output: number } }}
 */
function parseReply(bodyText) {
  const reply = JSON.parse(bodyText);
  const message = reply?.choices?.[0]?.message;
  if (typeof message?.content !== 'string') {
    throw new Error(
      message?.refusal
        ? 'the model refused the request'
        : 'the reply carries no message content',
    );
  }
  const usage = reply.usage ?? {};
  return {
    text: message.content,
    usage: {
      input: usage.prompt_tokens ?? 0,
      output: usage.completion_tokens ?? 0,
    },
  };
}

/** A 400 that rejects the structured-output request rather than the prompt. */
function rejectsStructured(status, bodyText) {
  return status === 400 && STRUCTURED_REJECTION.test(bodyText);
}

export const openaiChatWire = Object.freeze({
  buildRequest,
  parseReply,
  rejectsStructured,
});

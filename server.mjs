#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(here, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    if (process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const UPSTREAM = (process.env.UPSTREAM || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
const DEFAULT_MODEL = process.env.DEFAULT_MODEL || 'particle-ai/particle-1';
const FALLBACK_MODEL = process.env.FALLBACK_MODEL || 'particle-ai/particle-1:free';
const PROXY_TOKEN = process.env.PROXY_TOKEN || '';

const ALIASES = {
  'particle-1': DEFAULT_MODEL,
  'particle': DEFAULT_MODEL,
  'particle/particle-1': DEFAULT_MODEL,
  'particle-ai/particle-1': DEFAULT_MODEL,
  'particle-ai/particle-1:free': DEFAULT_MODEL,
  'particle-free': 'particle-ai/particle-1:free',
  'free': 'openrouter/free',
  'glm-free': 'z-ai/glm-5.3:free',
  'gemma-free': 'google/gemma-4-31b-it:free',
  'gemma-26b-free': 'google/gemma-4-26b-a4b-it:free',
  'flint-free': 'recursive/flint-v1.1:free',
  'nemotron-lightning-free': 'nvidia/nemotron-3.5-lightning:free',
  'nemotron-vl-free': 'nvidia/nemotron-3.5-super-vl:free',
  'nemotron-nano-free': 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'lfm-free': 'liquid/lfm-3-1.7b:free',
  'intellect-free': 'prime-intellect/intellect-4:free',
  'deepseek-v4': 'deepseek/deepseek-v4.1-flash-1214',
  'deepseek-v4-flash': 'deepseek/deepseek-v4-flash',
  'deepseek-v4-pro': 'deepseek/deepseek-v4-pro',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveModel(model) {
  if (typeof model !== 'string' || !model.trim()) return DEFAULT_MODEL;
  const key = model.trim();
  return ALIASES[key] || key;
}

function resolveAnthropicModel(model) {
  const base = resolveModel(model);
  if (base.includes('/')) return base;
  if (/^claude/i.test(base)) return `anthropic/${base}`;
  return base;
}

function applyCors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, anthropic-version, anthropic-beta, http-referer, x-title');
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function errorPayload(message, type = 'proxy_error', code = null) {
  return { error: { message, type, code } };
}

function clientToken(req) {
  const auth = req.headers.authorization || '';
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  return (req.headers['x-api-key'] || '').toString().trim();
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function callUpstream({ target, method, headers, body, bodyObj, requestedModel, signal }) {
  const fallbackChain = [];
  if (requestedModel === DEFAULT_MODEL && FALLBACK_MODEL && FALLBACK_MODEL !== DEFAULT_MODEL) fallbackChain.push(FALLBACK_MODEL);
  if (requestedModel && requestedModel.endsWith(':free')) fallbackChain.push('openrouter/free');
  const modelsToTry = requestedModel
    ? [requestedModel, requestedModel, ...fallbackChain.filter((m) => m !== requestedModel)]
    : [null];
  let lastStatus = 0;
  let lastText = '';
  let lastError = null;

  for (let attempt = 1; attempt <= modelsToTry.length; attempt++) {
    const model = modelsToTry[attempt - 1];
    const payload = model && model !== requestedModel && bodyObj
      ? Buffer.from(JSON.stringify({ ...bodyObj, model }))
      : body;
    let upstream;
    try {
      upstream = await fetch(target, {
        method,
        headers,
        body: ['GET', 'HEAD'].includes(method) ? undefined : payload,
        signal,
        duplex: 'half',
      });
    } catch (error) {
      lastError = error;
      if (attempt === modelsToTry.length) break;
      await sleep(500);
      continue;
    }
    if (upstream.status !== 429 && upstream.status !== 503 && upstream.status !== 402) {
      return { ok: true, upstream, modelUsed: model || requestedModel };
    }
    lastStatus = upstream.status;
    lastText = await upstream.text().catch(() => '');
    if (attempt === modelsToTry.length) break;
    await sleep(800 * attempt);
  }

  return { ok: false, status: lastStatus || 502, text: lastText, error: lastError };
}

function mapStopReason(finishReason, hasToolCalls) {
  if (finishReason === 'tool_calls' || finishReason === 'function_call') return 'tool_use';
  if (finishReason === 'length') return 'max_tokens';
  if (finishReason === 'stop') return hasToolCalls ? 'tool_use' : 'end_turn';
  return finishReason ? 'end_turn' : 'end_turn';
}

function textFromBlocks(blocks) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((block) => (typeof block === 'string' ? block : typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n');
}

function anthropicToOpenAI(body) {
  const messages = [];
  const system = textFromBlocks(body.system);
  if (system) messages.push({ role: 'system', content: system });

  for (const message of body.messages || []) {
    if (typeof message.content === 'string') {
      messages.push({ role: message.role, content: message.content });
      continue;
    }
    if (!Array.isArray(message.content)) continue;

    if (message.role === 'assistant') {
      const text = message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text || '')
        .join('');
      const toolCalls = message.content
        .filter((block) => block.type === 'tool_use')
        .map((block) => ({
          id: block.id,
          type: 'function',
          function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
        }));
      const converted = { role: 'assistant', content: text || null };
      if (toolCalls.length) converted.tool_calls = toolCalls;
      messages.push(converted);
      continue;
    }

    const parts = [];
    const toolResults = [];
    for (const block of message.content) {
      if (block.type === 'tool_result') {
        toolResults.push({
          role: 'tool',
          tool_call_id: block.tool_use_id,
          content: textFromBlocks(block.content) || JSON.stringify(block.content ?? ''),
        });
      } else if (block.type === 'text') {
        parts.push({ type: 'text', text: block.text || '' });
      } else if (block.type === 'image' && block.source?.type === 'base64') {
        parts.push({ type: 'image_url', image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` } });
      }
    }
    if (parts.length) {
      const hasImage = parts.some((part) => part.type === 'image_url');
      messages.push({
        role: 'user',
        content: hasImage ? parts : parts.map((part) => part.text).join('\n'),
      });
    }
    messages.push(...toolResults);
  }

  const payload = {
    model: resolveAnthropicModel(body.model),
    messages,
    max_tokens: body.max_tokens ?? 4096,
  };
  if (body.temperature !== undefined) payload.temperature = body.temperature;
  if (body.top_p !== undefined) payload.top_p = body.top_p;
  if (body.stop_sequences !== undefined) payload.stop = body.stop_sequences;

  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description || '',
        parameters: tool.input_schema || { type: 'object', properties: {} },
      },
    }));
  }
  if (body.tool_choice && payload.tools) {
    if (body.tool_choice.type === 'auto') payload.tool_choice = 'auto';
    else if (body.tool_choice.type === 'any') payload.tool_choice = 'required';
    else if (body.tool_choice.type === 'tool' && body.tool_choice.name) {
      payload.tool_choice = { type: 'function', function: { name: body.tool_choice.name } };
    }
  }
  if (body.stream) payload.stream = true;
  return payload;
}

function openAIToAnthropic(json, modelLabel) {
  const choice = json.choices?.[0] || {};
  const message = choice.message || {};
  const content = [];
  if (message.content) content.push({ type: 'text', text: message.content });
  for (const call of message.tool_calls || []) {
    let input = {};
    try {
      input = JSON.parse(call.function?.arguments || '{}');
    } catch {
      input = {};
    }
    content.push({ type: 'tool_use', id: call.id, name: call.function?.name || '', input });
  }
  if (!content.length) content.push({ type: 'text', text: '' });
  return {
    id: `msg_${randomUUID().replace(/-/g, '')}`,
    type: 'message',
    role: 'assistant',
    model: modelLabel,
    content,
    stop_reason: mapStopReason(choice.finish_reason, (message.tool_calls || []).length > 0),
    stop_sequence: null,
    usage: {
      input_tokens: json.usage?.prompt_tokens ?? 0,
      output_tokens: json.usage?.completion_tokens ?? 0,
    },
  };
}

async function streamAnthropic(res, upstream, modelLabel) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const messageId = `msg_${randomUUID().replace(/-/g, '')}`;
  send('message_start', {
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      model: modelLabel,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });

  let nextIndex = 0;
  let textBlock = null;
  const toolBlocks = new Map();
  let stopReason = 'end_turn';
  let inputTokens = 0;
  let outputTokens = 0;
  const decoder = new TextDecoder();
  let buffer = '';

  const closeBlock = (index) => send('content_block_stop', { type: 'content_block_stop', index });

  try {
    for await (const chunk of upstream.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let parsed;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        if (parsed.usage) {
          inputTokens = parsed.usage.prompt_tokens ?? inputTokens;
          outputTokens = parsed.usage.completion_tokens ?? outputTokens;
        }
        const choice = parsed.choices?.[0];
        if (!choice) continue;
        const delta = choice.delta || {};

        if (typeof delta.content === 'string' && delta.content.length) {
          if (textBlock === null) {
            textBlock = nextIndex++;
            send('content_block_start', {
              type: 'content_block_start',
              index: textBlock,
              content_block: { type: 'text', text: '' },
            });
          }
          send('content_block_delta', {
            type: 'content_block_delta',
            index: textBlock,
            delta: { type: 'text_delta', text: delta.content },
          });
        }

        for (const call of delta.tool_calls || []) {
          const key = call.index ?? 0;
          if (!toolBlocks.has(key)) {
            if (textBlock !== null) {
              closeBlock(textBlock);
              textBlock = null;
            }
            const index = nextIndex++;
            toolBlocks.set(key, index);
            send('content_block_start', {
              type: 'content_block_start',
              index,
              content_block: {
                type: 'tool_use',
                id: call.id || `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
                name: call.function?.name || '',
                input: {},
              },
            });
          }
          const args = call.function?.arguments;
          if (args) {
            send('content_block_delta', {
              type: 'content_block_delta',
              index: toolBlocks.get(key),
              delta: { type: 'input_json_delta', partial_json: args },
            });
          }
        }

        if (choice.finish_reason) stopReason = mapStopReason(choice.finish_reason, toolBlocks.size > 0);
      }
    }
  } catch {
    // client disconnected or upstream cut the stream
  }

  if (textBlock !== null) closeBlock(textBlock);
  for (const index of [...toolBlocks.values()].sort((a, b) => a - b)) closeBlock(index);
  send('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  });
  send('message_stop', { type: 'message_stop' });
  res.end();
}

async function handleAnthropic({ res, bodyObj, apiKey, signal }) {
  if (!bodyObj || typeof bodyObj !== 'object') {
    return sendJson(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'Body must be JSON' } });
  }
  const payload = anthropicToOpenAI(bodyObj);
  if (payload.stream) payload.stream_options = { include_usage: true };
  const requestedModel = payload.model;
  const result = await callUpstream({
    target: `${UPSTREAM}/chat/completions`,
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      accept: payload.stream ? 'text/event-stream' : 'application/json',
    },
    body: Buffer.from(JSON.stringify(payload)),
    bodyObj: payload,
    requestedModel,
    signal,
  });

  if (!result.ok) {
    if (result.error && !result.status) {
      return sendJson(res, 502, { type: 'error', error: { type: 'api_error', message: `Upstream request failed: ${result.error.message}` } });
    }
    const status = result.status || 502;
    let message = result.text || `Upstream returned HTTP ${status}`;
    try {
      message = JSON.parse(message).error?.message || message;
    } catch {
      // keep raw text
    }
    return sendJson(res, status, { type: 'error', error: { type: status === 429 ? 'rate_limit_error' : 'api_error', message } });
  }

  const upstream = result.upstream;
  const modelLabel = result.modelUsed || requestedModel;
  if (payload.stream && upstream.body) {
    return streamAnthropic(res, upstream, modelLabel);
  }

  const text = await upstream.text();
  if (!upstream.ok) {
    return sendJson(res, upstream.status, { type: 'error', error: { type: 'api_error', message: text } });
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return sendJson(res, 502, { type: 'error', error: { type: 'api_error', message: 'Upstream returned invalid JSON' } });
  }
  return sendJson(res, 200, openAIToAnthropic(json, modelLabel));
}

const server = http.createServer(async (req, res) => {
  applyCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    return sendJson(res, 400, errorPayload('Bad request URL'));
  }

  if (url.pathname === '/health') {
    return sendJson(res, 200, {
      ok: true,
      model: DEFAULT_MODEL,
      fallback_model: FALLBACK_MODEL,
      upstream: UPSTREAM,
      has_key: Boolean(process.env.OPENROUTER_API_KEY),
      auth_required: Boolean(PROXY_TOKEN),
      endpoints: ['/v1/chat/completions', '/v1/messages', '/v1/models'],
    });
  }

  if (url.pathname === '/') {
    return sendJson(res, 200, {
      name: 'particle-api-proxy',
      usage: `OpenAI-compatible: http://${HOST}:${PORT}/v1 (model "${DEFAULT_MODEL}" or alias "particle-1"). Anthropic-compatible: http://${HOST}:${PORT} with /v1/messages.`,
      endpoints: ['/v1/models', '/v1/chat/completions', '/v1/messages', '/health'],
      model_alias: 'particle-1',
      default_model: DEFAULT_MODEL,
    });
  }

  if (url.pathname.startsWith('/v1/v1/')) {
    url.pathname = url.pathname.replace(/^\/v1\/v1\//, '/v1/');
  } else if (url.pathname === '/messages' && req.method === 'POST') {
    url.pathname = '/v1/messages';
  }

  if (!url.pathname.startsWith('/v1/')) {
    return sendJson(res, 404, errorPayload(`Unknown path ${url.pathname}. Use /v1/...`));
  }

  if (PROXY_TOKEN && clientToken(req) !== PROXY_TOKEN) {
    return sendJson(res, 401, errorPayload('Invalid proxy token. Send Authorization: Bearer <PROXY_TOKEN> or x-api-key: <PROXY_TOKEN>.', 'authentication_error'));
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return sendJson(res, 500, errorPayload('OPENROUTER_API_KEY is not set. Put it in the .env file next to server.mjs.', 'configuration_error'));
  }

  if (req.method === 'GET' && url.pathname === '/v1/models') {
    try {
      const upstream = await fetch(`${UPSTREAM}/models`, { headers: { authorization: `Bearer ${apiKey}` } });
      const text = await upstream.text();
      if (!upstream.ok) {
        res.writeHead(upstream.status, { 'content-type': 'application/json; charset=utf-8' });
        return res.end(text);
      }
      const data = JSON.parse(text);
      if (Array.isArray(data.data)) {
        const aliasIds = new Set(Object.keys(ALIASES));
        const aliasModels = Object.entries(ALIASES).map(([alias, target]) => ({
          id: alias,
          object: 'model',
          owned_by: target.split('/')[0],
          target,
        }));
        data.data = [...aliasModels, ...data.data.filter((m) => m && !aliasIds.has(m.id))];
      }
      return sendJson(res, 200, data);
    } catch (error) {
      return sendJson(res, 502, errorPayload(`Upstream unavailable: ${error.message}`, 'upstream_error'));
    }
  }

  const controller = new AbortController();
  res.on('close', () => controller.abort());

  let body = await readBody(req);
  let bodyObj = null;
  if (body.length && req.method !== 'GET' && req.method !== 'HEAD') {
    try {
      bodyObj = JSON.parse(body.toString('utf8'));
      if (bodyObj && typeof bodyObj === 'object' && !Array.isArray(bodyObj) && 'model' in bodyObj && url.pathname !== '/v1/messages') {
        bodyObj.model = resolveModel(bodyObj.model);
        body = Buffer.from(JSON.stringify(bodyObj));
      } else if (url.pathname === '/v1/messages') {
        // parsed by handleAnthropic
      } else {
        bodyObj = null;
      }
    } catch {
      bodyObj = null;
    }
  }

  if (url.pathname === '/v1/messages' && req.method === 'POST') {
    return handleAnthropic({ res, bodyObj, apiKey, signal: controller.signal });
  }

  const upstreamHeaders = {
    authorization: `Bearer ${apiKey}`,
    'content-type': (req.headers['content-type'] || 'application/json').toString(),
    accept: (req.headers.accept || '*/*').toString(),
  };
  if (req.headers['http-referer']) upstreamHeaders['http-referer'] = req.headers['http-referer'].toString();
  if (req.headers['x-title']) upstreamHeaders['x-title'] = req.headers['x-title'].toString();

  const target = `${UPSTREAM}${url.pathname.replace(/^\/v1/, '')}${url.search}`;
  const requestedModel = bodyObj && typeof bodyObj.model === 'string' ? bodyObj.model : null;
  const result = await callUpstream({
    target,
    method: req.method,
    headers: upstreamHeaders,
    body,
    bodyObj,
    requestedModel,
    signal: controller.signal,
  });

  if (!result.ok) {
    if (res.writableEnded) return;
    if (result.error && !result.status) {
      return sendJson(res, 502, errorPayload(`Upstream request failed: ${result.error.message}`, 'upstream_error'));
    }
    res.writeHead(result.status || 502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(result.text || JSON.stringify(errorPayload(`Upstream returned HTTP ${result.status}`, 'upstream_error')));
    return;
  }

  const upstream = result.upstream;
  res.writeHead(upstream.status, {
    'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
    'cache-control': upstream.headers.get('cache-control') || 'no-cache',
    'x-accel-buffering': 'no',
  });
  if (!upstream.body) {
    res.end();
    return;
  }
  try {
    for await (const chunk of upstream.body) {
      res.write(chunk);
    }
    res.end();
  } catch {
    res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`particle-api-proxy listening on http://${HOST}:${PORT}`);
  console.log(`Default model: ${DEFAULT_MODEL} (fallback: ${FALLBACK_MODEL})`);
  console.log(`Upstream: ${UPSTREAM}`);
  console.log('OpenAI-compatible: /v1/chat/completions  |  Anthropic-compatible: /v1/messages');
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. The proxy is probably already running at http://${HOST}:${PORT}/health`);
  } else {
    console.error(`server error: ${error.message}`);
  }
  process.exit(1);
});

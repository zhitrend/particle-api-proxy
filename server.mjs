#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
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
const DEFAULT_MODEL = process.env.DEFAULT_MODEL || 'particle-ai/particle-1:free';
const PROXY_TOKEN = process.env.PROXY_TOKEN || '';

const ALIASES = {
  'particle-1': DEFAULT_MODEL,
  'particle': DEFAULT_MODEL,
  'particle/particle-1': DEFAULT_MODEL,
  'particle-ai/particle-1': 'particle-ai/particle-1:free',
};

function resolveModel(model) {
  if (typeof model !== 'string' || !model.trim()) return DEFAULT_MODEL;
  const key = model.trim();
  return ALIASES[key] || key;
}

function applyCors(res) {
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, anthropic-version, http-referer, x-title');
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
      upstream: UPSTREAM,
      has_key: Boolean(process.env.OPENROUTER_API_KEY),
      auth_required: Boolean(PROXY_TOKEN),
    });
  }

  if (url.pathname === '/') {
    return sendJson(res, 200, {
      name: 'particle-api-proxy',
      usage: `Point your OpenAI-compatible client at http://${HOST}:${PORT}/v1 with model "${DEFAULT_MODEL}" or alias "particle-1".`,
      endpoints: ['/v1/models', '/v1/chat/completions', '/health'],
      model_alias: 'particle-1',
      default_model: DEFAULT_MODEL,
    });
  }

  if (!url.pathname.startsWith('/v1/')) {
    return sendJson(res, 404, errorPayload(`Unknown path ${url.pathname}. Use /v1/...`));
  }

  if (PROXY_TOKEN && clientToken(req) !== PROXY_TOKEN) {
    return sendJson(res, 401, errorPayload('Invalid proxy token. Send Authorization: Bearer <PROXY_TOKEN>.', 'authentication_error'));
  }

  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return sendJson(res, 500, errorPayload('OPENROUTER_API_KEY is not set. Put it in the .env file next to server.mjs.', 'configuration_error'));
  }

  const upstreamHeaders = {
    authorization: `Bearer ${apiKey}`,
    'content-type': (req.headers['content-type'] || 'application/json').toString(),
    accept: (req.headers.accept || '*/*').toString(),
  };
  if (req.headers['http-referer']) upstreamHeaders['http-referer'] = req.headers['http-referer'].toString();
  if (req.headers['x-title']) upstreamHeaders['x-title'] = req.headers['x-title'].toString();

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
        const rest = data.data.filter((m) => m && m.id !== 'particle-1');
        data.data = [{ id: 'particle-1', object: 'model', owned_by: 'particle-ai' }, ...rest];
      }
      return sendJson(res, 200, data);
    } catch (error) {
      return sendJson(res, 502, errorPayload(`Upstream unavailable: ${error.message}`, 'upstream_error'));
    }
  }

  let body = await readBody(req);
  if (body.length && req.method !== 'GET' && req.method !== 'HEAD') {
    try {
      let json = JSON.parse(body.toString('utf8'));
      if (json && typeof json === 'object' && 'model' in json) {
        json.model = resolveModel(json.model);
        body = Buffer.from(JSON.stringify(json));
      }
    } catch {
      // pass through non-JSON bodies untouched
    }
  }

  const target = `${UPSTREAM}${url.pathname.replace(/^\/v1/, '')}${url.search}`;
  const controller = new AbortController();
  res.on('close', () => controller.abort());

  let upstream;
  try {
    upstream = await fetch(target, {
      method: req.method,
      headers: upstreamHeaders,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
      signal: controller.signal,
      duplex: 'half',
    });
  } catch (error) {
    if (res.writableEnded) return;
    return sendJson(res, 502, errorPayload(`Upstream request failed: ${error.message}`, 'upstream_error'));
  }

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
  console.log(`Default model: ${DEFAULT_MODEL} (alias: particle-1)`);
  console.log(`Upstream: ${UPSTREAM}`);
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. The proxy is probably already running at http://${HOST}:${PORT}/health`);
  } else {
    console.error(`server error: ${error.message}`);
  }
  process.exit(1);
});

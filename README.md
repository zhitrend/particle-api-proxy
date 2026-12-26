# particle-api-proxy

A local OpenAI-compatible reverse proxy for the model this Capy session runs on:
`particle/particle-1` (OpenRouter id `particle-ai/particle-1:free`).

External tools talk to `http://127.0.0.1:8787/v1` with any OpenAI-style client;
the proxy injects the OpenRouter key, maps the model alias, and streams SSE straight back.

## Run

```bat
start.cmd
```

Or: `node server.mjs` in this folder. Requires Node.js 18+.

Settings come from the environment or a `.env` file next to `server.mjs`:

| Variable | Default | Purpose |
| - | - | - |
| `OPENROUTER_API_KEY` | — | Required. Upstream bearer key. |
| `PORT` | `8787` | Local listen port. |
| `HOST` | `127.0.0.1` | Bind address (loopback only by default). |
| `UPSTREAM` | `https://openrouter.ai/api/v1` | Upstream API base. |
| `DEFAULT_MODEL` | `particle-ai/particle-1` | Model used when none is given or alias `particle-1` is requested. |
| `FALLBACK_MODEL` | `particle-ai/particle-1:free` | Tried when the default model answers 429/402/503 after retries. |
| `PROXY_TOKEN` | unset | If set, local clients must send `Authorization: Bearer <PROXY_TOKEN>`; the real upstream key never leaves the proxy. |

## Endpoints

- `GET /health` — proxy status, model, whether a key is loaded.
- `GET /v1/models` — upstream catalog plus the `particle-1` alias.
- `POST /v1/chat/completions` — chat completions, streaming and non-streaming. Retries upstream 429/503 twice, then falls back to `FALLBACK_MODEL` when the default model is used.
- `POST /v1/messages` — Anthropic Messages API (Claude Code, Anthropic SDK): translates requests, responses, streaming SSE, and tool use to/from OpenAI chat completions.
- Any other `/v1/*` path is forwarded to the upstream as-is.

## Model aliases

Short names listed first by `GET /v1/models`; any OpenRouter model id also passes through unchanged.

| Alias | Upstream model |
| - | - |
| `particle-1` | `DEFAULT_MODEL` (`particle-ai/particle-1`) |
| `particle-free` | `particle-ai/particle-1:free` |
| `free` | `openrouter/free` |
| `glm-free` | `z-ai/glm-5.3:free` |
| `gemma-free` | `google/gemma-4-31b-it:free` |
| `gemma-26b-free` | `google/gemma-4-26b-a4b-it:free` |
| `flint-free` | `recursive/flint-v1.1:free` |
| `nemotron-lightning-free` | `nvidia/nemotron-3.5-lightning:free` |
| `nemotron-vl-free` | `nvidia/nemotron-3.5-super-vl:free` |
| `nemotron-nano-free` | `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` |
| `lfm-free` | `liquid/lfm-3-1.7b:free` |
| `intellect-free` | `prime-intellect/intellect-4:free` |
| `deepseek-v4` | `deepseek/deepseek-v4.1-flash-1214` |
| `deepseek-v4-flash` | `deepseek/deepseek-v4-flash` |
| `deepseek-v4-pro` | `deepseek/deepseek-v4-pro` |

Any `:free` model that answers 429 falls back to `openrouter/free` after its retries.

## Examples

Non-streaming:

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"particle-1","messages":[{"role":"user","content":"say pong"}]}'
```

Streaming:

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"particle-1","stream":true,"messages":[{"role":"user","content":"count to 5"}]}'
```

### Connecting common tools

- **Cherry Studio / ChatBox / Open WebUI**: provider = OpenAI compatible, API URL = `http://127.0.0.1:8787/v1`, API key = anything (or your `PROXY_TOKEN`), model = `particle-1`.
- **Cline / Continue / Cursor (OpenAI compatible)**: base URL `http://127.0.0.1:8787/v1`, model `particle-1`.
- **OpenAI SDK**: `new OpenAI({ baseURL: "http://127.0.0.1:8787/v1", apiKey: "local" })`.
- **Claude Code**: set `ANTHROPIC_BASE_URL=http://127.0.0.1:8787`, `ANTHROPIC_AUTH_TOKEN=local`, `ANTHROPIC_MODEL=particle-1` (or put them under `env` in `~/.claude/settings.json`). All model tiers can point at `particle-1`; the proxy accepts either `/v1/messages` or `/v1/v1/messages`.

## Notes

- The key lives only in `.env` on this machine; the proxy never logs it.
- The upstream key has no spend limit and the account is on OpenRouter's free tier, so the `:free` particle model and other free models are the safe choices. Paid models would need credit on that key.


## Autostart on Windows

A logon scheduled task `ParticleApiProxy` runs [start-hidden.vbs](start-hidden.vbs) at sign-in, which starts `node server.mjs` with no console window and appends output to `proxy.log`.

- Start now: `Start-ScheduledTask -TaskName ParticleApiProxy` (or `schtasks /Run /TN ParticleApiProxy`)
- Stop: `stop.cmd` (kills the process listening on port 8787)
- Disable autostart: `schtasks /Delete /TN ParticleApiProxy /F`

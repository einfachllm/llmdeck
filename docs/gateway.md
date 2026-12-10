# OpenAI-compatible gateway

The hub serves **one endpoint for all your models**: `http://<hub>:8090/v1`. Point any
OpenAI-compatible app at it and pick the model by name. The hub finds the recipe that serves that name
(on any host) and forwards the request. Your apps no longer need to know which machine or port a model
runs on, and it keeps working after you switch models.

```bash
curl http://hub:8090/v1/chat/completions \
  -H "Authorization: Bearer $DGXM_API_KEY" -H "Content-Type: application/json" \
  -d '{"model": "qwen3-8b", "messages": [{"role": "user", "content": "Hello"}]}'
```

## What works

The hub reads only the `model` field and passes everything else through unchanged, streaming included.
So every endpoint your engine implements works, for example:

| Endpoint | Notes |
|---|---|
| `GET /v1/models` | Answered by the hub: the running models (all startable ones with auto-load). |
| `POST /v1/chat/completions` | |
| `POST /v1/completions` | |
| `POST /v1/responses` | Stateful: see below. |
| `POST /v1/embeddings` | Usually served by a separate small model: send its name. |
| any other `/v1/...` | Routed the same way (JSON `model`, or a multipart `model` field). |

Whether an endpoint exists is up to the engine (for example, not every engine implements
`/v1/responses`); its error is passed on as it is. When a client closes the connection, the hub closes
the request to the engine too, so the engine stops generating.

**Model names.** Send the name the engine serves (`--served-model-name`) or the recipe's name. If you
send the recipe name, the hub rewrites it to the served name for the engine.

## /v1/responses

`previous_response_id`, `GET /v1/responses/{id}`, `DELETE /v1/responses/{id}` and cancelling need the
engine that created the response. The hub remembers which recipe produced each response id and sends
follow-ups there, even when the request names no model. It remembers up to 20,000 ids, **until the hub
restarts**; an unknown id answers `404 response_not_found`.

## Log in

Browsers use the dashboard login. OpenAI-style clients send `Authorization: Bearer <key>`: set
`DGXM_API_KEY` (at least 16 characters, e.g. `openssl rand -hex 24`) in `.env`. The key opens `/v1/...`
only, with the rights of a member, never the dashboard. HTTP Basic with a dashboard user also works. With
no users and no key the gateway is open like the dashboard (only by IP address or local name). The
login is never forwarded to the engine.

Calls from a *web page* on another origin are blocked like every other state-changing request to the hub;
use a server-side client.

## Starting models on demand

A request for a model that is not running answers `503 model_not_running` (with `Retry-After`). Set
`DGXM_GATEWAY_AUTOLOAD=1` to make the hub **switch to the model instead**: it stops what runs on that host,
starts the requested recipe and holds the request until it is ready (up to `DGXM_GATEWAY_LOAD_TIMEOUT`
seconds, default 600). Many waiting requests cause one switch. The hub refuses (`503 model_busy`) to
stop a model on the same host that is answering requests at that moment. Off by default, because a
request should not evict a model unasked.

To free GPU/unified memory automatically after a burst of requests, set `DGXM_GATEWAY_IDLE_TIMEOUT`
(seconds, default `0` = never). Only models started by gateway auto-load are stopped when idle —
models started manually in the dashboard or by a schedule stay running.

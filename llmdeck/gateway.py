"""OpenAI-compatible gateway: one endpoint (`http://hub/v1`) in front of every running model.

The hub reads only the `model` field of a request, picks the recipe that serves it (on any host) and
forwards the request unchanged, so every endpoint an engine implements works without the hub knowing it:
`/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/responses`, ... Responses are streamed
back as they arrive; when the client goes away the upstream request is closed, so the engine stops
generating. The hub itself answers only `GET /v1/models` (built from the recipes).

`/v1/responses` is stateful (`previous_response_id`, `GET /v1/responses/{id}`): the hub remembers which
recipe produced each response id (in memory, bounded) and sends follow-ups to the same backend.

With `DGXM_GATEWAY_AUTOLOAD` a request for a model that is not running switches to it first and waits
(up to `DGXM_GATEWAY_LOAD_TIMEOUT`), unless another model on that host is busy with requests.
"""

import asyncio
import json
import logging
import re
import time
from collections import OrderedDict
from typing import Any, AsyncIterator, Callable, Optional

import httpx
from fastapi.responses import JSONResponse, Response, StreamingResponse

from . import usage

log = logging.getLogger(__name__)

MAX_BODY_BYTES = 64 * 1024 * 1024  # images / long contexts travel as base64 inside the JSON
MAX_SSE_PEEK = 64 * 1024  # how much of a stream is searched for the new response id
MAX_RESPONSE_IDS = 20000
# Request headers worth forwarding. Credentials are never among them: the engine must not see the hub's login.
FORWARD_HEADERS = ("content-type", "accept", "openai-beta", "x-request-id")
DROP_RESPONSE_HEADERS = {"content-length", "content-encoding", "transfer-encoding", "connection", "keep-alive"}
RESPONSE_ID_RE = re.compile(r'"id"\s*:\s*"(resp_[A-Za-z0-9_\-]+)"')
RESPONSE_PATH_RE = re.compile(r"^responses/([^/]+)")
NEVER_BUFFER = {"Cache-Control": "no-cache", "X-Accel-Buffering": "no"}
# Routing that took longer than this waited for a model to load (gateway autoload): the Usage tab says so.
WAITED_LOAD_S = 2.0


def error(status: int, message: str, kind: str = "invalid_request_error", headers: Optional[dict] = None,
          code: Optional[str] = None) -> JSONResponse:
    """An error in the OpenAI shape, which every client library knows how to show."""
    return JSONResponse({"error": {"message": message, "type": kind, "param": None, "code": code}},
                        status_code=status, headers=headers)


class ResponseIds:
    """response id -> recipe id, so a follow-up reaches the engine that holds the conversation state."""

    def __init__(self, limit: int = MAX_RESPONSE_IDS):
        self._ids: OrderedDict[str, int] = OrderedDict()
        self._limit = limit

    def put(self, response_id: str, recipe_id: int) -> None:
        self._ids[response_id] = recipe_id
        self._ids.move_to_end(response_id)
        while len(self._ids) > self._limit:
            self._ids.popitem(last=False)

    def get(self, response_id: str) -> Optional[int]:
        return self._ids.get(response_id)


class Gateway:
    def __init__(self, db, manager, served_name: Callable[[dict], str], endpoint_of: Callable[[dict, str], str],
                 autoload: bool = False, load_timeout: float = 600.0,
                 transport: Optional[httpx.AsyncBaseTransport] = None,
                 idle_timeout: float = 0.0):
        self.db = db
        self.manager = manager
        self.served_name = served_name
        self.endpoint_of = endpoint_of
        self.autoload = autoload
        self.load_timeout = load_timeout
        self.idle_timeout = idle_timeout
        self.response_ids = ResponseIds()
        self.inflight: dict[int, int] = {}  # recipe id -> requests being answered right now
        # recipe ids being stopped by an autoload switch or idle unload -> how many of those protect it.
        # Counted, because two switches on one host overlap in the recipes they stop: the first to finish
        # must not lift the protection the other still needs. Only ids with a count > 0 are keys.
        self._evicting: dict[int, int] = {}
        self._autoloaded: set[int] = set()  # recipe ids started by gateway autoload (eligible for idle unload)
        self._idle_timers: dict[int, asyncio.Task] = {}
        self._loading: dict[int, asyncio.Lock] = {}
        # No overall timeout: a long generation is normal. Connecting must still fail fast.
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(None, connect=10.0), transport=transport,
                                      limits=httpx.Limits(max_connections=1024, max_keepalive_connections=64))

    async def close(self) -> None:
        for task in list(self._idle_timers.values()):
            task.cancel()
        self._idle_timers.clear()
        await self.http.aclose()

    def _protect(self, ids) -> None:
        for i in ids:
            self._evicting[i] = self._evicting.get(i, 0) + 1

    def _unprotect(self, ids) -> None:
        for i in ids:
            left = self._evicting.get(i, 0) - 1
            if left > 0:
                self._evicting[i] = left
            else:
                self._evicting.pop(i, None)

    def _cancel_idle(self, recipe_id: int) -> None:
        task = self._idle_timers.pop(recipe_id, None)
        if task is not None and not task.done():
            task.cancel()

    def _schedule_idle(self, recipe_id: int) -> None:
        if self.idle_timeout <= 0 or recipe_id not in self._autoloaded:
            return
        self._cancel_idle(recipe_id)

        async def unload() -> None:
            try:
                await asyncio.sleep(self.idle_timeout)
                if self.inflight.get(recipe_id) or recipe_id not in self._autoloaded or recipe_id in self._evicting:
                    return
                # _autoloaded is only a hint: the model may have been stopped and started again from the
                # dashboard or a schedule since. Only unload what the gateway itself started last.
                if self.db.last_start_source(recipe_id) != "gateway":
                    self._autoloaded.discard(recipe_id)
                    return
                # Past this point the stop must not be cancelled half-way (e.g. by _cancel_idle in _load).
                if self._idle_timers.get(recipe_id) is asyncio.current_task():
                    self._idle_timers.pop(recipe_id, None)
                self._protect([recipe_id])
                try:
                    await self.manager.stop(recipe_id, "gateway:idle")
                except Exception:
                    log.exception("idle unload failed for recipe %s", recipe_id)
                finally:
                    self._unprotect([recipe_id])
                    self._autoloaded.discard(recipe_id)
            except asyncio.CancelledError:
                raise
            finally:
                if self._idle_timers.get(recipe_id) is asyncio.current_task():
                    self._idle_timers.pop(recipe_id, None)

        self._idle_timers[recipe_id] = asyncio.create_task(unload())

    # ---- which recipe serves a request ---------------------------------------------------

    def _models(self) -> list[dict]:
        return [r for r in self.db.list_recipes() if r.get("kind") != "agent"]

    def names_of(self, recipe: dict) -> list[str]:
        """What a client may send as `model` for this recipe: the engine's served name, the recipe name."""
        names = [self.served_name(recipe), recipe["name"]]
        return [n for i, n in enumerate(names) if n and n not in names[:i]]

    def find(self, model: str) -> Optional[dict]:
        """The recipe a model name belongs to. A served name wins over a recipe name; of several recipes
        with the same name (e.g. one per host) the first is used - the caller prefers a running one."""
        found = self.find_all(model)
        return found[0] if found else None

    def find_all(self, model: str) -> list[dict]:
        recipes = self._models()
        wanted = model.strip().lower()
        by_served = [r for r in recipes if self.served_name(r).lower() == wanted]
        by_name = [r for r in recipes if r["name"].lower() == wanted]
        return by_served + [r for r in by_name if r not in by_served]

    async def list_models(self) -> dict:
        """`GET /v1/models`: models that are running, plus startable ones when auto-load is on."""
        recipes = self._models()
        statuses = await self.manager._statuses(recipes)
        data, seen = [], set()
        for r in recipes:
            status = statuses.get(r["id"], {}).get("status")
            if status != "ready" and not self.autoload:
                continue
            for name in self.names_of(r)[:1]:  # one entry per recipe: the name clients should send
                if name.lower() in seen:
                    continue
                seen.add(name.lower())
                data.append({"id": name, "object": "model", "created": 0, "owned_by": "llmdeck",
                             "status": "ready" if status == "ready" else "stopped", "recipe": r["name"]})
        return {"object": "list", "data": data}

    async def _ready(self, recipe: dict) -> bool:
        statuses = await self.manager._statuses([recipe])
        return statuses.get(recipe["id"], {}).get("status") == "ready"

    def _pulling(self, recipe_id: int) -> bool:
        fn = getattr(self.manager, "pull_job_for", None)
        pending = fn(recipe_id) if callable(fn) else None
        return bool(pending and not pending.get("spec", {}).get("cancelled"))

    async def route(self, model: str, previous_response: str = "") -> tuple[Optional[dict], Optional[Response]]:
        """(recipe to forward to, None) or (None, the error to answer with)."""
        if previous_response:
            rid = self.response_ids.get(previous_response)
            if rid is not None:
                recipe = self.db.get_recipe(rid)
                if not recipe:
                    return None, error(404, f"No response with id '{previous_response}' is known to this hub",
                                       code="response_not_found")
                if recipe["id"] in self._evicting or not await self._ready(recipe):
                    return None, error(503, f"'{recipe['name']}', which holds this response, is not running",
                                       kind="server_error", headers={"Retry-After": "30"}, code="model_not_running")
                return recipe, None
        if not model:
            return None, error(400, "The request has no \"model\" field", code="model_missing")
        candidates = self.find_all(model)
        if not candidates:
            return None, error(404, f"The model '{model}' does not exist", code="model_not_found")
        statuses = await self.manager._statuses(candidates)
        for r in candidates:
            if statuses.get(r["id"], {}).get("status") == "ready" and r["id"] not in self._evicting:
                return r, None
        if not self.autoload:
            return None, error(503, f"The model '{model}' is not running. Start it in the dashboard.",
                               kind="server_error", headers={"Retry-After": "30"}, code="model_not_running")
        return await self.load(candidates[0])

    async def load(self, recipe: dict, source: str = "gateway") -> tuple[Optional[dict], Optional[Response]]:
        """Switch to a model that is not running and wait for it. One switch per recipe, however many
        requests wait; never over a model on the same host that is answering requests right now.
        `source` is who asked for it; only what the gateway itself starts is unloaded when idle."""
        lock = self._loading.setdefault(recipe["id"], asyncio.Lock())
        retry = {"Retry-After": "30"}
        deadline = time.monotonic() + self.load_timeout
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None, error(504, f"'{recipe['name']}' is still loading; try again shortly",
                               kind="server_error", headers=retry, code="model_loading")
        try:
            await asyncio.wait_for(lock.acquire(), timeout=remaining)
        except asyncio.TimeoutError:
            return None, error(504, f"'{recipe['name']}' is still loading; try again shortly",
                               kind="server_error", headers=retry, code="model_loading")
        try:
            if recipe["id"] not in self._evicting and await self._ready(recipe):  # loaded while waiting
                return recipe, None
            current = (await self.manager._statuses([recipe])).get(recipe["id"], {}).get("status")
            if current not in ("starting", "loading") and not self._pulling(recipe["id"]):
                others = [r for r in self._models() if r["host_id"] == recipe["host_id"] and r["id"] != recipe["id"]]
                busy = [r for r in others if self.inflight.get(r["id"])]
                if busy:
                    return None, error(503, f"Not switching to '{recipe['name']}': {busy[0]['name']} is busy "
                                            "answering requests", kind="server_error", headers=retry,
                                       code="model_busy")
                evicting = {r["id"] for r in others}
                self._protect(evicting)
                for oid in evicting:
                    self._cancel_idle(oid)
                    self._autoloaded.discard(oid)
                try:
                    await self.manager.switch(recipe["id"], source)
                    if source == "gateway":
                        self._autoloaded.add(recipe["id"])
                except Exception as e:  # ActionError and anything the executor raises
                    return None, error(503, f"Could not start '{recipe['name']}': {getattr(e, 'message', e)}",
                                       kind="server_error", headers=retry, code="model_start_failed")
                finally:
                    self._unprotect(evicting)
            while time.monotonic() < deadline:
                current = (await self.manager._statuses([recipe])).get(recipe["id"], {}).get("status")
                if current == "ready":
                    self._schedule_idle(recipe["id"])
                    return recipe, None
                if current in ("failed", "offline") or (current == "stopped" and not self._pulling(recipe["id"])):
                    return None, error(503, f"'{recipe['name']}' did not start ({current}). See its logs.",
                                       kind="server_error", headers=retry, code="model_start_failed")
                await asyncio.sleep(min(1.0, max(0.0, deadline - time.monotonic())))
        finally:
            lock.release()
        return None, error(504, f"'{recipe['name']}' is still loading; try again shortly",
                           kind="server_error", headers=retry, code="model_loading")

    # ---- forwarding ------------------------------------------------------------------------

    def _upstream(self, recipe: dict, path: str, query: str) -> str:
        host = self.db.get_host(recipe.get("host_id") or self.db.local_host_id())
        base = self.endpoint_of(recipe, (host or {}).get("url") or "")
        return f"{base}/{path}" + (f"?{query}" if query else "")

    def record(self, row: dict) -> None:
        """One request for the Usage tab; a failing write never breaks the request itself."""
        try:
            self.db.add_gateway_request(row)
        except Exception:
            log.exception("could not record gateway usage")

    async def forward(self, recipe: dict, method: str, path: str, query: str, headers: dict, body: bytes,
                      model_rewrite: Optional[str] = None,
                      multipart_span: Optional[tuple[int, int]] = None,
                      track: Optional[dict] = None) -> Response:
        """Send the request to the recipe's engine and stream its answer back.

        `track` (client, model, endpoint, stream, waited_load, started) records the request for the Usage tab.
        """
        if model_rewrite is not None and body:
            if multipart_span is not None:
                start, end = multipart_span
                body = body[:start] + model_rewrite.encode("utf-8") + body[end:]
            else:
                try:
                    data = json.loads(body)
                    data["model"] = model_rewrite
                    body = json.dumps(data).encode()
                except (ValueError, TypeError):
                    pass
        send = {k: v for k, v in headers.items() if k.lower() in FORWARD_HEADERS}
        rid = recipe["id"]
        if track is not None:
            track = {**track, "recipe_id": rid}
        if rid in self._evicting:
            if track is not None:
                self.record({**track, "status": 503})
            return error(503, f"'{recipe['name']}' is being stopped to switch models",
                         kind="server_error", headers={"Retry-After": "30"}, code="model_not_running")
        self._cancel_idle(rid)
        self.inflight[rid] = self.inflight.get(rid, 0) + 1
        handed_off = False
        try:
            req = self.http.build_request(method, self._upstream(recipe, path, query), headers=send,
                                          content=body or None)
            upstream = await self.http.send(req, stream=True)
            out_headers = {k: v for k, v in upstream.headers.items() if k.lower() not in DROP_RESPONSE_HEADERS}
            # A new response id is looked for in the first bytes of the answer (JSON body or SSE `response.created`).
            pending_id = path.rstrip("/") == "responses" and method == "POST" and upstream.status_code < 300
            meter = usage.Meter(track["started"]) if track is not None else None

            async def body_iter() -> AsyncIterator[bytes]:
                nonlocal pending_id
                peeked = b""
                try:
                    async for chunk in upstream.aiter_bytes():
                        if meter is not None:
                            meter.feed(chunk)
                        if pending_id and len(peeked) < MAX_SSE_PEEK:
                            peeked += chunk
                            if m := RESPONSE_ID_RE.search(peeked.decode("utf-8", "ignore")):
                                self.response_ids.put(m.group(1), rid)
                                pending_id = False
                        yield chunk
                finally:  # also when the client disconnected: close the upstream so the engine stops generating
                    # Bookkeeping first: on a client disconnect this generator is cancelled, and the await
                    # below can raise (CancelledError, a reset transport). A skipped _done would leave the
                    # recipe counted as busy for good: never idle-unloaded, and every switch refused.
                    self._done(rid)
                    if meter is not None:
                        stats = meter.result(bool(track.get("stream")))
                        self.record({**{k: v for k, v in track.items() if k != "started"}, **stats,
                                     "status": upstream.status_code})
                    try:
                        await upstream.aclose()
                    except Exception:
                        log.warning("could not close the upstream response of recipe %s", rid, exc_info=True)

            if "text/event-stream" in upstream.headers.get("content-type", ""):
                out_headers = {**NEVER_BUFFER, **out_headers}
            handed_off = True
            # The engine's own content-type stays in the headers, so no media type is added here.
            return StreamingResponse(body_iter(), status_code=upstream.status_code, headers=out_headers)
        except httpx.HTTPError as e:
            if track is not None:
                self.record({**{k: v for k, v in track.items() if k != "started"}, "status": 502})
            return error(502, f"'{recipe['name']}' could not be reached: {e.__class__.__name__}",
                         kind="server_error", code="upstream_unreachable")
        finally:
            if not handed_off:
                self._done(rid)

    def hold(self, recipe_id: int) -> None:
        """Counts a recipe as busy until `release`: for someone who asks it again and again, with pauses."""
        self._cancel_idle(recipe_id)
        self.inflight[recipe_id] = self.inflight.get(recipe_id, 0) + 1

    def release(self, recipe_id: int) -> None:
        self._done(recipe_id)

    def _done(self, recipe_id: int) -> None:
        left = self.inflight.get(recipe_id, 1) - 1
        if left > 0:
            self.inflight[recipe_id] = left
        else:
            self.inflight.pop(recipe_id, None)
            self._schedule_idle(recipe_id)

    # ---- one request, end to end -----------------------------------------------------------

    async def handle(self, method: str, path: str, query: str, headers: dict, body: bytes) -> Response:
        """Route and forward any `/v1/<path>` request that is not `GET /v1/models`."""
        path = path.strip("/")
        started = time.monotonic()
        data: Any = None
        if body:
            try:
                data = json.loads(body)
            except (ValueError, UnicodeDecodeError):
                data = None
        model = str(data.get("model") or "") if isinstance(data, dict) else ""
        previous = str(data.get("previous_response_id") or "") if isinstance(data, dict) else ""
        recipe: Optional[dict] = None

        multipart_span: Optional[tuple[int, int]] = None
        # GET / DELETE / cancel of a stored response: only the engine that made it knows it.
        if m := RESPONSE_PATH_RE.match(path):
            rid = self.response_ids.get(m.group(1))
            recipe = self.db.get_recipe(rid) if rid else None
            if not recipe:
                return error(404, f"No response with id '{m.group(1)}' is known to this hub (it keeps ids "
                                  "until it restarts)", code="response_not_found")
            if recipe["id"] in self._evicting or not await self._ready(recipe):
                return error(503, f"'{recipe['name']}', which holds this response, is not running",
                             kind="server_error", headers={"Retry-After": "30"}, code="model_not_running")
        elif not model and data is None and method == "POST" and body:
            # Multipart uploads (audio) carry the model as a form field anywhere in the bounded body.
            if m2 := re.search(rb'name="model"[^\r\n]*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([^\r\n]+)', body):
                model = m2.group(1).decode("utf-8", "ignore").strip()
                multipart_span = (m2.start(1), m2.end(1))

        # Requests that make the model work are recorded for the Usage tab; reading a stored response is not.
        track = None
        if method == "POST":
            track = {"client": usage.client_name(headers, data), "model": model, "endpoint": path.split("/")[0]
                     if path.startswith("responses") else path, "stream": usage.wants_stream(data),
                     "started": started}
        if recipe is None:
            recipe, problem = await self.route(model, previous)
            if problem:
                if track is not None:
                    self.record({**{k: v for k, v in track.items() if k != "started"},
                                 "status": problem.status_code})
                return problem
        if track is not None:
            track["waited_load"] = time.monotonic() - started > WAITED_LOAD_S
            track["model"] = track["model"] or self.served_name(recipe) or recipe["name"]
        # The client may say the recipe's name while the engine only knows its served name.
        served = self.served_name(recipe)
        can_rewrite = isinstance(data, dict) or multipart_span is not None
        rewrite = served if (model and served and model != served and can_rewrite) else None
        return await self.forward(recipe, method, path, query, headers, body, model_rewrite=rewrite,
                                  multipart_span=multipart_span, track=track)

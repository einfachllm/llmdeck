"""Tests for the Live playground: per-prompt token counting, validation and the SSE API."""

import asyncio
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from local_llm_manager import playground
from local_llm_manager.main import _served_name


class ConcurrentModel(BaseHTTPRequestHandler):
    """Tracks how many requests are in flight at once; keeps each stream open briefly."""

    now = 0
    peak = 0

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        self.rfile.read(n)
        type(self).now += 1
        type(self).peak = max(type(self).peak, type(self).now)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
        self.wfile.flush()
        time.sleep(0.15)
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()
        type(self).now -= 1

    def log_message(self, *args):
        pass


class FakeModel(BaseHTTPRequestHandler):
    """A tiny OpenAI-compatible streaming endpoint; delays tokens so rates are measurable."""

    delay = 0.0
    fail = False

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(n) or b"{}")
        assert body.get("stream") is True and body.get("messages")
        if self.fail:
            self.send_response(503)
            self.end_headers()
            self.wfile.write(b'{"error":"no model"}')
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for word in ("Hello", " there", " world"):
            chunk = {"choices": [{"delta": {"content": word}}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.flush()
            if self.delay:
                time.sleep(self.delay)
        usage = {"choices": [{"delta": {}, "finish_reason": "stop"}],
                 "usage": {"completion_tokens": 3}}
        self.wfile.write(f"data: {json.dumps(usage)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def log_message(self, *args):
        pass


@pytest.fixture
def model_server():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeModel)
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    yield srv, srv.server_address[1]
    srv.shutdown()
    thread.join(timeout=5)


def sse_events(text):
    out = []
    for block in text.split("\n\n"):
        if not block.strip():
            continue
        event, data = "message", ""
        for line in block.splitlines():
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                data += line[5:].strip()
        if data:
            out.append((event, json.loads(data)))
    return out


def test_progress_events_arrive_during_the_run():
    """A buffered generator leaves the UI frozen at 0 tok/s until the last prompt finishes."""

    class SlowModel(ConcurrentModel):
        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(n)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for word in ("one", "two", "three", "four"):
                self.wfile.write(f'data: {{"choices":[{{"delta":{{"content":"{word} "}}}}]}}\n\n'.encode())
                self.wfile.flush()
                time.sleep(0.5)
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), SlowModel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    port = srv.server_address[1]

    async def observe():
        times = []
        body = {"endpoint": f"http://127.0.0.1:{port}/v1", "model": "m", "prompts": ["x"]}
        async for event in playground.run(body):
            if event.startswith("event: progress"):
                times.append(time.monotonic())
        return times

    try:
        start = time.monotonic()
        times = asyncio.run(observe())
        assert len(times) >= 2, "no live progress was streamed"
        assert times[0] - start < 1.5, "first progress must arrive before the run ends"
    finally:
        srv.shutdown()


def test_concurrency_setting_limits_parallel_requests():
    srv = ThreadingHTTPServer(("127.0.0.1", 0), ConcurrentModel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    port = srv.server_address[1]

    async def run_at(concurrency):
        ConcurrentModel.now = 0
        ConcurrentModel.peak = 0
        body = {"endpoint": f"http://127.0.0.1:{port}/v1", "model": "m",
                "prompts": ["x"] * 8, "concurrency": concurrency}
        [event async for event in playground.run(body)]
        return ConcurrentModel.peak

    try:
        assert asyncio.run(run_at(1)) == 1
        assert asyncio.run(run_at(2)) == 2
        assert asyncio.run(run_at(8)) == 8
    finally:
        srv.shutdown()


def test_served_name_from_recipe_args():
    assert _served_name({"args": "vllm serve x --served-model-name 'inkling-2-mini' --port 8100"}) == "inkling-2-mini"
    assert _served_name({"args": "--served-model-name=qwen3.8"}) == "qwen3.8"
    assert _served_name({"framework": "tensorfold", "args": "--name local"}) == "local"
    assert _served_name({"args": "--max-model-len 4096"}) == ""


def test_token_count_and_sse_parsing():
    assert playground.token_count("") == 0
    assert playground.token_count("hello world") >= 2
    assert playground.parse_sse("data: [DONE]") == {}
    assert playground.parse_sse(": keepalive") is None
    assert playground.parse_sse('data: {"choices": []}') == {"choices": []}
    assert playground.parse_sse("not an event") is None


def test_validate_bounds_and_endpoint_normalisation():
    ep, model, prompts, max_tokens, concurrency = playground.validate({
        "endpoint": "http://spark:8100/v1/chat/completions", "model": "inkling-2-mini",
        "prompts": ["  hi  ", "bye"], "max_tokens": 64, "concurrency": 2,
    })
    assert ep == "http://spark:8100/v1" and model == "inkling-2-mini"
    assert prompts == ["hi", "bye"] and max_tokens == 64 and concurrency == 2
    # Default: up to MAX_CONCURRENCY agents if the browser does not send a choice.
    assert playground.validate({"endpoint": "http://x/v1", "model": "m", "prompts": ["x"]})[4] == 8
    with pytest.raises(ValueError, match="concurrency"):
        playground.validate({"endpoint": "http://x/v1", "model": "m", "prompts": ["x"],
                             "concurrency": 9})
    with pytest.raises(ValueError, match="http"):
        playground.validate({"endpoint": "spark:8100", "model": "m", "prompts": ["x"]})
    with pytest.raises(ValueError, match="at least one"):
        playground.validate({"endpoint": "http://x/v1", "model": "m", "prompts": []})
    with pytest.raises(ValueError, match="At most"):
        playground.validate({"endpoint": "http://x/v1", "model": "m", "prompts": ["x"] * 17,
                             "max_tokens": 1})
    with pytest.raises(ValueError, match="max_tokens"):
        playground.validate({"endpoint": "http://x/v1", "model": "m", "prompts": ["x"],
                             "max_tokens": 99999})


def test_api_streams_progress_and_done(client, model_server):
    _, port = model_server
    r = client.post("/api/live/run", json={
        "endpoint": f"http://127.0.0.1:{port}/v1", "model": "test-model",
        "prompts": ["Say hi", "And bye"], "max_tokens": 64,
    })
    assert r.status_code == 200 and "text/event-stream" in r.headers["content-type"]
    events = sse_events(r.text)
    assert events[0][0] == "progress" and events[-1][0] == "done"
    done = events[-1][1]
    assert len(done["prompts"]) == 2
    assert all(p["output"] == "Hello there world" and p["tokens"] == 3 and p["finished"]
               for p in done["prompts"])
    assert done["tokens"] == 6 and done["elapsed"] >= 0
    assert "total_tps" in done


def test_api_rejects_public_endpoint(client):
    # The hub must not become an open proxy for arbitrary (public) addresses.
    r = client.post("/api/live/run", json={"endpoint": "https://example.com/v1", "model": "m",
                                           "prompts": ["x"]})
    assert r.status_code == 422 and "local/private" in r.json()["detail"]


def test_api_recipe_id_resolves_endpoint(client, fake_docker):
    from conftest import recipe_body
    created = client.post("/api/recipes", json=recipe_body()).json()
    fake_docker.containers[created["container_name"]] = {
        "id": "abc", "state": "running", "status": "Up 1 second", "image": "vllm"}
    # A health check would fail against the (absent) model port; patch it for this request.
    from local_llm_manager import executor as executor_mod
    orig = executor_mod.LocalExecutor._healthy

    async def healthy(self, client, recipe):
        return True

    executor_mod.LocalExecutor._healthy = healthy
    try:
        r = client.post("/api/live/run", json={"recipe_id": created["id"], "prompts": ["x"]})
        assert r.status_code == 200  # endpoint was derived from the recipe, not sent by the browser
    finally:
        executor_mod.LocalExecutor._healthy = orig


def test_api_reports_endpoint_errors_as_prompt_errors(client, model_server, monkeypatch):
    _, port = model_server
    monkeypatch.setattr(FakeModel, "fail", True)
    r = client.post("/api/live/run", json={
        "endpoint": f"http://127.0.0.1:{port}/v1", "model": "m", "prompts": ["x"],
    })
    done = [p for e, p in sse_events(r.text) if e == "done"][0]
    assert done["prompts"][0]["error"] and "503" in done["prompts"][0]["error"]


def test_live_route_is_registered(client):
    routes = [r for r in client.app.routes if getattr(r, "path", "") == "/api/live/run"]
    assert routes  # auth/CSRF are applied by the app's middleware for every unsafe method

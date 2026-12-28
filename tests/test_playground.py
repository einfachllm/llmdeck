"""Tests for the Live playground: per-prompt token counting, validation and the SSE API."""

import asyncio
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from llmdeck import playground
from llmdeck.main import _served_name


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


def test_all_agents_start_at_once():
    """Every handler holds its response until released, so all 8 are in flight at the same time."""
    counts = {"now": 0, "peak": 0}
    release = threading.Event()

    class HoldModel(ConcurrentModel):
        def do_POST(self):
            counts["now"] += 1
            counts["peak"] = max(counts["peak"], counts["now"])
            n = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(n)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            release.wait(timeout=10)
            self.wfile.write(b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')
            self.wfile.flush()
            counts["now"] -= 1

    srv = ThreadingHTTPServer(("127.0.0.1", 0), HoldModel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    port = srv.server_address[1]

    async def observe():
        body = {"endpoint": f"http://127.0.0.1:{port}/v1", "model": "m", "prompts": ["x"] * 8}
        task = asyncio.create_task(_collect(body))
        for _ in range(50):  # wait until all 8 requests are in flight (or give up)
            await asyncio.sleep(0.05)
            if counts["now"] >= 8:
                break
        peak = counts["peak"]
        release.set()
        events = await task
        return peak, len(events)

    async def _collect(body):
        return [event async for event in playground.run(body)]

    try:
        peak, events = asyncio.run(observe())
        assert peak == 8 and events > 0  # no throttle: every agent starts at once
    finally:
        srv.shutdown()


def test_tps_ignores_the_pause_before_done():
    """A slow usage/[DONE] chunk must not turn a fast answer into 0.6 tok/s."""

    class PausedModel(FakeModel):
        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(n)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            words = ["token"] * 40  # 40 chunks, all produced quickly
            for word in words:
                chunk = {"choices": [{"delta": {"content": word + " "}}]}
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.flush()
            time.sleep(1.0)  # engine thinks before finishing; old code counted this into tps
            self.wfile.write(b'data: {"choices":[{"delta":{},"finish_reason":"stop"}],'
                             b'"usage":{"completion_tokens":40,"prompt_tokens":5}}\n\n')
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), PausedModel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def observe():
        body = {"endpoint": f"http://127.0.0.1:{srv.server_address[1]}/v1", "model": "m", "prompts": ["x"]}
        events = [e async for e in playground.run(body)]
        done = [e for e in events if e.startswith("event: done")][-1]
        return json.loads(done.split("data: ", 1)[1])["prompts"][0]

    try:
        row = asyncio.run(observe())
        assert row["tokens"] == 40 and row["tps"] is not None and row["tps"] > 20, row
    finally:
        srv.shutdown()


def test_ttft_prefill_and_final_tps():
    """Every finished agent has a tok/s, TTFT and prefill tokens, even a very short answer."""
    class UsageModel(FakeModel):
        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(n)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            time.sleep(0.05)  # measurable TTFT
            for word in ("one", "two"):
                chunk = {"choices": [{"delta": {"content": word + " "}}]}
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                self.wfile.flush()
            usage = {"choices": [{"delta": {}, "finish_reason": "stop"}],
                     "usage": {"completion_tokens": 2, "prompt_tokens": 12}}
            self.wfile.write(f"data: {json.dumps(usage)}\n\ndata: [DONE]\n\n".encode())
            self.wfile.flush()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), UsageModel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        body = {"endpoint": f"http://127.0.0.1:{srv.server_address[1]}/v1", "model": "m",
                "prompts": ["x"]}

        async def collect():
            return [e async for e in playground.run(body)]

        events = [json.loads(e.split("data: ", 1)[1]) for e in asyncio.run(collect())
                  if e.startswith("event: done")]
        done = events[-1]
        row = done["prompts"][0]
        assert row["tokens"] == 2 and row["prompt_tokens"] == 12
        assert row["ttft"] is not None and row["ttft"] >= 0.04
        assert row["tps"] > 0  # no agent shows a bogus 0.0 for a completed answer
        assert done["ttft"] is not None and done["prefill_tps"] is not None
    finally:
        srv.shutdown()


def test_thinking_is_separate_from_answer():
    """reasoning_content goes into its own field; tok/s still counts thinking + answer."""

    class ThinkingModel(FakeModel):
        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(n)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for field, word in (("reasoning_content", "Let me think. "), ("content", "The answer. ")):
                chunk = {"choices": [{"delta": {field: word}}]}
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                self.wfile.flush()
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), ThinkingModel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def observe():
        body = {"endpoint": f"http://127.0.0.1:{srv.server_address[1]}/v1", "model": "m", "prompts": ["x"]}
        events = [e async for e in playground.run(body)]
        done = [e for e in events if e.startswith("event: done")]
        return json.loads(done[-1].split("data: ", 1)[1])

    try:
        row = asyncio.run(observe())["prompts"][0]
        assert "think" in row["reasoning"] and "think" not in row["output"]
        assert "answer" in row["output"] and row["tokens"] > 0
    finally:
        srv.shutdown()


def test_malformed_sse_chunk_does_not_abort_the_run():
    class MalformedModel(FakeModel):
        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            self.rfile.read(n)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for payload in ('{"choices":[null]}', '{"choices":[{"delta":"x"}]}',
                            '{"choices":[{"delta":{"content":"ok"}}]}'):
                self.wfile.write(f"data: {payload}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()

    srv = ThreadingHTTPServer(("127.0.0.1", 0), MalformedModel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def observe():
        body = {"endpoint": f"http://127.0.0.1:{srv.server_address[1]}/v1", "model": "m", "prompts": ["x"]}
        events = [e async for e in playground.run(body)]
        return [json.loads(e.split("data: ", 1)[1]) for e in events if e.startswith("event: done")]

    try:
        done = asyncio.run(observe())
        assert done, "run must end with a done event even after malformed chunks"
        assert done[-1]["prompts"][0]["output"] == "ok"
    finally:
        srv.shutdown()


def test_prefill_is_estimated_when_server_omits_usage():
    """Engines that stream without a usage chunk still get a (marked) prefill value."""
    srv = ThreadingHTTPServer(("127.0.0.1", 0), ConcurrentModel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def observe():
        body = {"endpoint": f"http://127.0.0.1:{srv.server_address[1]}/v1", "model": "m",
                "prompts": ["a short prompt"]}
        return [e async for e in playground.run(body)]

    try:
        events = asyncio.run(observe())
        done = json.loads([e for e in events if e.startswith("event: done")][-1].split("data: ", 1)[1])
        row = done["prompts"][0]
        assert row["prompt_tokens"] and row["prompt_estimated"] is True
        assert done["prompt_estimated"] is True and done["prefill_tps"] > 0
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
    ep, model, prompts, max_tokens = playground.validate({
        "endpoint": "http://spark:8100/v1/chat/completions", "model": "inkling-2-mini",
        "prompts": ["  hi  ", "bye"], "max_tokens": 64,
    })
    assert ep == "http://spark:8100/v1" and model == "inkling-2-mini"
    assert prompts == ["hi", "bye"] and max_tokens == 64
    with pytest.raises(ValueError, match="http"):
        playground.validate({"endpoint": "spark:8100", "model": "m", "prompts": ["x"]})
    with pytest.raises(ValueError, match="at least one"):
        playground.validate({"endpoint": "http://x/v1", "model": "m", "prompts": []})
    with pytest.raises(ValueError, match="At most"):
        playground.validate({"endpoint": "http://x/v1", "model": "m", "prompts": ["x"] * 129,
                             "max_tokens": 1})
    with pytest.raises(ValueError, match="max_tokens"):
        playground.validate({"endpoint": "http://x/v1", "model": "m", "prompts": ["x"],
                             "max_tokens": 99999})
    # Large-context engines (the 8126 field in the dashboard) are allowed.
    assert playground.validate({"endpoint": "http://x/v1", "model": "m", "prompts": ["x"],
                                "max_tokens": 8126})[3] == 8126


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


@pytest.mark.parametrize("endpoint", [
    "https://example.com/v1",
    "http://[2606:4700:4700::1111]:8000/v1",  # public IPv6 literal (no dot)
    "http://134744072:8000/v1",               # integer form of 8.8.8.8
    "http://0x08080808:8000/v1",              # hex form of 8.8.8.8
    "spark:8100/v1",                          # urlsplit gives no hostname -> 422, not 500
])
def test_api_rejects_public_endpoint(client, endpoint):
    # The hub must not become an open proxy for arbitrary (public) addresses.
    r = client.post("/api/live/run", json={"endpoint": endpoint, "model": "m", "prompts": ["x"]})
    assert r.status_code == 422 and "local/private" in r.json()["detail"]


def test_api_rejects_host_header_as_endpoint(client, fake_docker, monkeypatch):
    """A local recipe must not POST to an attacker-controlled Host header."""
    from conftest import recipe_body
    from llmdeck import executor as executor_mod
    from llmdeck import main as main_mod

    created = client.post("/api/recipes", json=recipe_body(
        args="--served-model-name qwen3-8b")).json()
    fake_docker.containers[created["container_name"]] = {
        "id": "abc", "state": "running", "status": "Up 1 second", "image": "vllm"}

    async def healthy(self, client, recipe):
        return True

    captured = {}

    def fake_run(data):
        captured.update(data)

        async def events():
            if False:
                yield ""

        return events()

    monkeypatch.setattr(executor_mod.LocalExecutor, "_healthy", healthy)
    monkeypatch.setattr(main_mod, "run_playground", fake_run)
    # A public Host header is rejected by request_guard (403). Use a permitted Host and verify the
    # endpoint never comes from the header but from HEALTH_HOST (the executor's probe address).
    r = client.post("/api/live/run", json={"recipe_id": created["id"], "prompts": ["x"]},
                    headers={"Host": "192.168.1.99:8090"})
    assert r.status_code == 200
    assert "192.168.1.99" not in captured["endpoint"]
    assert captured["endpoint"].endswith(":8100/v1")


def test_api_recipe_id_resolves_endpoint(client, fake_docker, monkeypatch):
    """The hub derives model + endpoint from the recipe; the browser sends neither."""
    from conftest import recipe_body
    from llmdeck import executor as executor_mod
    from llmdeck import main as main_mod

    created = client.post("/api/recipes", json=recipe_body(
        args="--served-model-name qwen3-8b\n--max-model-len 32768")).json()
    fake_docker.containers[created["container_name"]] = {
        "id": "abc", "state": "running", "status": "Up 1 second", "image": "vllm"}

    async def healthy(self, client, recipe):
        return True

    captured = {}

    def fake_run(data):
        captured.update(data)

        async def events():
            if False:
                yield ""

        return events()

    monkeypatch.setattr(executor_mod.LocalExecutor, "_healthy", healthy)
    monkeypatch.setattr(main_mod, "run_playground", fake_run)
    r = client.post("/api/live/run", json={"recipe_id": created["id"], "prompts": ["x"]})
    assert r.status_code == 200
    assert captured["model"] == "qwen3-8b"
    assert captured["endpoint"].endswith(":8100/v1")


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


def test_responses_api_streaming_and_previous_response_id():
    """Responses API streams reasoning + text, reports usage/cached_tokens, and forwards previous_response_id."""
    seen: list[tuple[str, dict]] = []

    class ResponsesOnlyModel(BaseHTTPRequestHandler):
        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(n) or b"{}")
            seen.append((self.path, body))
            if self.path.endswith("/chat/completions"):
                self.send_response(404)
                self.end_headers()
                self.wfile.write(b"Not Found")
                return
            assert self.path.endswith("/responses")
            assert body.get("stream") is True and body.get("store") is True
            resp_id = f"resp_turn_{len(seen)}"
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            events = [
                ("response.created", {"type": "response.created", "response": {"id": resp_id, "status": "in_progress"}}),
                ("response.reasoning_summary_text.delta", {"type": "response.reasoning_summary_text.delta", "delta": "thinking..."}),
                ("response.output_text.delta", {"type": "response.output_text.delta", "delta": "Hello"}),
                ("response.output_text.delta", {"type": "response.output_text.delta", "delta": " Tortoise"}),
                ("response.completed", {
                    "type": "response.completed",
                    "response": {
                        "id": resp_id,
                        "status": "completed",
                        "usage": {
                            "input_tokens": 120,
                            "input_tokens_details": {"cached_tokens": 96},
                            "output_tokens": 4,
                        },
                    },
                }),
            ]
            for name, payload in events:
                self.wfile.write(f"event: {name}\ndata: {json.dumps(payload)}\n\n".encode())
                self.wfile.flush()

        def log_message(self, *args):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), ResponsesOnlyModel)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    port = srv.server_address[1]

    async def collect(body):
        return "".join([e async for e in playground.run(body)])

    try:
        # 1. Auto mode falls back from /chat/completions 404 -> /responses
        raw1 = asyncio.run(collect({
            "endpoint": f"http://127.0.0.1:{port}/v1",
            "model": "qwen4-35b-a3b-nvfp4",
            "prompts": ["hi"],
        }))
        done1 = [p for e, p in sse_events(raw1) if e == "done"][0]
        row1 = done1["prompts"][0]
        assert row1["error"] is None
        assert row1["output"] == "Hello Tortoise"
        assert row1["reasoning"] == "thinking..."
        assert row1["tokens"] == 4
        assert row1["prompt_tokens"] == 120 and row1["prompt_estimated"] is False
        assert row1["cached_tokens"] == 96
        assert row1["response_id"] == "resp_turn_2"

        # 2. Second turn with previous_response_ids + reasoning_effort goes straight to /responses
        seen.clear()
        raw2 = asyncio.run(collect({
            "endpoint": f"http://127.0.0.1:{port}/v1",
            "model": "qwen4-35b-a3b-nvfp4",
            "prompts": ["follow-up 1", "follow-up 2"],
            "previous_response_ids": ["resp_prev_a", "resp_prev_b"],
            "reasoning_effort": "low",
        }))
        done2 = [p for e, p in sse_events(raw2) if e == "done"][0]
        assert all(p["error"] is None for p in done2["prompts"])
        assert len(seen) == 2
        assert all(path.endswith("/responses") for path, _ in seen)
        assert {b.get("previous_response_id") for _, b in seen} == {"resp_prev_a", "resp_prev_b"}
        assert all(b.get("reasoning") == {"effort": "low"} for _, b in seen)
    finally:
        srv.shutdown()


def test_final_tps_uses_usage_tokens_and_wall_clock_total():
    """Final per-agent tps uses authoritative usage tokens, and queued waves are not double-counted."""
    s1 = playground.RunState(0, "p1")
    s1.started = 100.0
    s1.add("entanglement " * 20, 100.1)
    s1.add("entanglement " * 20, 102.1)  # 2.0s decode window, inflated estimate > 40
    s1.usage_tokens = 40
    s1.finish(102.2)
    assert s1.tps == 20.0  # 40 authoritative tokens / 2.0s, NOT inflated estimate / 2.0s

    # Wave 2 runs *after* wave 1 finishes (102.1s -> 104.1s): total wall-clock decode span is 4.0s.
    s2 = playground.RunState(1, "p2")
    s2.started = 100.0
    s2.add("entanglement " * 20, 102.1)
    s2.add("entanglement " * 20, 104.1)
    s2.usage_tokens = 40
    s2.finish(104.2)
    assert s2.tps == 20.0

    rows = [s1.snapshot(), s2.snapshot()]
    summary = playground._summary(rows, 100.0, [s1, s2])
    assert summary["tokens"] == 80
    assert summary["total_tps"] == 20.0  # 80 tokens / 4.0s, NOT 20 + 20 = 40.0!


def test_chat_payload_requests_stream_usage(model_server):
    """Streaming /chat/completions must send stream_options.include_usage so servers return real counts."""
    _, port = model_server
    seen = []

    class CaptureHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            seen.append(json.loads(self.rfile.read(n)))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
            self.wfile.write(b'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":1}}\n\n')
            self.wfile.write(b"data: [DONE]\n\n")

        def log_message(self, *args):
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), CaptureHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    async def collect(body):
        return "".join([e async for e in playground.run(body)])

    try:
        raw = asyncio.run(collect({
            "endpoint": f"http://127.0.0.1:{srv.server_address[1]}/v1",
            "model": "test-model", "prompts": ["hi"], "max_tokens": 16,
        }))
        done = [p for e, p in sse_events(raw) if e == "done"][0]
        assert seen and seen[0].get("stream_options") == {"include_usage": True}
        assert done["prompt_tokens"] == 12 and done["prompt_estimated"] is False
    finally:
        srv.shutdown()


def test_summary_prefill_tps_is_aggregate_across_concurrent_agents():
    """8 parallel agents prefilling 100 prompt tokens each in 0.5s wall time = 1600 tok/s aggregate."""
    states = []
    for i in range(8):
        s = playground.RunState(i, f"p{i}")
        s.started = 100.0
        s.prompt_tokens = 100
        s.prompt_tokens_estimated = False
        s.add("ok", 100.5)
        s.usage_tokens = 1
        s.finish(100.6)
        states.append(s)
    rows = [s.snapshot() for s in states]
    summary = playground._summary(rows, 100.0, states)
    assert summary["prompt_tokens"] == 800
    assert summary["prefill_tps"] == 1600.0  # 800 / 0.5s aggregate, not 200.0 per-agent average


def test_tps_of_an_answer_longer_than_the_kept_text():
    """Only the kept text is capped: the clock has to run to the last token, or tok/s is several times too high."""
    s = playground.RunState(0, "p")
    s.started = 100.0
    piece = "x" * (playground.MAX_OUTPUT_CHARS // 10)
    for i in range(41):  # four times the cap, evenly spread over 40 s
        s.add(piece, 101.0 + i)
    s.sample(141.0)
    assert s.tps < s.tokens / 39  # the live number, too
    s.usage_tokens = 4000
    s.finish(141.5)
    assert s.tps == 100.0
    assert len(s.snapshot()["output"]) == playground.MAX_OUTPUT_CHARS
    assert playground._summary([s.snapshot()], 100.0, [s])["total_tps"] == 100.0

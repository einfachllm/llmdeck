"""The OpenAI-compatible gateway (/v1/...): routing by model, pass-through, /v1/responses stickiness."""

import json

import httpx
import pytest
from conftest import recipe_body

from llmdeck import config
from llmdeck import executor as executor_mod


@pytest.fixture
def engine(client, fake_docker, monkeypatch):
    """A running model "qwen3-8b" whose engine is a mock: records what the gateway forwards."""
    async def healthy(self, c, recipe):
        return True

    monkeypatch.setattr(executor_mod.LocalExecutor, "_healthy", healthy)
    created = client.post("/api/recipes", json=recipe_body(args="--served-model-name qwen3-8b")).json()
    fake_docker.containers[created["container_name"]] = {
        "id": "abc", "state": "running", "status": "Up 1 second", "image": "vllm"}
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        seen.append({"method": request.method, "url": str(request.url), "body": body,
                     "headers": dict(request.headers)})
        path = request.url.path
        if body and body.get("stream"):
            sse = ('event: response.created\ndata: {"response":{"id":"resp_abc123"}}\n\n'
                   'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n')
            return httpx.Response(200, content=sse.encode(), headers={"content-type": "text/event-stream"})
        if path.endswith("/responses") and request.method == "POST":
            return httpx.Response(200, json={"id": "resp_xyz", "object": "response", "output": []})
        if "/responses/" in path:
            return httpx.Response(200, json={"id": path.rsplit("/", 1)[-1], "object": "response"})
        if body and body.get("fail"):
            return httpx.Response(400, json={"error": {"message": "bad"}})
        return httpx.Response(200, json={"echo": body, "path": path})

    gw = client.app.state.gateway
    gw.http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return created, seen


def test_models_lists_running_models(client, engine):
    r = client.get("/v1/models")
    assert r.status_code == 200
    ids = [m["id"] for m in r.json()["data"]]
    assert ids == ["qwen3-8b"]


def test_models_hides_stopped_models(client, engine, fake_docker):
    created, _ = engine
    fake_docker.containers[created["container_name"]]["state"] = "exited"
    assert client.get("/v1/models").json()["data"] == []


@pytest.mark.parametrize("path", ["chat/completions", "completions", "embeddings", "responses"])
def test_forwards_each_endpoint_unchanged(client, engine, path):
    _, seen = engine
    r = client.post(f"/v1/{path}", json={"model": "qwen3-8b", "input": "hi", "extra": {"a": 1}})
    assert r.status_code == 200
    assert seen[-1]["url"].endswith(f":8100/v1/{path}")
    assert seen[-1]["body"] == {"model": "qwen3-8b", "input": "hi", "extra": {"a": 1}}


def test_recipe_name_is_rewritten_to_served_name(client, engine):
    _, seen = engine
    r = client.post("/v1/completions", json={"model": "Test vLLM", "prompt": "x"})
    assert r.status_code == 200
    assert seen[-1]["body"]["model"] == "qwen3-8b"


def test_unknown_model_is_404_in_openai_shape(client, engine):
    r = client.post("/v1/chat/completions", json={"model": "nope", "messages": []})
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "model_not_found"


def test_missing_model_is_400(client, engine):
    r = client.post("/v1/chat/completions", json={"messages": []})
    assert r.status_code == 400


def test_stopped_model_is_503_with_retry_after(client, engine, fake_docker):
    created, seen = engine
    fake_docker.containers[created["container_name"]]["state"] = "exited"
    r = client.post("/v1/chat/completions", json={"model": "qwen3-8b", "messages": []})
    assert r.status_code == 503 and r.headers["retry-after"]
    assert r.json()["error"]["code"] == "model_not_running"
    assert not seen


def test_engine_errors_pass_through(client, engine):
    r = client.post("/v1/chat/completions", json={"model": "qwen3-8b", "fail": True})
    assert r.status_code == 400 and r.json()["error"]["message"] == "bad"


def test_stream_is_passed_through(client, engine):
    r = client.post("/v1/chat/completions", json={"model": "qwen3-8b", "stream": True, "messages": []})
    assert r.headers["content-type"].startswith("text/event-stream")
    assert "[DONE]" in r.text and r.headers["cache-control"] == "no-cache"


def test_credentials_are_not_forwarded(client, engine):
    _, seen = engine
    client.post("/v1/chat/completions", json={"model": "qwen3-8b", "messages": []},
                headers={"Authorization": "Bearer secret", "Cookie": "llm_session=x"})
    assert "authorization" not in seen[-1]["headers"] and "cookie" not in seen[-1]["headers"]


def test_responses_follow_up_goes_to_same_backend(client, engine):
    _, seen = engine
    first = client.post("/v1/responses", json={"model": "qwen3-8b", "input": "hi"}).json()
    assert first["id"] == "resp_xyz"
    # No model named: the previous response decides.
    r = client.post("/v1/responses", json={"previous_response_id": "resp_xyz", "input": "more"})
    assert r.status_code == 200
    assert seen[-1]["url"].endswith("/v1/responses")
    got = client.get("/v1/responses/resp_xyz")
    assert got.status_code == 200 and seen[-1]["url"].endswith("/v1/responses/resp_xyz")
    assert client.delete("/v1/responses/resp_xyz").status_code == 200
    assert seen[-1]["method"] == "DELETE"


def test_streamed_response_id_is_remembered(client, engine):
    client.post("/v1/responses", json={"model": "qwen3-8b", "input": "hi", "stream": True})
    assert client.get("/v1/responses/resp_abc123").status_code == 200


def test_unknown_response_id_is_404(client, engine):
    r = client.get("/v1/responses/resp_unknown")
    assert r.status_code == 404 and r.json()["error"]["code"] == "response_not_found"


def test_inflight_counter_returns_to_zero(client, engine):
    client.post("/v1/chat/completions", json={"model": "qwen3-8b", "messages": []})
    assert client.app.state.gateway.inflight == {}


def test_autoload_switches_to_the_requested_model(client, engine, fake_docker, monkeypatch):
    created, seen = engine
    gw = client.app.state.gateway
    gw.autoload = True
    fake_docker.containers[created["container_name"]]["state"] = "exited"
    calls = []

    async def fake_switch(recipe_id, source="user", drop_caches=True):
        calls.append((recipe_id, source))
        fake_docker.containers[created["container_name"]]["state"] = "running"
        return "ok"

    monkeypatch.setattr(gw.manager, "switch", fake_switch)
    r = client.post("/v1/chat/completions", json={"model": "qwen3-8b", "messages": []})
    assert r.status_code == 200 and calls == [(created["id"], "gateway")]
    assert [m["id"] for m in client.get("/v1/models").json()["data"]] == ["qwen3-8b"]


def test_autoload_does_not_evict_a_busy_model(client, engine, fake_docker, monkeypatch):
    created, _ = engine
    other = client.post("/api/recipes", json=recipe_body(
        name="Other", container_name="other", host_port=8101, args="--served-model-name other")).json()
    gw = client.app.state.gateway
    gw.autoload = True
    gw.inflight[created["id"]] = 1  # the running model is answering a request
    r = client.post("/v1/chat/completions", json={"model": "other", "messages": []})
    assert r.status_code == 503 and r.json()["error"]["code"] == "model_busy"
    assert other["id"] not in gw.inflight


def test_api_key_opens_only_the_gateway(client, engine, monkeypatch):
    key = "k" * 24
    monkeypatch.setattr(config, "API_KEY", key)
    client.post("/api/users", json={"username": "boss", "password": "a-long-enough-password-1", "role": "admin"})
    anon = {"Authorization": "Bearer wrong"}
    r = client.post("/v1/chat/completions", json={"model": "qwen3-8b", "messages": []}, headers=anon)
    assert r.status_code == 401 and r.json()["error"]["code"] == "invalid_api_key"
    ok = {"Authorization": f"Bearer {key}"}
    assert client.post("/v1/chat/completions", json={"model": "qwen3-8b", "messages": []}, headers=ok).status_code == 200
    assert client.get("/v1/models", headers=ok).status_code == 200
    assert client.get("/api/recipes", headers=ok).status_code == 401  # the dashboard API is not opened

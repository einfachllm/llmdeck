"""The Compare page: loading and asking a recipe through the hub, and the results it keeps."""

import json
import re
import shutil
import subprocess
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from conftest import recipe_body
from llmdeck.db import Database
from llmdeck.main import create_app
from llmdeck.processes import ProcessRunner

ROOT = Path(__file__).resolve().parent.parent
COMPARE = ROOT / "llmdeck" / "static" / "compare"
NODE = shutil.which("node")


@pytest.fixture
def asked():
    return []


@pytest.fixture
def app(client, asked):
    """The client's app with engines that answer every request."""
    def engine(request: httpx.Request) -> httpx.Response:
        asked.append((str(request.url), json.loads(request.content)))
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=b"data: [DONE]\n\n")

    client.app.state.gateway.http = httpx.AsyncClient(transport=httpx.MockTransport(engine))
    return client.app


def add(client, name, **extra):
    body = recipe_body(name=name, container_name=name, args="--served-model-name shared", **extra)
    return client.post("/api/recipes", json=body).json()["id"]


def running(client):
    return [r["name"] for r in client.get("/api/recipes").json() if r["status"] == "ready"]


def test_load_switches_once_and_leaves_a_ready_model_alone(client, app, fake_docker):
    a, b = add(client, "a"), add(client, "b")
    assert client.post(f"/api/compare/{a}/load").status_code == 200
    assert running(client) == ["a"]
    assert client.post(f"/api/compare/{b}/load").status_code == 200
    assert running(client) == ["b"]
    before = len(fake_docker.calls)
    assert client.post(f"/api/compare/{b}/load").status_code == 200
    assert len(fake_docker.calls) == before
    assert not app.state.gateway._autoloaded  # someone chose to load it: never unloaded when idle


def test_load_says_why_it_failed(client, app, fake_docker):
    a = add(client, "a")
    fake_docker.fail_run = True
    r = client.post(f"/api/compare/{a}/load")
    assert r.status_code == 503 and r.json()["error"]["code"] == "model_start_failed"
    assert client.post("/api/compare/999/load").status_code == 404


def test_load_does_not_stop_a_model_that_is_answering(client, app):
    a, b = add(client, "a"), add(client, "b")
    client.post(f"/api/compare/{a}/load")
    app.state.gateway.inflight[a] = 1
    r = client.post(f"/api/compare/{b}/load")
    assert r.status_code == 503 and r.json()["error"]["code"] == "model_busy"
    assert running(client) == ["a"]


def test_chat_asks_this_recipe_also_when_another_serves_the_same_name(client, app, asked):
    add(client, "a", host_port=8101)
    b = add(client, "b", host_port=8102)
    assert client.post(f"/api/compare/{b}/chat", json={"messages": []}).status_code == 409  # not running
    client.post(f"/api/compare/{b}/load")
    r = client.post(f"/api/compare/{b}/chat", json={"model": "x", "messages": [], "stream": True})
    assert r.status_code == 200 and r.headers["x-recipe-version"] == "1"
    url, body = asked[-1]
    assert ":8102/v1/chat/completions" in url and body == {"model": "shared", "messages": [], "stream": True}
    assert client.get("/api/usage/live").json()["recent"][0]["client"] == "compare"
    assert client.post(f"/api/compare/{b}/chat", content=b"[1]").status_code == 422


def comparison(recipe_id, **extra):
    entry = {"recipe_id": recipe_id, "version": 1, "name": "A", "status": "finished", "tps": 42.5, "tokens": 100,
             "load_seconds": 31.0, "tests": [{"title": "Starts", "passed": False, "problem": "no"}]}
    return {"task": "T", "prompt": "Build it", "temperature": 0, "entries": [entry], **extra}


def test_comparisons_are_kept_after_their_recipe_is_gone(client):
    a = add(client, "a")
    saved = client.post("/api/comparisons", json=comparison(a))
    assert saved.status_code == 201
    client.delete(f"/api/recipes/{a}")
    (kept,) = client.get("/api/comparisons").json()
    assert kept["settings"] == {"temperature": 0, "max_tokens": None, "order": "turns"}
    entry = kept["entries"][0]
    assert entry["recipe_name"] == "a" and entry["host_name"] and entry["tps"] == 42.5
    assert client.post("/api/comparisons", json=comparison(a)).status_code == 404
    assert client.post("/api/comparisons", json=comparison(a, entries=[])).status_code == 422
    assert client.delete(f"/api/comparisons/{kept['id']}").status_code == 204
    assert client.get("/api/comparisons").json() == []


def test_members_compare_and_only_admins_delete(fake_docker, tmp_path):
    from llmdeck.auth import allowed
    for path in ("/api/compare/{recipe_id}/load", "/api/compare/{recipe_id}/chat", "/api/comparisons"):
        assert allowed("member", "POST", path)
    assert not allowed("member", "DELETE", "/api/comparisons/{comparison_id}")


def test_the_page_needs_a_login(fake_docker, tmp_path, monkeypatch):
    from llmdeck import config
    monkeypatch.setattr(config, "AUTH_PASSWORD", "secret-enough")
    app = create_app(Database(":memory:"), fake_docker, run_scheduler=False, procs=ProcessRunner(tmp_path / "p"))
    with TestClient(app, base_url="http://127.0.0.1") as c:
        r = c.get("/compare", follow_redirects=False)
        assert r.status_code == 303 and r.headers["location"] == "/login"
        assert c.get("/api/comparisons").status_code == 401


def test_the_page_and_all_its_files_are_served(client):
    page = client.get("/compare")
    assert page.status_code == 200 and page.headers["cache-control"] == "no-cache"
    files = re.findall(r'(?:src|href)="(/static/[^"]+)"', page.text)
    files += [f"/static/compare/{f.name}" for f in COMPARE.glob("*.mjs")]
    for file in files:
        r = client.get(file)
        assert r.status_code == 200, file
        if file.endswith(".mjs"):  # browsers refuse modules with another type
            assert "javascript" in r.headers["content-type"], file


def test_a_models_page_is_locked_in():
    """The page a model writes must not reach the dashboard with the login of whoever is watching."""
    text = (COMPARE / "frame.mjs").read_text()
    assert 'setAttribute("sandbox", "allow-scripts allow-forms")' in text
    assert "default-src 'none'; form-action 'none'" in text
    for file in COMPARE.glob("*.mjs"):
        assert "allow-same-origin" not in file.read_text(), file.name


@pytest.mark.skipif(NODE is None, reason="Node.js not available")
@pytest.mark.parametrize("file", sorted(p.name for p in (ROOT / "tests" / "compare").glob("*.test.mjs")))
def test_javascript(file):
    proc = subprocess.run([NODE, "--test", str(ROOT / "tests" / "compare" / file)], capture_output=True, text=True,
                          timeout=120)
    assert proc.returncode == 0, proc.stdout[-4000:] + proc.stderr[-2000:]

"""Coding agents on the Compare page: what the sandbox is made of, and what LLMDeck lets out of it.

A script stands in for the docker command. As a container it plays the agent, also a hostile one: what it writes
to stdout is what the hub has to deal with.
"""

import json
import os
import shutil
import stat
import subprocess
import sys
import time

import httpx
import pytest

from conftest import recipe_body
from llmdeck import coding_agents, config
from llmdeck.auth import allowed
from llmdeck.coding_agents import safe_request, sandbox_argv

NODE = shutil.which("node")
OK = b'data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'

FAKE_DOCKER = '''#!{python}
import json, sys, time
from pathlib import Path
here = Path({folder!r})
args = sys.argv[1:]
with open(here / "calls", "a") as f:
    f.write(json.dumps(args) + "\\n")
if args[0] == "info":
    print((here / "cpus").read_text())
elif args[:2] == ["image", "inspect"]:
    sys.exit(0 if (here / "installed").exists() else 1)
elif args[0] == "build":
    (here / "dockerfile").write_text(sys.stdin.read())
    print("#1 building")
    if (here / "broken").exists():
        print("no space left")
        sys.exit(1)
    (here / "installed").touch()
elif args[0] == "run":
    say = lambda message: print(json.dumps(message), flush=True)
    hear = lambda: json.loads(sys.stdin.readline())
    def answer():
        parts = []
        while not (parts and parts[-1].get("end")):
            parts.append(hear())
        return parts
    job = hear()
    exec((here / "agent.py").read_text())
'''


@pytest.fixture
def box(tmp_path, client, monkeypatch):
    """The fake docker, with a model that is running. `box.asked` is what reached the engine."""
    folder = tmp_path / "box"
    folder.mkdir()
    docker = folder / "docker"
    docker.write_text(FAKE_DOCKER.format(python=sys.executable, folder=str(folder)))
    docker.chmod(docker.stat().st_mode | stat.S_IXUSR)
    (folder / "cpus").write_text("8")
    (folder / "installed").touch()

    class Box:
        path = folder
        asked: list = []
        status, content = 200, OK
        gateway = client.app.state.gateway
        agents = client.app.state.coding_agents

        def calls(self, first):
            lines = (folder / "calls").read_text().splitlines() if (folder / "calls").exists() else []
            return [c for c in map(json.loads, lines) if c[0] == first]

        def run(self, script, agent="pi", **body):
            (folder / "agent.py").write_text(script)
            r = client.post(f"/api/compare/{self.recipe}/agent", json={"agent": agent, "prompt": "go", **body})
            assert r.status_code == 200, r.text
            self.version = r.headers.get("x-recipe-version")
            return [json.loads(line) for line in r.text.splitlines() if line]

    box = Box()
    box.asked = []

    def engine(request):
        box.asked.append((str(request.url), json.loads(request.content)))
        if box.status is None:
            raise httpx.ConnectError("gone")
        return httpx.Response(box.status, headers={"content-type": "text/event-stream"}, content=box.content)

    box.gateway.http = httpx.AsyncClient(transport=httpx.MockTransport(engine))
    monkeypatch.setattr(box.agents, "docker", str(docker))

    async def context(*_):
        return 32768
    monkeypatch.setattr(coding_agents, "context_of", context)
    body = recipe_body(name="m", container_name="m", args="--served-model-name org/shared")
    box.recipe = client.post("/api/recipes", json=body).json()["id"]
    client.post(f"/api/compare/{box.recipe}/load")
    return box


ASK = '''
say({"ask": 1, "path": "/v1/chat/completions", "body": {"model": "other", "stream": True, "temperature": 1,
     "max_tokens": 5, "messages": [{"role": "user", "content": "x"}], "tools": [{"type": "function"}]}})
parts = answer()
'''


def test_an_agent_runs_and_uses_the_settings_of_the_page(box):
    events = box.run(ASK + '''
say({"page": "<p>" + json.dumps(job) + parts[1]["data"] + "</p>"})
say({"exit": 0, "said": ""})
''', options={"temperature": 0, "reasoning_effort": "low", "tools": ["mine"]})
    assert events[0] == {"call": 1, "main": True}
    assert events[1] == {"id": 1, "sse": OK.decode()}
    assert '"context": 32768' in events[2]["page"] and "Hi" in events[2]["page"]
    assert events[-1] == {"done": True} and box.version == "1"
    (url, body), = box.asked
    assert url.endswith(":8100/v1/chat/completions") and body["model"] == "org/shared"
    assert body["temperature"] == 0 and body["reasoning_effort"] == "low" and "max_tokens" not in body
    assert body["tools"] == [{"type": "function"}]
    assert not box.gateway.inflight and not box.agents.runs


def test_claude_code_gets_its_own_api(box):
    events = box.run('''
say({"ask": 1, "path": "/v1/messages", "body": {"messages": [{"role": "user", "content": "x"}],
     "tools": [{"name": "Write", "input_schema": {}}, {"name": "Bash", "input_schema": {"type": "object"}}]}})
say({"page": "".join(p.get("data", "") for p in answer())})
say({"exit": 0})
''', agent="claude")
    page = next(e["page"] for e in events if "page" in e)
    assert "event: message_start" in page and '"text": "Hi"' in page and "event: message_stop" in page
    assert events[1]["sse"] == OK.decode()  # the browser reads every agent's answers the same way
    assert box.asked[0][1]["messages"] == [{"role": "user", "content": "x"}]


def test_the_sandbox_has_no_way_out():
    argv = sandbox_argv("docker", "n", "image", 4)
    options = argv[:argv.index("image")]

    def of(name):
        return options[options.index(name) + 1]
    assert of("--network") == "none" and of("--cap-drop") == "ALL" and of("--security-opt") == "no-new-privileges"
    assert of("--user") == "1000:1000" and of("--pull") == "never" and of("--log-driver") == "none"
    assert of("--memory") == of("--memory-swap") and of("--pids-limit") and "--read-only" in options
    assert not {"-v", "--volume", "--mount", "--privileged", "-e", "--env", "--env-file", "-p"} & set(options)


def test_nothing_a_user_sends_gets_into_the_command(box):
    box.run('say({"exit": 0})', prompt="--privileged $(id)", options={"x": "--privileged"})
    (argv,) = box.calls("run")
    assert argv == sandbox_argv("docker", argv[argv.index("--name") + 1], coding_agents.image_tag(), 4)[1:]


def test_an_agent_cannot_make_the_engine_fetch_addresses():
    content = [{"type": "text", "text": "a"}, {"type": "image_url", "image_url": {"url": "http://10.0.0.1/?secret"}},
               {"type": "image_url", "image_url": {"url": "data:image/png;base64,AA"}},
               {"type": "video_url", "video_url": {"url": "file:///etc/passwd"}},
               {"type": "image_url", "image_url": "http://10.0.0.1"}]
    out, main = safe_request({"messages": [{"role": "user", "content": content, "extra": 1}], "documents": ["x"],
                              "chat_template": "{{ x }}", "model": "y", "temperature": 1}, {"temperature": 0}, "m")
    assert out == {"model": "m", "temperature": 1, "messages": [{"role": "user", "content": [content[0], content[2]]}]}
    assert main is False  # a question on the side keeps its own settings


def test_only_the_model_can_be_reached(box):
    events = box.run('''
for n, path in enumerate(["/v1/embeddings", "/api/recipes", "http://10.0.0.1/", None]):
    say({"ask": n, "path": path, "body": {}})
    assert answer()[0]["status"] == 404
for n, body in enumerate([None, [], {}, {"messages": "x"}, {"messages": [1]}]):
    for path in ("/v1/chat/completions", "/v1/messages"):
        say({"ask": n, "path": path, "body": body})
        if path == "/v1/chat/completions":
            assert answer()[0]["status"] == 400
        else:
            answer()
print("no json"), print("[1]"), print("{}")
say({"page": 5}), say({"ask": "x"}), say({"drop": 99})
say({"exit": 0})
''')
    assert events[-1] == {"done": True}
    assert all(url.endswith("/v1/chat/completions") for url, _ in box.asked)


def test_what_went_wrong_is_said(box):
    box.status, box.content = 400, b'{"error": "requires --tool-call-parser"}'
    end = ASK + 'say({"exit": 1, "said": "\\x1b[31mgave up"})'
    assert "The engine answered 400" in box.run(end)[-1]["error"]
    assert "--tool-call-parser" in box.run(end)[-1]["error"]
    box.status = None  # the engine is gone: no waiting for an agent that tries again and again
    assert "could not be reached" in box.run(ASK + "time.sleep(60)")[-1]["error"]
    assert box.run('say({"exit": 1, "said": "\\x1b[31mgave up"})')[-1] == {"error": "Pi ended with an error. gave up"}
    assert "ended early. boom" in box.run('print("boom", file=sys.stderr); sys.exit(125)')[-1]["error"]
    assert not box.gateway.inflight and not box.agents.runs


def test_an_agent_is_stopped_when_its_time_is_up(box, monkeypatch):
    monkeypatch.setattr(config, "AGENT_TIMEOUT", 1.0)
    began = time.monotonic()
    # It holds on also after its input has ended, so only `docker rm` and killing the client help.
    events = box.run("time.sleep(5)")
    assert "was stopped after" in events[-1]["error"] and time.monotonic() - began < 20
    (argv,) = box.calls("run")
    assert box.calls("rm")[0] == ["rm", "--force", argv[argv.index("--name") + 1]]
    assert not box.gateway.inflight and not box.agents.runs


def test_a_model_in_use_by_an_agent_is_not_stopped(box):
    box.gateway.hold(1)
    box.gateway.hold(1)
    box.gateway.release(1)
    assert box.gateway.inflight == {1: 1}
    box.gateway.release(1)
    assert not box.gateway.inflight


def test_agents_need_docker_and_their_image(client, box):
    def ask():
        return client.post(f"/api/compare/{box.recipe}/agent", json={"agent": "pi", "prompt": "go"})
    (box.path / "installed").unlink()
    state = client.get("/api/compare/agents").json()
    assert state["docker"] and not state["installed"] and len(state["agents"]) == 5
    assert all(a["version"][0].isdigit() for a in state["agents"])
    assert ask().status_code == 409 and "not installed" in ask().json()["detail"]
    (box.path / "cpus").write_text("0")  # the client answers, its daemon does not
    assert client.get("/api/compare/agents").json()["docker"] is False
    assert "Docker" in ask().json()["detail"]
    assert client.post(f"/api/compare/{box.recipe}/agent", json={"agent": "rm", "prompt": "go"}).status_code == 422
    assert client.post("/api/compare/999/agent", json={"agent": "pi", "prompt": "go"}).status_code == 404


def test_the_image_is_built_once_and_a_failure_is_shown(client, box):
    def install():
        assert client.post("/api/compare/agents/install").status_code == 202
        while (state := client.get("/api/compare/agents").json())["installing"]:
            time.sleep(0.05)
        return state
    (box.path / "installed").unlink()
    (box.path / "broken").touch()
    assert "no space left" in install()["error"]
    (box.path / "broken").unlink()
    state = install()
    assert state["installed"] and not state["error"]
    assert (box.path / "dockerfile").read_text() == coding_agents.dockerfile()
    assert box.calls("build")[-1][-2:] == [coding_agents.image_tag(), "-"]  # "-": no folder of the host goes in


def test_members_run_agents_and_only_admins_install_them():
    assert allowed("member", "POST", "/api/compare/{recipe_id}/agent")
    assert not allowed("member", "POST", "/api/compare/agents/install")


@pytest.mark.parametrize("models, props, args, expected", [
    ({"data": [{"id": "a", "max_model_len": 1}, {"id": "m", "max_model_len": 40960}]}, {}, "", 40960),
    ({"data": [{"id": "m"}]}, {"default_generation_settings": {"n_ctx": 16384}}, "-c 65536 -np 4", 16384),
    ({}, {}, "--max-model-len=32768", 32768),
    ({"data": None}, {"default_generation_settings": None}, "--ctx-size 8192", 8192),
    ({}, {}, "-c lots", coding_agents.DEFAULT_CONTEXT),
])
def test_the_context_length_is_found(monkeypatch, models, props, args, expected):
    import asyncio

    def answer(request):
        return httpx.Response(200, json=props if request.url.path == "/props" else models)
    real = httpx.AsyncClient
    monkeypatch.setattr(coding_agents.httpx, "AsyncClient", lambda **_: real(transport=httpx.MockTransport(answer)))
    assert asyncio.run(coding_agents.context_of({"args": args}, "http://h:1/v1", "m")) == expected


# Stands in for Pi: asks the model through the address it is given, and saves a page.
FAKE_PI = """#!%s
const fs = require("node:fs");
const { baseUrl, models } = JSON.parse(fs.readFileSync(process.env.PI_CODING_AGENT_DIR + "/models.json")).providers.llmdeck;
(async () => {
  const response = await fetch(baseUrl + "/chat/completions", { method: "POST", body: JSON.stringify({ model: models[0].id }) });
  fs.writeFileSync("index.html", fs.readFileSync(0, "utf8") + models[0].contextWindow + response.status + await response.text());
  process.exit(0);
})();
"""


@pytest.mark.skipif(NODE is None, reason="Node.js not available")
def test_the_runner_starts_an_agent_and_passes_everything_on(tmp_path):
    pi = tmp_path / "pi"
    pi.write_text(FAKE_PI % NODE)
    pi.chmod(0o755)
    runner = (coding_agents.SANDBOX / "runner.mjs").read_text()
    proc = subprocess.Popen([NODE, "--input-type=module", "--eval", runner], cwd=tmp_path, text=True,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            env={**os.environ, "PATH": f"{tmp_path}:{os.environ['PATH']}"})
    try:
        def tell(message):
            proc.stdin.write(json.dumps(message) + "\n")
            proc.stdin.flush()
        tell({"agent": "pi", "prompt": "@go ", "model": "org/m", "context": 1000})
        asked = json.loads(proc.stdout.readline())
        assert asked == {"ask": 1, "path": "/v1/chat/completions", "body": {"model": "org/m"}}
        tell({"id": 1, "status": 200, "type": "text/plain", "data": "Gr"})
        tell({"id": 1, "data": "üße", "end": True})
        assert json.loads(proc.stdout.readline()) == {"page": "@go 1000200Grüße"}
        assert json.loads(proc.stdout.readline())["exit"] == 0
        assert proc.wait(10) == 0
    finally:
        proc.kill()


@pytest.mark.skipif(NODE is None, reason="Node.js not available")
def test_the_runner_ends_when_llmdeck_is_gone(tmp_path):
    runner = (coding_agents.SANDBOX / "runner.mjs").read_text()
    proc = subprocess.Popen([NODE, "--input-type=module", "--eval", runner], cwd=tmp_path, stdin=subprocess.PIPE)
    proc.stdin.close()
    assert proc.wait(10) == 0

"""Recipe versions, saved benchmarks and comparing two of them."""

import pytest
from conftest import recipe_body
from test_playground import model_server  # noqa: F401  (fixture)

from llmdeck import benchmark as bench
from llmdeck import executor as executor_mod
from llmdeck.versions import diff_snapshots


def make(client, **over):
    return client.post("/api/recipes", json=recipe_body(**over)).json()


# ---- versions --------------------------------------------------------------------------------

def test_a_new_recipe_has_version_1(client):
    r = make(client)
    versions = client.get(f"/api/recipes/{r['id']}/versions").json()
    assert [v["version"] for v in versions] == [1]
    assert versions[0]["snapshot"]["image"] == r["image"]


def test_changing_settings_makes_a_version_but_labels_do_not(client):
    r = make(client)
    url = f"/api/recipes/{r['id']}"
    client.put(url, json=recipe_body(description="just a label", tags=["x"], color="blue"))
    assert len(client.get(f"{url}/versions").json()) == 1
    client.put(url, json=recipe_body(args="--max-model-len 65536"))
    client.put(url, json=recipe_body(args="--max-model-len 65536"))  # saved again, nothing changed
    versions = client.get(f"{url}/versions").json()
    assert [v["version"] for v in versions] == [2, 1]
    assert versions[0]["changed"] == ["args"]
    assert versions[1]["changed"] == []


def test_diff_shows_changed_lines(client):
    r = make(client, args="--a 1\n--b 2")
    url = f"/api/recipes/{r['id']}"
    client.put(url, json=recipe_body(args="--a 1\n--b 3", gpus="0"))
    d = client.get(f"{url}/versions/1/diff/2").json()["changes"]
    by = {c["field"]: c for c in d}
    assert set(by) == {"args", "gpus"}
    assert "---b 2" in by["args"]["lines"] and "+--b 3" in by["args"]["lines"]
    assert by["gpus"]["from"] == "all" and by["gpus"]["to"] == "0"


def test_restore_puts_old_settings_back_as_a_new_version(client):
    r = make(client, args="--a 1")
    url = f"/api/recipes/{r['id']}"
    client.put(url, json=recipe_body(args="--a 2", name="Renamed"))
    out = client.post(f"{url}/versions/1/restore")
    assert out.status_code == 200 and out.json()["args"] == "--a 1"
    assert out.json()["name"] == "Renamed"  # labels are not part of a version
    versions = client.get(f"{url}/versions").json()
    assert [v["version"] for v in versions] == [3, 2, 1]
    assert versions[0]["note"] == "restored from v1"


def test_restore_is_refused_while_running(client, fake_docker):
    r = make(client, args="--a 1")
    url = f"/api/recipes/{r['id']}"
    client.put(url, json=recipe_body(args="--a 2"))
    fake_docker.containers[r["container_name"]] = {"id": "x", "state": "running", "status": "Up", "image": ""}
    assert client.post(f"{url}/versions/1/restore").status_code == 409


def test_version_notes_and_unknown_version(client):
    r = make(client)
    url = f"/api/recipes/{r['id']}/versions"
    assert client.put(f"{url}/1", json={"note": "baseline"}).json()["note"] == "baseline"
    assert client.get(f"{url}/9").status_code == 404


def test_existing_recipes_get_a_version_on_upgrade(tmp_path):
    from llmdeck.db import Database

    db = Database(tmp_path / "m.db")
    rid = db.create_recipe(recipe_body(container_name="old") | {"host_id": db.local_host_id()})
    db._conn.execute("DELETE FROM recipe_versions")  # a database from before versions
    db._conn.commit()
    Database(tmp_path / "m.db")  # next start
    assert [v["note"] for v in Database(tmp_path / "m.db").list_versions(rid)] == ["initial version"]


def test_diff_snapshots_ignores_equal_fields():
    assert diff_snapshots({"a": 1, "b": 2}, {"a": 1, "b": 3}) == [{"field": "b", "from": 2, "to": 3}]


# ---- benchmarks ------------------------------------------------------------------------------

@pytest.fixture
def running(client, fake_docker, model_server, monkeypatch):  # noqa: F811
    """A recipe whose model answers on a fake engine; returns (recipe, run(args) -> benchmark)."""
    _, port = model_server

    async def healthy(self, c, recipe):
        return True

    monkeypatch.setattr(executor_mod.LocalExecutor, "_healthy", healthy)
    recipe = make(client, args="--served-model-name qwen3-8b\n--max-model-len 32768", host_port=port)
    fake_docker.containers[recipe["container_name"]] = {"id": "x", "state": "running", "status": "Up", "image": ""}
    # The hub reaches the fake engine on 127.0.0.1 (HEALTH_HOST): nothing to patch.
    return recipe


def run(client, recipe, **over):
    body = {"prompt": "Say hello", "agents": 3, "max_tokens": 16, "note": "", **over}
    return client.post(f"/api/recipes/{recipe['id']}/benchmarks", json=body)


def test_benchmark_is_run_and_saved_with_the_recipe_version(client, running):
    r = run(client, running, note="baseline")
    assert r.status_code == 201, r.text
    saved = r.json()
    assert saved["version"] == 1 and saved["note"] == "baseline" and saved["recipe_name"] == running["name"]
    assert saved["summary"]["agents"] == 3 and saved["summary"]["errors"] == 0
    assert saved["summary"]["tokens"] == 9 and saved["summary"]["throughput_tps"] > 0
    assert saved["params"]["model"] == "qwen3-8b" and saved["params"]["prompt"] == "Say hello"
    assert len(saved["agents"]) == 3 and "output" not in saved["agents"][0]
    listed = client.get("/api/benchmarks", params={"recipe_id": running["id"]}).json()
    assert [b["id"] for b in listed] == [saved["id"]] and listed[0]["agents"] == []  # list stays small
    assert client.get(f"/api/benchmarks/{saved['id']}").json()["agents"]


def test_benchmark_needs_a_ready_model(client, fake_docker):
    r = make(client, args="--served-model-name m")
    assert run(client, r).status_code == 409


def test_benchmark_fails_clearly_when_the_engine_fails(client, running, monkeypatch):
    from test_playground import FakeModel
    monkeypatch.setattr(FakeModel, "fail", True)
    r = run(client, running)
    assert r.status_code == 502 and "Every agent failed" in r.json()["detail"]
    assert client.get("/api/benchmarks").json() == []


def test_benchmark_after_a_recipe_change_is_tied_to_the_new_version(client, running, fake_docker):
    first = run(client, running).json()
    fake_docker.containers[running["container_name"]]["state"] = "exited"
    client.put(f"/api/recipes/{running['id']}", json=recipe_body(
        args="--served-model-name qwen3-8b\n--max-model-len 65536", host_port=running["host_port"]))
    fake_docker.containers[running["container_name"]]["state"] = "running"
    second = run(client, running).json()
    assert (first["version"], second["version"]) == (1, 2)
    cmp = client.get("/api/benchmarks/compare", params={"a": first["id"], "b": second["id"]}).json()
    assert [c["field"] for c in cmp["config_changes"]] == ["args"]
    assert any("+--max-model-len 65536" in ln for ln in cmp["config_changes"][0]["lines"])
    assert cmp["warnings"] == []
    keys = [m["key"] for m in cmp["metrics"]]
    assert "throughput_tps" in keys and "ttft_p95" in keys


def test_benchmark_notes_and_delete(client, running):
    b = run(client, running).json()
    assert client.put(f"/api/benchmarks/{b['id']}", json={"note": "after flag"}).json()["note"] == "after flag"
    assert client.delete(f"/api/benchmarks/{b['id']}").status_code == 204
    assert client.get(f"/api/benchmarks/{b['id']}").status_code == 404


def test_deleting_a_recipe_removes_its_history(client, running, fake_docker):
    run(client, running)
    fake_docker.containers.clear()
    assert client.delete(f"/api/recipes/{running['id']}").status_code == 204
    assert client.get("/api/benchmarks").json() == []


# ---- comparing -------------------------------------------------------------------------------

def fake_bench(summary, **params):
    return {"summary": summary, "params": {"prompt": "p", "agents": 8, "max_tokens": 256, **params},
            "host_name": "spark"}


def test_compare_says_which_is_better_per_metric():
    a = fake_bench({"throughput_tps": 100.0, "ttft_avg": 0.5, "errors": 0, "avg_tps": 50.0, "elapsed": 10})
    b = fake_bench({"throughput_tps": 150.0, "ttft_avg": 0.6, "errors": 0, "avg_tps": 50.5, "elapsed": 10})
    out = {m["key"]: m for m in bench.compare(a, b)["metrics"]}
    assert out["throughput_tps"]["better"] == "b" and out["throughput_tps"]["percent"] == 50.0
    assert out["ttft_avg"]["better"] == "a"          # lower is better, and b is slower
    assert out["avg_tps"]["better"] == "same"         # +1 % is noise
    assert out["errors"]["better"] == "same" and out["prefill_tps"]["better"] is None


def test_compare_warns_when_runs_are_not_alike():
    a = fake_bench({}, agents=8)
    b = fake_bench({}, agents=16, prompt="other")
    b["host_name"] = "mac"
    warnings = bench.compare(a, b)["warnings"]
    assert any("agents differs" in w for w in warnings) and "the prompts differ" in warnings
    assert any("hosts differ" in w for w in warnings)


def test_percentile_and_summary():
    assert bench.percentile([1, 2, 3, 4], 50) == 2.5 and bench.percentile([], 95) is None
    done = {"elapsed": 2.0, "prompts": [
        {"index": 0, "tokens": 100, "tps": 50.0, "ttft": 0.2, "error": None},
        {"index": 1, "tokens": 100, "tps": 40.0, "ttft": 0.4, "error": None},
        {"index": 2, "tokens": 0, "tps": None, "ttft": None, "error": "HTTP 500"}]}
    s, rows = bench.summarize(done)
    assert (s["agents"], s["errors"], s["tokens"], s["throughput_tps"]) == (3, 1, 200, 100.0)
    assert s["avg_tps"] == 45.0 and s["ttft_avg"] == 0.3 and len(rows) == 3
    # When Playground supplies decode-window total_tps, Benchmarks reports the exact same figure.
    s2, _ = bench.summarize({**done, "total_tps": 115.4})
    assert s2["throughput_tps"] == 115.4


def test_members_may_benchmark_but_not_restore(client):
    from llmdeck import auth
    assert auth.allowed("member", "POST", "/api/recipes/{recipe_id}/benchmarks")
    assert not auth.allowed("member", "POST", "/api/recipes/{recipe_id}/versions/{version}/restore")
    assert not auth.allowed("member", "DELETE", "/api/benchmarks/{benchmark_id}")


def test_summary_includes_zero_speed_successful_agents():
    done = {"elapsed": 2.0, "prompts": [
        {"index": 0, "tokens": 0, "tps": 0.0, "ttft": 0.1, "error": None},
        {"index": 1, "tokens": 100, "tps": 50.0, "ttft": 0.3, "error": None}]}
    s, _ = bench.summarize(done)
    assert s["avg_tps"] == 25.0 and s["min_tps"] == 0.0


def test_restore_same_settings_still_records_version(client):
    r = client.post("/api/recipes", json=recipe_body(args="--max-model-len 4096")).json()
    rid = r["id"]
    client.put(f"/api/recipes/{rid}", json=recipe_body(args="--max-model-len 8192"))
    client.put(f"/api/recipes/{rid}", json=recipe_body(args="--max-model-len 4096"))
    assert len(client.get(f"/api/recipes/{rid}/versions").json()) == 3
    # Restoring v1 when v3 already has the same settings must still record v4.
    assert client.post(f"/api/recipes/{rid}/versions/1/restore").status_code == 200
    versions = client.get(f"/api/recipes/{rid}/versions").json()
    assert len(versions) == 4 and versions[0]["version"] == 4 and "restored from v1" in versions[0]["note"]


def test_benchmark_records_running_version_after_sync(client, fake_docker, monkeypatch):
    async def healthy(self, c, recipe):
        return True

    async def fake_run(endpoint, model, prompt, agents, max_tokens, warmup=True, **_):
        return {"agents": agents, "errors": 0, "throughput_tps": 100.0, "avg_tps": 50.0, "ttft_p95": 0.2}, []

    monkeypatch.setattr(executor_mod.LocalExecutor, "_healthy", healthy)
    monkeypatch.setattr(bench, "run_benchmark", fake_run)
    h2 = client.post("/api/hosts", json={"name": "box2", "url": "http://10.0.0.2:8090", "token": "t" * 24}).json()
    orig = client.post("/api/recipes", json=recipe_body(args="--served-model-name qwen --max-model-len 4096")).json()
    copy = client.post(f"/api/recipes/{orig['id']}/copies", json={"host_ids": [h2["id"]]}).json()["created"][0]
    # Pretend the copy is running v1 on host 2 (override host_id to local so fake_docker serves it).
    db = client.app.state.db
    db._execute("UPDATE recipes SET host_id = ? WHERE id = ?", (db.local_host_id(), copy["id"]))
    fake_docker.containers[copy["container_name"]] = {
        "id": "copy1", "state": "running", "status": "Up 1 second", "image": "vllm"}
    # Edit original and sync while copy is running: copy gets v2 saved, but engine still runs v1.
    client.put(f"/api/recipes/{orig['id']}", json=recipe_body(args="--served-model-name qwen --max-model-len 8192"))
    sync = client.post(f"/api/recipes/{orig['id']}/sync").json()
    assert copy["id"] in sync["running"]
    assert len(client.get(f"/api/recipes/{copy['id']}/versions").json()) == 2
    saved = client.post(f"/api/recipes/{copy['id']}/benchmarks", json={"prompt": "hi", "agents": 2}).json()
    assert saved["version"] == 1


def test_benchmark_probes_served_name_from_v1_models(client, fake_docker, monkeypatch):
    from llmdeck.routes import deps as deps_mod

    async def healthy(self, c, recipe):
        return True

    async def fake_probe(endpoint):
        return "qwen4-35b-a3b-nvfp4"

    seen = {}

    async def fake_run(endpoint, model, prompt, agents, max_tokens, warmup=True, **kw):
        seen["model"] = model
        seen["api"] = kw.get("api")
        seen["reasoning_effort"] = kw.get("reasoning_effort")
        return {"agents": agents, "errors": 0, "throughput_tps": 80.0, "avg_tps": 80.0, "ttft_p95": 0.1}, []

    monkeypatch.setattr(executor_mod.LocalExecutor, "_healthy", healthy)
    monkeypatch.setattr(deps_mod, "_probe_served_name", fake_probe)
    monkeypatch.setattr(bench, "run_benchmark", fake_run)
    r = client.post("/api/recipes", json=recipe_body(name="tortoise", args="--max-context 262144")).json()
    fake_docker.containers[r["container_name"]] = {
        "id": "t1", "state": "running", "status": "Up 1 second", "image": "custom"}
    res = client.post(f"/api/recipes/{r['id']}/benchmarks", json={
        "prompt": "hi", "agents": 1, "api": "responses", "reasoning_effort": "off",
    })
    assert res.status_code == 201
    assert seen == {"model": "qwen4-35b-a3b-nvfp4", "api": "responses", "reasoning_effort": "off"}
    assert res.json()["params"]["model"] == "qwen4-35b-a3b-nvfp4"
    assert res.json()["params"]["api"] == "responses"
    assert res.json()["params"]["reasoning_effort"] == "off"
    cmp = bench.compare(
        {"summary": {"throughput_tps": 80.0}, "params": {"prompt": "hi", "agents": 1, "max_tokens": 256, "api": "chat"}},
        {"summary": {"throughput_tps": 90.0}, "params": {"prompt": "hi", "agents": 1, "max_tokens": 256, "api": "responses", "reasoning_effort": "off"}},
    )
    assert any("api differs" in w for w in cmp["warnings"])
    assert any("reasoning effort differs" in w for w in cmp["warnings"])

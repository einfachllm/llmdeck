"""Start / switch with an image the host does not have: pulled first as a background job (manager.pull_first),
visible in the jobs list and the activity log, independent of the browser that asked for it."""

import threading
import time

import pytest
from conftest import recipe_body

IMAGE = "nvcr.io/nvidia/vllm:25.11-py3"


@pytest.fixture
def hub(client):
    m = client.app.state.manager
    m.pull_first = True
    m.transfer_poll = 0.02
    return client


def wait(client, job_id, timeout=5.0):
    deadline = time.time() + timeout
    while not (job := client.get(f"/api/jobs/{job_id}").json())["done"] and time.time() < deadline:
        time.sleep(0.02)
    assert job["done"], job
    return job


def pull_job(client):
    (job,) = [j for j in client.get("/api/jobs").json() if j["kind"] == "pull_start"]
    return job


def events(client):
    return [(e["action"], e["ok"], e["message"]) for e in reversed(client.get("/api/events").json())]


def test_missing_image_is_pulled_first_then_started(hub, fake_docker):
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    res = hub.post(f"/api/recipes/{rid}/start")
    assert res.status_code == 200 and res.json()["message"].startswith(f"Pulling {IMAGE}")
    job = wait(hub, pull_job(hub)["id"])
    (item,) = job["items"]
    assert item["state"] == "ok" and item["recipe_id"] == rid, item
    assert ["pull", IMAGE] in fake_docker.calls
    assert fake_docker.containers[hub.get(f"/api/recipes/{rid}").json()["container_name"]]["state"] == "running"
    log = events(hub)
    assert [a for a, _, _ in log] == ["pull", "pull", "start"]
    assert "not on" in log[0][2] and log[1][2].startswith(f"Pulled {IMAGE}") and all(ok for _, ok, _ in log)


def test_present_image_starts_at_once(hub, fake_docker):
    fake_docker.images.append({"repository": "nvcr.io/nvidia/vllm", "tag": "25.11-py3", "id": "x",
                               "created": "", "size": ""})
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    assert hub.post(f"/api/recipes/{rid}/start").json()["message"].startswith("Started")
    assert not [j for j in hub.get("/api/jobs").json() if j["kind"] == "pull_start"]


def test_failed_pull_is_in_the_activity_log_and_nothing_starts(hub, fake_docker):
    fake_docker.fail_pull = True
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    hub.post(f"/api/recipes/{rid}/start")
    (item,) = wait(hub, pull_job(hub)["id"])["items"]
    assert item["state"] == "failed" and "manifest unknown" in item["message"]
    action, ok, msg = events(hub)[-1]
    assert action == "pull" and not ok and "was not started" in msg and "manifest unknown" in msg
    assert not fake_docker.containers


def test_a_start_that_would_be_refused_does_not_pull(hub, fake_docker):
    rid = hub.post("/api/recipes", json=recipe_body(est_memory_gb=500)).json()["id"]
    res = hub.post(f"/api/recipes/{rid}/start")
    assert res.status_code == 409 and "memory" in res.json()["detail"]
    assert not [c for c in fake_docker.calls if c[0] == "pull"]
    assert not hub.get("/api/jobs").json()


def test_second_start_while_pulling_does_not_pull_twice(hub, fake_docker):
    gate = threading.Event()
    real_pull = fake_docker.pull

    async def slow_pull(image, on_line=None):
        import asyncio
        while not gate.is_set():
            await asyncio.sleep(0.01)
        return await real_pull(image, on_line)

    fake_docker.pull = slow_pull
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    hub.post(f"/api/recipes/{rid}/start")
    again = hub.post(f"/api/recipes/{rid}/start").json()["message"]
    assert again.startswith("Still pulling") and len(hub.get("/api/jobs").json()) == 1
    gate.set()
    assert wait(hub, pull_job(hub)["id"])["items"][0]["state"] == "ok"


def test_switch_keeps_the_running_model_until_the_image_is_there(hub, fake_docker):
    gate = threading.Event()
    real_pull = fake_docker.pull

    async def slow_pull(image, on_line=None):
        import asyncio
        while not gate.is_set():
            await asyncio.sleep(0.01)
        return await real_pull(image, on_line)

    fake_docker.images.append({"repository": "old/image", "tag": "1", "id": "y", "created": "", "size": ""})
    running = hub.post("/api/recipes", json=recipe_body(name="Old", image="old/image:1", host_port=8101,
                                                       container_name="old")).json()["id"]
    assert hub.post(f"/api/recipes/{running}/start").status_code == 200
    fake_docker.pull = slow_pull
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    assert hub.post(f"/api/recipes/{rid}/switch").json()["message"].startswith(f"Pulling {IMAGE}")
    time.sleep(0.2)
    assert fake_docker.containers["old"]["state"] == "running"  # still serving while the image comes
    gate.set()
    (item,) = wait(hub, pull_job(hub)["id"])["items"]
    assert item["state"] == "ok", item
    assert fake_docker.containers["old"]["state"] == "exited"
    assert events(hub)[-1][0] == "switch"


def test_pull_progress_counts_layers():
    from local_llm_manager.transfers import PullLayers
    p = PullLayers()
    assert p.progress("25.11-py3: Pulling from nvidia/vllm") == "25.11-py3: Pulling from nvidia/vllm"
    for line in ("a1b2c3d4e5f6: Pulling fs layer", "0123456789ab: Pulling fs layer", "fedcba987654: Already exists"):
        p.progress(line)
    assert p.progress("a1b2c3d4e5f6: Pull complete") == "2/3 layers done · a1b2c3d4e5f6: Pull complete"


@pytest.fixture
def gate(fake_docker):
    """Hold every pull until gate.set()."""
    import asyncio
    g = threading.Event()
    real_pull = fake_docker.pull

    async def slow_pull(image, on_line=None):
        while not g.is_set():
            await asyncio.sleep(0.01)
        return await real_pull(image, on_line)

    fake_docker.pull = slow_pull
    return g


def test_stop_while_pulling_cancels_the_start(hub, fake_docker, gate):
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    hub.post(f"/api/recipes/{rid}/start")
    res = hub.post(f"/api/recipes/{rid}/stop").json()["message"]
    assert res.startswith("Cancelled the start")
    gate.set()
    (item,) = wait(hub, pull_job(hub)["id"])["items"]
    assert item["state"] == "ok" and item["cancelled"] and "not started" in item["message"]
    assert not fake_docker.containers  # pulled, but not started


def test_start_again_after_a_stop_revives_the_pending_start(hub, fake_docker, gate):
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    hub.post(f"/api/recipes/{rid}/start")
    hub.post(f"/api/recipes/{rid}/stop")
    assert hub.post(f"/api/recipes/{rid}/start").json()["message"].startswith("Still pulling")
    gate.set()
    (item,) = wait(hub, pull_job(hub)["id"])["items"]
    assert item["state"] == "ok" and not item.get("cancelled") and fake_docker.containers


def test_undo_of_a_pulling_switch_cancels_it(hub, fake_docker, gate):
    """Switch to B (image missing), then Undo = switch back to A: B must not take over after its pull."""
    fake_docker.images.append({"repository": "old/image", "tag": "1", "id": "y", "created": "", "size": ""})
    a = hub.post("/api/recipes", json=recipe_body(name="A", image="old/image:1", host_port=8101,
                                                 container_name="a")).json()["id"]
    hub.post(f"/api/recipes/{a}/start")
    b = hub.post("/api/recipes", json=recipe_body(name="B")).json()["id"]
    assert hub.post(f"/api/recipes/{b}/switch").json()["message"].startswith("Pulling")
    hub.post(f"/api/recipes/{a}/switch")  # Undo
    gate.set()
    (item,) = wait(hub, pull_job(hub)["id"])["items"]
    assert item["cancelled"] and fake_docker.containers["a"]["state"] == "running"


def test_switch_keeps_drop_caches_false(hub, fake_docker):
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    m = hub.app.state.manager
    hub.portal.call(lambda: m.switch(rid, "user", drop_caches=False))
    job = wait(hub, pull_job(hub)["id"])
    assert job["spec"]["drop_caches"] is False and fake_docker.dropped == 0


def test_two_starts_at_once_make_one_job(hub, fake_docker, gate):
    import asyncio
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    m = hub.app.state.manager

    async def both():
        return await asyncio.gather(m.start(rid), m.start(rid))

    first, second = hub.portal.call(both)
    assert sorted([first.split()[0], second.split()[0]]) == ["Pulling", "Still"]
    assert len([j for j in m.jobs.values() if j["kind"] == "pull_start"]) == 1
    gate.set()


def test_image_cannot_change_while_it_is_pulled(hub, gate):
    rid = hub.post("/api/recipes", json=recipe_body()).json()["id"]
    hub.post(f"/api/recipes/{rid}/start")
    res = hub.put(f"/api/recipes/{rid}", json=recipe_body(image="other/image:2"))
    assert res.status_code == 409 and "image" in res.json()["detail"]
    assert hub.put(f"/api/recipes/{rid}", json=recipe_body(description="still editable")).status_code == 200
    gate.set()

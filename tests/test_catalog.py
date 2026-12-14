"""The recipe catalog (example recipes in the app) and the weights check Start runs first."""

from llmdeck import catalog


def test_catalog_lists_the_examples_and_adds_one(client):
    entries = client.get("/api/catalog").json()
    names = {e["name"]: e for e in entries}
    assert "qwen3.8-mtp" in names and names["hermes-agent-docker"]["kind"] == "agent"
    assert not any(e["added"] for e in entries)  # the test app starts empty (DGXM_SEED=0)
    file = names["qwen3.8-mtp"]["file"]
    r = client.post(f"/api/catalog/{file}")
    assert r.status_code == 201 and r.json()["name"] == "qwen3.8-mtp"
    assert next(e for e in client.get("/api/catalog").json() if e["file"] == file)["added"]
    assert client.post(f"/api/catalog/{file}").status_code == 409  # already in the library
    assert client.post("/api/catalog/nope.yaml").status_code == 404
    assert client.post("/api/catalog/..%2Fsecrets.yaml").status_code == 404
    assert "Qwen3.8-27B-NVFP4" in [w["name"] for w in client.get("/api/weights?check=false").json()["weights"]]


def test_two_examples_with_one_container_name_both_fit(client):
    files = [e["file"] for e in catalog.entries() if e["name"].startswith("qwen38-flash-next")]
    assert len(files) == 2
    made = [client.post(f"/api/catalog/{f}").json() for f in files]
    assert made[0]["container_name"] != made[1]["container_name"]


def test_weights_check_before_start(client, tmp_path):
    file = next(e["file"] for e in catalog.entries() if e["name"] == "qwen3.8-mtp")
    recipe = client.post(f"/api/catalog/{file}").json()
    [w] = client.get(f"/api/recipes/{recipe['id']}/weights").json()
    assert w["name"] == "Qwen3.8-27B-NVFP4" and w["state"] == "unset" and w["present_on"] == []
    folder = tmp_path / "Qwen3.8-27B-NVFP4"
    client.put(f"/api/weights/{w['weight_id']}/hosts/{recipe['host_id']}", json={"path": str(folder)})
    assert client.get(f"/api/recipes/{recipe['id']}/weights").json()[0]["state"] == "missing"
    folder.mkdir()
    (folder / "config.json").write_text("{}")
    assert client.get(f"/api/recipes/{recipe['id']}/weights").json()[0]["state"] == "present"

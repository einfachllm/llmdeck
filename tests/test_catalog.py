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
    files = [e["file"] for e in catalog.entries()
             if e["name"] in ("qwen38-flash-next-fp4", "qwen38-flash-next-tensorfold")]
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


def test_catalog_populates_weight_sources_and_requires(client):
    entries = {e["name"]: e for e in client.get("/api/catalog").json()}
    assert entries["inkling-2-mini"]["weights_sources"]["Inkling-2-Mini"] == "thinkingmachines/Inkling-2-Mini"
    assert entries["inkling-2-mini"]["requires"]
    client.post(f"/api/catalog/{entries['inkling-2-mini']['file']}")
    weights = {w["name"]: w for w in client.get("/api/weights?check=false").json()["weights"]}
    assert weights["Inkling-2-Mini"]["source"] == "thinkingmachines/Inkling-2-Mini"


def test_preflight_reports_missing_secrets_local_image_and_native_in_docker(client, monkeypatch):
    entries = {e["name"]: e for e in client.get("/api/catalog").json()}
    # 1. Agent recipe missing required env vars in .env
    for k in ("TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USERS", "EINFACHLLM_API_KEY"):
        monkeypatch.delenv(k, raising=False)
    agent = client.post(f"/api/catalog/{entries['hermes-agent-docker']['file']}").json()
    pf_agent = client.get(f"/api/recipes/{agent['id']}/preflight").json()
    assert "TELEGRAM_BOT_TOKEN" in pf_agent["missing_env"]
    assert not pf_agent["native_in_docker"]

    # 2. Local-only Docker image (no registry prefix, not present locally)
    tf = client.post(f"/api/catalog/{entries['qwen38-27b-tensorfold']['file']}").json()
    pf_tf = client.get(f"/api/recipes/{tf['id']}/preflight").json()
    assert pf_tf["local_image_only"] is True

    # 3. Native process recipe when LLMDeck runs inside Docker
    monkeypatch.setattr(catalog, "in_docker", lambda: True)
    tortoise = client.post(f"/api/catalog/{entries['qwen4-35b-a3b-tortoise']['file']}").json()
    pf_native = client.get(f"/api/recipes/{tortoise['id']}/preflight").json()
    assert pf_native["native_in_docker"] is True
    assert pf_native["in_docker"] is True


def test_seed_skips_native_recipes_inside_docker(tmp_path, monkeypatch):
    from llmdeck.db import Database

    monkeypatch.setattr(catalog, "in_docker", lambda: True)
    db = Database(tmp_path / "docker.db")
    catalog.seed(db)
    names = {r["name"] for r in db.list_recipes()}
    assert "qwen3.8-mtp" in names
    assert "qwen4-35b-a3b-tortoise" not in names

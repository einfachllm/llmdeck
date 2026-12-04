import base64

import pytest
from conftest import recipe_body
from fastapi.testclient import TestClient

from local_llm_manager import config
from local_llm_manager.main import create_app

EVIL = {"Origin": "http://evil.example"}


def test_cross_site_posts_are_blocked(client):
    r = client.post("/api/recipes", json=recipe_body()).json()
    for path in (f"/api/recipes/{r['id']}/start", "/api/system/stop-all", "/api/system/free-memory",
                 f"/api/recipes/{r['id']}/duplicate"):
        res = client.post(path, headers={**EVIL, "Content-Type": "application/x-www-form-urlencoded"})
        assert res.status_code == 403, path
    assert client.delete(f"/api/recipes/{r['id']}", headers={"Origin": "null"}).status_code == 403
    assert client.post("/api/system/stop-all", headers={"Origin": "file://", "X-Forwarded-Host": ""}).status_code == 403
    # Without Origin, a fetch metadata header still marks a cross-site request.
    assert client.post("/api/system/stop-all", headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403


def test_same_origin_and_non_browser_clients_still_work(client):
    assert client.post("/api/system/stop-all", headers={"Origin": "http://127.0.0.1"}).status_code == 200
    assert client.post("/api/system/stop-all").status_code == 200  # curl / scripts send no Origin
    assert client.post("/api/system/stop-all", headers={
        "Origin": "https://llm.example.com", "X-Forwarded-Host": "llm.example.com"}).status_code == 200
    assert client.get("/api/recipes", headers=EVIL).status_code == 200  # reads are not blocked by Origin


def test_security_headers(client):
    h = client.get("/api/meta").headers
    assert h["x-frame-options"] == "DENY" and "frame-ancestors 'none'" in h["content-security-policy"]
    assert h["x-content-type-options"] == "nosniff"


def test_without_password_only_ip_or_localhost_hosts(client):
    """DNS rebinding: an attacker's domain pointing at this machine must not reach an unprotected dashboard."""
    for host in ("attacker.example:8090", "spark.attacker.example", "ts.net.attacker.example"):
        assert client.get("/api/meta", headers={"Host": host}).status_code == 403, host
    for host in ("localhost:8090", "192.0.2.20:8090", "[::1]:8090", "127.0.0.1", "100.64.0.7:8090",
                 "spark:8090", "spark.tail1234.ts.net", "mac-studio.local:8090"):
        assert client.get("/api/meta", headers={"Host": host}).status_code == 200, host


@pytest.fixture
def password(monkeypatch):
    monkeypatch.setattr(config, "AUTH_PASSWORD", "s3cret")
    monkeypatch.setattr(config, "AUTH_USER", "admin")


def own_password_chosen(app):
    """The env admin already replaced the DGXM_PASSWORD it started with (see test_auth)."""
    app.state.db._execute("UPDATE users SET must_change_password = 0")


def basic(user, pw):
    return {"Authorization": "Basic " + base64.b64encode(f"{user}:{pw}".encode()).decode()}


def test_basic_auth_with_password(password, fake_docker, tmp_path):
    from local_llm_manager.db import Database
    app = create_app(db=Database(str(tmp_path / "t.db")), docker=fake_docker, run_scheduler=False)
    own_password_chosen(app)
    with TestClient(app, base_url="http://spark.lan:8090") as c:
        assert c.get("/api/meta").status_code == 401
        assert c.get("/api/meta", headers=basic("admin", "wrong")).status_code == 401
        assert c.get("/api/meta", headers=basic("ädmin", "pässword")).status_code == 401  # no crash on non-ASCII
        # With a password, host names are fine (the login protects against rebinding).
        assert c.get("/api/meta", headers=basic("admin", "s3cret")).status_code == 200


@pytest.mark.parametrize("pw,ok", [
    ("change-me", False), ("Password", False), ("admin", False), ("short-pw", False), ("aaaaaaaaaaaaaa", False),
    ("correct-horse-battery", True), ("Xk3_9vQ-2mPz", True), ("my-admin-pass-2026", False),
])
def test_password_policy(pw, ok):
    from local_llm_manager.main import password_problem
    assert (password_problem(pw, "admin") is None) == ok


@pytest.mark.parametrize("mode,setting,value", [
    ("hub", "AUTH_PASSWORD", "change-me"), ("hub", "AUTH_PASSWORD", "too-short"),
    ("agent", "AGENT_TOKEN", "abc123"),
])
def test_weak_secrets_refuse_to_start(monkeypatch, capsys, mode, setting, value):
    from local_llm_manager import main
    monkeypatch.setattr(main.os, "umask", lambda mask: 0)  # keep the test process's umask
    monkeypatch.setattr(config, "MODE", mode)
    monkeypatch.setattr(config, setting, value)
    with pytest.raises(SystemExit) as exc:
        main.run()
    assert exc.value.code == main.EX_CONFIG  # the systemd unit does not restart on this
    assert setting.replace("AUTH_", "DGXM_").replace("AGENT_TOKEN", "DGXM_AGENT_TOKEN") in capsys.readouterr().err


def test_failed_logins_are_throttled(password, fake_docker, tmp_path):
    from local_llm_manager.db import Database
    app = create_app(db=Database(str(tmp_path / "t.db")), docker=fake_docker, run_scheduler=False)
    app.state.login_throttle.max_failures = 3
    own_password_chosen(app)
    with TestClient(app, base_url="http://127.0.0.1") as c:
        assert c.get("/api/meta").status_code == 401  # no credentials yet: not counted
        for _ in range(3):
            assert c.get("/api/meta", headers=basic("admin", "guess")).status_code == 401
        locked = c.get("/api/meta", headers=basic("admin", "s3cret"))
        assert locked.status_code == 429 and int(locked.headers["retry-after"]) > 0
        app.state.login_throttle._failures.clear()  # window over
        assert c.get("/api/meta", headers=basic("admin", "s3cret")).status_code == 200
        # A successful login resets the count.
        for _ in range(2):
            c.get("/api/meta", headers=basic("admin", "guess"))
        assert c.get("/api/meta", headers=basic("admin", "s3cret")).status_code == 200
        assert c.get("/api/meta", headers=basic("admin", "guess")).status_code == 401


def test_health_mute_survives_restart(tmp_path, fake_docker, monkeypatch):
    """A muted finding stays muted across a manager restart - mutes live in the database (DOC-23)."""
    from local_llm_manager import executor as executor_mod
    from local_llm_manager.db import Database
    from local_llm_manager.processes import ProcessRunner

    async def no_local_drop():
        return "not root"

    monkeypatch.setattr(executor_mod, "try_drop_caches_locally", no_local_drop)
    db_path = tmp_path / "m.db"
    app1 = create_app(Database(db_path), fake_docker, run_scheduler=False,
                      procs=ProcessRunner(tmp_path / "p1"))
    with TestClient(app1, base_url="http://127.0.0.1") as c1:
        r = c1.post("/api/health/mute", json={"key": "mem_low:1", "hours": 24})
        assert r.status_code == 200
        until = r.json()["muted_until"]
    app2 = create_app(Database(db_path), fake_docker, run_scheduler=False,
                      procs=ProcessRunner(tmp_path / "p2"))
    with TestClient(app2, base_url="http://127.0.0.1") as c2:
        assert c2.app.state.health.mutes().get("mem_low:1") == until
        assert c2.post("/api/health/unmute", json={"key": "mem_low:1"}).status_code == 204
        assert "mem_low:1" not in c2.app.state.health.mutes()


def test_installer_env_gets_random_secrets(tmp_path):
    import shutil
    from pathlib import Path
    from local_llm_manager import envfile
    env = tmp_path / ".env"
    shutil.copy(Path(__file__).parent.parent / ".env.example", env)
    pw = envfile.fill(env)
    text = env.read_text()
    assert pw and len(pw) >= 20 and f"DGXM_PASSWORD={pw}" in text and "change-me" not in text.split("DGXM_PASSWORD=")[1].split("\n")[0]
    token = text.split("DGXM_AGENT_TOKEN=")[1].split("\n")[0]
    assert len(token) == 64 and oct(env.stat().st_mode & 0o777) == "0o600"
    from local_llm_manager.main import password_problem
    assert password_problem(pw) is None
    assert envfile.fill(env) is None  # running again keeps the password


def test_database_file_is_private(tmp_path):
    from local_llm_manager.db import Database
    Database(str(tmp_path / "sub" / "manager.db"))
    assert oct((tmp_path / "sub" / "manager.db").stat().st_mode & 0o777) == "0o600"


def test_installers_refuse_to_run_under_sudo():
    """The service must run as the invoking user: under sudo it would be installed as root (like the
    uninstallers, which already refuse). A text guard would not catch a removed check, so read them."""
    from pathlib import Path
    root = Path(__file__).resolve().parent.parent
    for name in ("install.sh", "install-macos.sh"):
        text = (root / name).read_text()
        assert 'if [ -n "${SUDO_USER:-}" ]' in text, name
        assert "not with sudo" in text, name


def test_publish_ip_binds_ports_and_native_servers(monkeypatch):
    from local_llm_manager import recipes
    monkeypatch.setattr(config, "PUBLISH_IP", "100.64.0.7")
    docker = recipes.build_run_argv({**recipe_body(command="vllm serve {model} --host {bind_host} --port {port}"),
                                     "container_name": "m"})
    assert "100.64.0.7:8100:8000" in docker and docker[docker.index("--host") + 1] == "0.0.0.0"
    native = recipes.build_process_argv({"runtime": "process", "command": "mlx_lm.server --host {bind_host}",
                                         "model": "m", "host_port": 8080, "container_port": 8080})
    assert native == ["mlx_lm.server", "--host", "100.64.0.7"]
    host_net = recipes.build_run_argv({**recipe_body(command="serve --host {bind_host}", docker_args="--network host"),
                                       "container_name": "m"})
    assert "-p" not in host_net and host_net[host_net.index("--host") + 1] == "100.64.0.7"


def test_tailscale_setting_resolves_or_explains(monkeypatch):
    for name in ("HOST", "PUBLISH_IP", "HEALTH_HOST"):
        monkeypatch.setattr(config, name, getattr(config, name))  # restored after the test
    monkeypatch.setattr(config, "HOST", "tailscale")
    monkeypatch.setattr(config, "PUBLISH_IP", "tailscale")
    monkeypatch.delenv("DGXM_HEALTH_HOST", raising=False)
    real_lookup = config.tailscale_ip
    monkeypatch.setattr(config, "tailscale_ip", lambda: "100.64.0.7")
    config.resolve_network()
    assert config.HOST == config.PUBLISH_IP == config.HEALTH_HOST == "100.64.0.7"

    monkeypatch.setattr(config, "TAILSCALE_CLI", ("no-such-tailscale-binary",))
    with pytest.raises(SystemExit, match="Tailscale"):
        real_lookup()


def test_early_auth_answers_carry_the_security_headers(password, fake_docker, tmp_path):
    from local_llm_manager.db import Database
    app = create_app(db=Database(str(tmp_path / "t.db")), docker=fake_docker, run_scheduler=False)
    with TestClient(app, base_url="http://spark.lan:8090") as c:
        for res in (c.get("/api/meta"),  # 401: the login prompt itself must not be frameable
                    c.post("/api/recipes", json={}, headers={"Origin": "http://evil.example", **basic("admin", "s3cret")})):
            assert res.status_code in (401, 403)
            assert res.headers["X-Frame-Options"] == "DENY" and res.headers["X-Content-Type-Options"] == "nosniff"


@pytest.mark.parametrize("host,port,url", [
    ("0.0.0.0", 8090, "http://127.0.0.1:8090/healthz"),
    ("", 9000, "http://127.0.0.1:9000/healthz"),
    ("100.101.102.103", 8090, "http://100.101.102.103:8090/healthz"),
    ("::", 8090, "http://[::1]:8090/healthz"),
    ("tailscale", 8091, "http://100.64.0.9:8091/healthz"),
])
def test_container_healthcheck_probes_where_the_manager_listens(monkeypatch, host, port, url):
    from local_llm_manager import healthcheck
    monkeypatch.setattr(config, "HOST", host)
    monkeypatch.setattr(config, "PORT", port)
    monkeypatch.setattr(config, "tailscale_ip", lambda: "100.64.0.9")
    assert healthcheck.probe_url() == url

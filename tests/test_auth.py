import base64

import pytest
from conftest import recipe_body
from fastapi.testclient import TestClient

from local_llm_manager import auth, config
from local_llm_manager.db import Database
from local_llm_manager.main import create_app

ADMIN_PW = "admin-pass-Xk3_9vQ"
MEMBER_PW = "member-pass-2mPz7"


def basic(user, pw):
    return {"Authorization": "Basic " + base64.b64encode(f"{user}:{pw}".encode()).decode()}


@pytest.fixture
def app(fake_docker, tmp_path, monkeypatch):
    from local_llm_manager import executor as executor_mod

    async def no_local_drop():
        return "not root"

    # As in conftest's client: no real memory, ports or page-cache drops of the test machine.
    monkeypatch.setattr(executor_mod, "try_drop_caches_locally", no_local_drop)
    monkeypatch.setattr(executor_mod.system, "read_meminfo",
                        lambda: {"total_gb": 128, "available_gb": 100, "used_gb": 28})
    monkeypatch.setattr(executor_mod, "port_in_use", lambda port: False)
    monkeypatch.setattr(config, "AUTH_USER", "admin")
    monkeypatch.setattr(config, "AUTH_PASSWORD", ADMIN_PW)
    return create_app(Database(str(tmp_path / "m.db")), fake_docker, run_scheduler=False)


@pytest.fixture
def c(app):
    with TestClient(app, base_url="http://spark.lan:8090") as client:
        yield client


def own_password_chosen(db, username):
    """As if the user had already replaced the password someone else set (tests that are about other things)."""
    db._execute("UPDATE users SET must_change_password = 0 WHERE username = ?", (username,))


def login(c, user="admin", pw=ADMIN_PW, remember=True, fresh=False):
    if not fresh:
        own_password_chosen(c.app.state.db, user)
    res = c.post("/api/auth/login", json={"username": user, "password": pw, "remember": remember})
    assert res.status_code == 200, res.text
    return res


def test_password_hashes():
    h = auth.hash_password("correct horse")
    assert h.startswith("scrypt$") and "correct horse" not in h
    assert auth.verify_password("correct horse", h) and not auth.verify_password("wrong", h)
    assert not auth.verify_password("x", "garbage") and not auth.verify_password("x", "")


def test_env_password_creates_the_first_admin(c):
    assert [(u["username"], u["role"]) for u in c.app.state.db.list_users()] == [("admin", "admin")]


def test_unauthenticated_browser_is_sent_to_the_login_page(c):
    res = c.get("/", follow_redirects=False)
    assert res.status_code == 303 and res.headers["location"] == "/login"
    assert c.get("/login").status_code == 200 and "login" in c.get("/login").text.lower()
    assert c.get("/static/style.css").status_code == 200  # the login page needs its styles
    api = c.get("/api/recipes")
    # No WWW-Authenticate: it would make the browser show its own login popup instead of the page.
    assert api.status_code == 401 and "www-authenticate" not in api.headers
    assert c.get("/api/auth/me").status_code == 401


def test_login_session_and_logout(c):
    res = login(c)
    cookie = res.headers["set-cookie"]
    assert auth.SESSION_COOKIE in cookie and "HttpOnly" in cookie and "samesite=lax" in cookie.lower()
    assert c.get("/api/auth/me").json() == {"login_required": True, "username": "admin", "role": "admin", "must_change_password": False}
    assert c.get("/api/recipes").status_code == 200
    assert c.get("/login", follow_redirects=False).status_code == 303  # logged in: straight to the dashboard
    # Only a hash of the token is stored.
    token = c.cookies.get(auth.SESSION_COOKIE)
    assert c.app.state.db.session_user(auth.token_hash(token)) and not c.app.state.db.session_user(token)
    assert c.post("/api/auth/logout").status_code == 204
    c.cookies.set(auth.SESSION_COOKIE, token)  # a stolen copy of the cookie no longer works either
    assert c.get("/api/recipes").status_code == 401


def test_wrong_logins_and_throttle(c):
    c.app.state.login_throttle.max_failures = 3
    assert c.post("/api/auth/login", json={"username": "admin", "password": "nope"}).status_code == 401
    assert c.post("/api/auth/login", json={"username": "nobody", "password": "nope"}).status_code == 401
    assert c.get("/api/meta", headers=basic("admin", "nope")).status_code == 401
    assert c.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW}).status_code == 429


def test_basic_auth_still_works_for_scripts(c):
    own_password_chosen(c.app.state.db, "admin")
    res = c.get("/api/recipes", headers=basic("admin", ADMIN_PW))
    assert res.status_code == 200
    bad = c.get("/api/recipes", headers=basic("admin", "wrong"))
    assert bad.status_code == 401 and bad.headers["www-authenticate"].startswith("Basic")
    # A browser with an old saved Basic login gets the login page, never the native popup.
    stale = c.get("/api/recipes", headers={**basic("admin", "old"), "Sec-Fetch-Mode": "cors"})
    assert stale.status_code == 401 and "www-authenticate" not in stale.headers


def test_member_operates_but_cannot_edit(c, fake_docker):
    login(c)
    rid = c.post("/api/recipes", json=recipe_body()).json()["id"]
    res = c.post("/api/users", json={"username": "alice", "password": MEMBER_PW, "role": "member"})
    assert res.status_code == 201 and res.json()["role"] == "member" and "password_hash" not in res.json()
    c.post("/api/auth/logout")

    login(c, "alice", MEMBER_PW)
    assert c.get("/api/recipes").status_code == 200
    assert c.get(f"/api/recipes/{rid}/logs").status_code == 200
    assert c.post(f"/api/recipes/{rid}/start").status_code == 200
    assert c.post(f"/api/recipes/{rid}/stop").status_code == 200
    assert c.post("/api/system/stop-all").status_code == 200
    # Who did it shows in the activity log.
    assert any(e["source"] == "user:alice" for e in c.get("/api/events").json())

    for method, path, body in (
            ("post", "/api/recipes", recipe_body(name="x", container_name="x")),
            ("put", f"/api/recipes/{rid}", recipe_body()),
            ("delete", f"/api/recipes/{rid}", None),
            ("post", "/api/hosts", {"name": "h", "url": "http://h:8090", "token": "t" * 40}),
            ("post", "/api/schedules", {"name": "s", "action": "stop_all", "cron": "0 1 * * *"}),
            ("delete", "/api/events", None),
            ("post", "/api/users", {"username": "bob", "password": MEMBER_PW}),
    ):
        res = getattr(c, method)(path, **({"json": body} if body is not None else {}))
        assert res.status_code == 403, (method, path, res.status_code)
    assert c.get("/api/users").status_code == 403
    # Basic auth carries the same role.
    c.post("/api/auth/logout")
    assert c.delete(f"/api/recipes/{rid}", headers=basic("alice", MEMBER_PW)).status_code == 403  # role, not flag


def test_change_own_password_logs_out_other_sessions(app):
    with TestClient(app, base_url="http://127.0.0.1") as a, TestClient(app, base_url="http://127.0.0.1") as b:
        login(a)
        login(b)
        new = "a-brand-new-password-42"
        assert a.put("/api/auth/password", json={"current_password": "wrong", "new_password": new}).status_code == 403
        assert a.put("/api/auth/password", json={"current_password": ADMIN_PW,
                                                 "new_password": "short"}).status_code == 422
        assert a.put("/api/auth/password", json={"current_password": ADMIN_PW, "new_password": new}).status_code == 204
        assert a.get("/api/recipes").status_code == 200  # this session stays
        assert b.get("/api/recipes").status_code == 401  # the other one is logged out
        assert a.get("/api/meta", headers={**basic("admin", ADMIN_PW)}).status_code == 200  # the cookie wins
        b.cookies.clear()
        assert b.get("/api/meta", headers=basic("admin", ADMIN_PW)).status_code == 401
        assert b.get("/api/meta", headers=basic("admin", new)).status_code == 200


def test_last_admin_and_self_delete_are_refused(c):
    login(c)
    me = c.app.state.db.get_user_login("admin")["id"]
    assert c.put(f"/api/users/{me}", json={"role": "member"}).status_code == 409
    assert c.delete(f"/api/users/{me}").status_code == 409
    c.post("/api/users", json={"username": "bob", "password": MEMBER_PW, "role": "admin"}).json()
    assert c.post("/api/users", json={"username": "BOB", "password": MEMBER_PW}).status_code == 409  # case
    assert c.post("/api/users", json={"username": "x y", "password": MEMBER_PW}).status_code == 422
    assert c.post("/api/users", json={"username": "eve", "password": "weak"}).status_code == 422
    assert c.put(f"/api/users/{me}", json={"role": "member"}).status_code == 200  # bob is an admin now
    assert c.get("/api/users").status_code == 403  # the role change applies at once
    c.post("/api/auth/logout")
    login(c, "bob", MEMBER_PW)
    assert c.delete(f"/api/users/{me}").status_code == 204
    assert [u["username"] for u in c.get("/api/users").json()] == ["bob"]


def test_admin_reset_logs_the_user_out(c):
    login(c)
    uid = c.post("/api/users", json={"username": "alice", "password": MEMBER_PW}).json()["id"]
    with TestClient(c.app, base_url="http://127.0.0.1") as alice:
        login(alice, "alice", MEMBER_PW)
        assert c.put(f"/api/users/{uid}", json={"password": "reset-by-admin-77"}).status_code == 200
        assert alice.get("/api/recipes").status_code == 401


def test_no_users_means_open_dashboard_and_first_user_is_admin(fake_docker, tmp_path, monkeypatch):
    monkeypatch.setattr(config, "AUTH_PASSWORD", "")
    app = create_app(Database(str(tmp_path / "m.db")), fake_docker, run_scheduler=False)
    with TestClient(app, base_url="http://127.0.0.1") as c:
        assert c.get("/api/auth/me").json() == {"login_required": False, "username": None, "role": "admin", "must_change_password": False}
        assert c.get("/login", follow_redirects=False).status_code == 303
        assert c.post("/api/users", json={"username": "alice", "password": MEMBER_PW,
                                          "role": "member"}).status_code == 422
        assert c.post("/api/users", json={"username": "alice", "password": MEMBER_PW,
                                          "role": "admin"}).status_code == 201
        # From now on a login is needed.
        assert c.get("/api/recipes").status_code == 401
        login(c, "alice", MEMBER_PW)
        assert c.get("/api/recipes").status_code == 200


def test_env_password_change_resets_but_dashboard_changes_survive_restarts(fake_docker, tmp_path, monkeypatch):
    path = str(tmp_path / "m.db")
    monkeypatch.setattr(config, "AUTH_USER", "admin")
    monkeypatch.setattr(config, "AUTH_PASSWORD", ADMIN_PW)

    def start():
        return create_app(Database(path), fake_docker, run_scheduler=False)

    db = start().state.db
    uid = db.get_user_login("admin")["id"]
    db.set_user_password(uid, auth.hash_password("changed-in-the-ui-9"))
    db = start().state.db  # same DGXM_PASSWORD: the UI change stays
    assert auth.check_login(db, "admin", "changed-in-the-ui-9")
    monkeypatch.setattr(config, "AUTH_PASSWORD", "new-env-password-31")
    db = start().state.db  # DGXM_PASSWORD changed: reset (the way back in after a lost password)
    assert auth.check_login(db, "admin", "new-env-password-31") and not auth.check_login(db, "admin", "changed-in-the-ui-9")
    db.create_user("bob", auth.hash_password(MEMBER_PW), "admin")
    db.delete_user(uid)
    db = start().state.db  # a deleted env admin stays deleted while DGXM_PASSWORD is unchanged
    assert [u["username"] for u in db.list_users()] == ["bob"]


def test_cross_site_login_is_blocked(c):
    res = c.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW},
                 headers={"Origin": "http://evil.example"})
    assert res.status_code == 403


def test_stay_logged_in_or_only_until_the_browser_closes(c):
    from datetime import datetime
    short = login(c, remember=False).headers["set-cookie"].lower()
    assert "max-age" not in short and "expires" not in short  # a browser-session cookie
    long_ = login(c, remember=True).headers["set-cookie"].lower()
    assert f"max-age={auth.SESSION_DAYS * 86400}" in long_
    ends = sorted(datetime.fromisoformat(r[0]) for r in
                  c.app.state.db._conn.execute("SELECT expires_at FROM sessions").fetchall())
    assert (ends[1] - ends[0]).days >= auth.SESSION_DAYS - 1  # the short one ends after 12 h on the hub too


def test_env_password_must_be_replaced_at_the_first_login(c):
    db = c.app.state.db
    assert db.get_user_login("admin")["must_change_password"]
    res = login(c, fresh=True)
    assert res.json()["must_change_password"] is True
    # Until then only the password change (and who am I / log out) works - in the browser and for scripts.
    assert c.get("/api/recipes").status_code == 403
    assert c.get("/", follow_redirects=False).headers["location"] == "/login"
    assert c.get("/login", follow_redirects=False).status_code == 200  # the page with the change step
    assert c.get("/api/auth/me").json()["must_change_password"] is True
    with TestClient(c.app, base_url="http://127.0.0.1") as script:  # no cookie: Basic auth only
        assert script.get("/api/recipes", headers=basic("admin", ADMIN_PW)).status_code == 403
    assert c.put("/api/auth/password", json={"current_password": ADMIN_PW,
                                             "new_password": ADMIN_PW}).status_code == 422  # same one again
    own = "my-own-secret-Pw-7"
    assert c.put("/api/auth/password", json={"current_password": ADMIN_PW, "new_password": own}).status_code == 204
    assert c.get("/api/recipes").status_code == 200
    assert not db.get_user_login("admin")["must_change_password"]
    # Only the hash of the new password is stored; the one in the env file no longer works.
    stored = db.get_user_login("admin")["password_hash"]
    assert own not in stored and auth.verify_password(own, stored) and not auth.verify_password(ADMIN_PW, stored)
    c.post("/api/auth/logout")
    assert c.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW}).status_code == 401


def test_passwords_set_by_an_admin_must_be_replaced_too(c):
    login(c)
    uid = c.post("/api/users", json={"username": "alice", "password": MEMBER_PW}).json()["id"]
    assert c.get("/api/users").json()[1]["must_change_password"] is True
    with TestClient(c.app, base_url="http://127.0.0.1") as alice:
        assert login(alice, "alice", MEMBER_PW, fresh=True).json()["must_change_password"] is True
        assert alice.get("/api/recipes").status_code == 403
        assert alice.put("/api/auth/password", json={"current_password": MEMBER_PW,
                                                     "new_password": "own-secret-Kq81z"}).status_code == 204
        assert alice.get("/api/recipes").status_code == 200
    # A reset by the admin: once more.
    c.put(f"/api/users/{uid}", json={"password": "temporary-reset-55"})
    assert c.app.state.db.get_user(uid)["must_change_password"] is True
    # The admin's own new password (set in Users) needs no second change.
    me = c.app.state.db.get_user_login("admin")["id"]
    c.put(f"/api/users/{me}", json={"password": "sets-own-pw-Q93x"})
    assert c.app.state.db.get_user(me)["must_change_password"] is False


def test_a_login_checked_before_a_password_change_gets_no_session(c, monkeypatch):
    """CodeRabbit on PR #70: checking a password takes a moment; a change in between must win."""
    db = c.app.state.db
    own_password_chosen(db, "admin")
    real = auth.verify_login

    def change_meanwhile(db_, username, password):
        result = real(db_, username, password)
        db_.update_user(db_.get_user_login("admin")["id"], password_hash=auth.hash_password("rotated-pass-Zq81"))
        return result

    monkeypatch.setattr(auth, "verify_login", change_meanwhile)
    res = c.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PW})
    assert res.status_code == 401 and not c.app.state.db._query("SELECT * FROM sessions")


def test_an_admin_reset_wins_over_a_password_change_in_flight(c, monkeypatch):
    db = c.app.state.db
    login(c)
    real = auth.verify_login
    reset = auth.hash_password("reset-by-admin-Q2")

    def reset_meanwhile(db_, username, password):
        result = real(db_, username, password)
        db_.update_user(db_.get_user_login("admin")["id"], password_hash=reset, must_change=True)
        return result

    monkeypatch.setattr(auth, "verify_login", reset_meanwhile)
    res = c.put("/api/auth/password", json={"current_password": ADMIN_PW, "new_password": "my-own-secret-Pw-7"})
    assert res.status_code == 409
    stored = db.get_user_login("admin")
    assert stored["password_hash"] == reset and stored["must_change_password"]


def test_a_rejected_password_leaves_the_role_alone(c):
    login(c)
    uid = c.post("/api/users", json={"username": "alice", "password": MEMBER_PW}).json()["id"]
    res = c.put(f"/api/users/{uid}", json={"role": "admin", "password": "weak"})
    assert res.status_code == 422 and c.app.state.db.get_user(uid)["role"] == "member"

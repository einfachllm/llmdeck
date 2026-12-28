"""Dashboard users, roles and login sessions.

Two roles:

- **admin**: everything, including users, hosts, recipes, weights, images and schedules.
- **member**: sees everything and operates the models (start, stop, restart, switch, stop all, free
  memory, logs), and changes their own password. Anything that edits stored data is admin-only.

A browser logs in on /login and gets a session cookie; scripts can keep sending HTTP Basic auth with the
same user names and passwords. With no users at all the dashboard is open (and request_guard only accepts
IP addresses and local names). DGXM_USER / DGXM_PASSWORD create the first admin, and changing
DGXM_PASSWORD later resets that user's password on the next start (the way back in after a lost password).
A password someone else set (DGXM_PASSWORD, or an admin for another user) only works once: right after
logging in with it, the user has to choose their own, and only that one's hash is kept in the database.

Sessions are kept apart from how the user proved who they are, so single sign-on can later create a
session for a user the same way the password login does.
"""

import base64
import hashlib
import hmac
import logging
import re
import secrets
import time
from datetime import datetime, timedelta
from typing import Optional

from .db import Database

ROLES = ("admin", "member")
SESSION_COOKIE = "llm_session"
SESSION_DAYS = 30  # "Stay logged in" ticked: the cookie outlives the browser
# Not ticked: the cookie ends with the browser - and at the latest after this, since phones rarely close it.
SHORT_SESSION_HOURS = 12
# last_seen of a session is written at most this often (not on every poll of the dashboard).
SESSION_TOUCH_SECONDS = 300
USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@-]{0,63}$")
# Settings key: a hash of the DGXM_USER / DGXM_PASSWORD pair last applied (see bootstrap()).
ENV_LOGIN_SETTING = "env_login_hash"

# Writes a member may make (method, route path); every GET is allowed except the ones in ADMIN_READS.
MEMBER_WRITES = {
    ("POST", "/api/recipes/{recipe_id}/start"),
    ("POST", "/api/recipes/{recipe_id}/stop"),
    ("POST", "/api/recipes/{recipe_id}/restart"),
    ("POST", "/api/recipes/{recipe_id}/switch"),
    ("POST", "/api/recipes/{recipe_id}/benchmarks"),
    ("POST", "/api/compare/{recipe_id}/load"),
    ("POST", "/api/compare/{recipe_id}/chat"),
    ("POST", "/api/compare/{recipe_id}/agent"),
    ("POST", "/api/comparisons"),
    ("POST", "/api/jobs/restart"),
    ("POST", "/api/system/stop-all"),
    ("POST", "/api/system/free-memory"),
    ("POST", "/api/auth/logout"),
    # The gateway: using a model through /v1 is not editing anything.
    ("POST", "/v1/{path:path}"),
    ("DELETE", "/v1/{path:path}"),
    ("PUT", "/api/auth/password"),
}
ADMIN_READS = ("/api/users",)
# What a user whose password was set by someone else may do before choosing their own.
PASSWORD_CHANGE_PATHS = ("/api/auth/me", "/api/auth/password", "/api/auth/logout", "/login")
USER_KEYS = ("id", "username", "role", "must_change_password")

# scrypt with the parameters OWASP recommends for it (N=2^17 would need >128 MB per hash).
SCRYPT_N, SCRYPT_R, SCRYPT_P = 2 ** 14, 8, 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=32)
    return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, digest = stored.split("$")
        if algo != "scrypt":
            return False
        got = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=int(n), r=int(r), p=int(p),
                             dklen=len(digest) // 2)
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(got.hex(), digest)


# Checked when a user name does not exist, so a wrong name takes as long as a wrong password.
_DUMMY_HASH = hash_password(secrets.token_hex(16))


def username_problem(username: str) -> Optional[str]:
    if not USERNAME_RE.match(username):
        return ("must be 1-64 characters: letters, digits and . _ @ -, starting with a letter or digit")
    return None


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def verify_login(db: Database, username: str, password: str) -> tuple[Optional[dict], str]:
    """(user, the password hash that matched) if the name and password match, else (None, "") - in about the
    same time either way. Pass the hash on to new_session / Database.update_user: they act only while it is
    still the user's password (checking takes a moment, and the password may change meanwhile)."""
    user = db.get_user_login(username) if username else None
    stored = user["password_hash"] if user and user["password_hash"] else _DUMMY_HASH
    ok = verify_password(password, stored)
    if not (ok and user and user["password_hash"]):
        return None, ""
    return {k: user[k] for k in USER_KEYS}, stored


def check_login(db: Database, username: str, password: str) -> Optional[dict]:
    """The user if the name and password match, else None."""
    return verify_login(db, username, password)[0]


def new_session(db: Database, user_id: int, ip: str, remember: bool = True,
                password_hash: Optional[str] = None) -> Optional[str]:
    """Create a login session; returns the token for the cookie (only its hash is stored). With password_hash,
    None when that is no longer the user's password (changed while the login was being checked)."""
    token = secrets.token_urlsafe(32)
    lifetime = timedelta(days=SESSION_DAYS) if remember else timedelta(hours=SHORT_SESSION_HOURS)
    expires = (datetime.now().astimezone() + lifetime).isoformat(timespec="seconds")
    if not db.create_session(token_hash(token), user_id, expires, ip, password_hash):
        return None
    db.record_login(user_id)
    return token


def session_user(db: Database, token: str) -> Optional[dict]:
    """The user of a valid session cookie, or None."""
    if not token:
        return None
    th = token_hash(token)
    user = db.session_user(th)
    if not user:
        return None
    try:
        seen = datetime.fromisoformat(user.pop("session_seen"))
        if (datetime.now().astimezone() - seen).total_seconds() > SESSION_TOUCH_SECONDS:
            db.touch_session(th)
    except (TypeError, ValueError):
        db.touch_session(th)
    return user


class BasicAuthCache:
    """Remembers recently checked Basic-auth headers for a minute, so a script polling the API does not
    pay for a scrypt hash on every request. Cleared whenever a user, role or password changes."""

    TTL = 60.0

    def __init__(self):
        self._ok: dict[str, tuple[float, int]] = {}

    def get(self, header: str) -> Optional[int]:
        hit = self._ok.get(token_hash(header))
        if hit and time.monotonic() - hit[0] < self.TTL:
            return hit[1]
        return None

    def put(self, header: str, user_id: int) -> None:
        if len(self._ok) > 1000:
            self._ok.clear()
        self._ok[token_hash(header)] = (time.monotonic(), user_id)

    def clear(self) -> None:
        self._ok.clear()


def basic_user(db: Database, header: str, cache: BasicAuthCache) -> tuple[Optional[dict], bool]:
    """(user, attempted): the user of an `Authorization: Basic ...` header, and whether there was one."""
    if not header.lower().startswith("basic "):
        return None, False
    if (uid := cache.get(header)) is not None:
        user = db.get_user(uid)
        if user:
            return {k: user[k] for k in USER_KEYS}, True
    try:
        username, _, password = base64.b64decode(header[6:]).decode().partition(":")
    except (ValueError, UnicodeDecodeError):
        return None, True
    user = check_login(db, username, password)
    if user:
        cache.put(header, user["id"])
    return user, True


def allowed(role: str, method: str, route_path: str) -> bool:
    """Whether a role may call this route. Admins may call everything."""
    if role == "admin":
        return True
    if route_path.startswith(ADMIN_READS):
        return False
    if method in ("GET", "HEAD", "OPTIONS"):
        return True
    return (method, route_path) in MEMBER_WRITES


def bootstrap(db: Database, username: str, password: str) -> None:
    """Apply DGXM_USER / DGXM_PASSWORD: create that admin on a database without users, and reset its
    password (and admin role) whenever the pair differs from the one applied last time. An unchanged pair
    leaves the users alone, so passwords changed in the dashboard and deleted users stay that way."""
    if not password:
        if not db.has_users():
            logging.warning("No dashboard users and DGXM_PASSWORD is not set - the dashboard is open to anyone "
                            "who can reach it (only by IP address or local/Tailscale name)")
        return
    if problem := username_problem(username):
        raise SystemExit(f"DGXM_USER {problem}")
    fingerprint = f"{username}\0{password}"
    last = db.get_setting(ENV_LOGIN_SETTING)
    if db.has_users() and last and verify_password(fingerprint, last):
        return
    existing = db.get_user_login(username)
    if existing:
        db.update_user(existing["id"], role="admin", password_hash=hash_password(password), must_change=True)
        if last:  # not on the first start with users: then the pair was simply recorded
            logging.warning("DGXM_PASSWORD changed: reset the password of %s and made it an admin", username)
            db.add_event("config", "user", True, f"Password of {username} reset from DGXM_PASSWORD", target=username)
    else:
        db.create_user(username, hash_password(password), "admin", must_change=True)
        logging.info("Created the dashboard admin %s from DGXM_USER / DGXM_PASSWORD", username)
        db.add_event("config", "user", True, f"Created admin {username} from DGXM_USER / DGXM_PASSWORD",
                     target=username)
    db.set_setting(ENV_LOGIN_SETTING, hash_password(fingerprint))

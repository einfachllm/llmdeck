"""SQLite storage for recipes, schedules and the activity log."""

import hashlib
import json
import os
import re
import socket
import sqlite3
import threading
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, Optional

from . import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS recipes (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT NOT NULL UNIQUE,
    description     TEXT NOT NULL DEFAULT '',
    framework       TEXT NOT NULL,
    image           TEXT NOT NULL,
    model           TEXT NOT NULL DEFAULT '',
    container_name  TEXT NOT NULL UNIQUE,
    host_port       INTEGER NOT NULL,
    container_port  INTEGER NOT NULL,
    command         TEXT NOT NULL DEFAULT '',
    args            TEXT NOT NULL DEFAULT '',
    env             TEXT NOT NULL DEFAULT '',
    volumes         TEXT NOT NULL DEFAULT '',
    docker_args     TEXT NOT NULL DEFAULT '',
    gpus            TEXT NOT NULL DEFAULT 'all',
    health_path     TEXT NOT NULL DEFAULT '/health',
    est_memory_gb   REAL,
    tags            TEXT NOT NULL DEFAULT '',
    color           TEXT NOT NULL DEFAULT '',
    runtime         TEXT NOT NULL DEFAULT 'docker',
    host_id         INTEGER,
    pinned          INTEGER NOT NULL DEFAULT 0,
    kind            TEXT NOT NULL DEFAULT 'model',
    weights_id      INTEGER,
    weights_ids     TEXT NOT NULL DEFAULT '[]',
    copy_of         INTEGER,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    action        TEXT NOT NULL,
    recipe_id     INTEGER REFERENCES recipes(id) ON DELETE CASCADE,
    cron          TEXT,
    run_at        TEXT,
    enabled       INTEGER NOT NULL DEFAULT 1,
    next_run      TEXT,
    last_run      TEXT,
    last_ok       INTEGER,
    last_message  TEXT,
    host_id       INTEGER,
    created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hosts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL UNIQUE,
    url         TEXT NOT NULL DEFAULT '',   -- '' = this machine
    token       TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    ts         TEXT NOT NULL,
    source     TEXT NOT NULL,
    action     TEXT NOT NULL,
    recipe_id  INTEGER,
    target     TEXT,
    ok         INTEGER NOT NULL,
    message    TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS settings (
    key    TEXT PRIMARY KEY,
    value  TEXT NOT NULL
);

-- Model weights registered once, with where they live on each host (Weights tab). A recipe that selects
-- an entry mounts that host's path wherever it writes {weights}, so moving it to another host needs no edits.
CREATE TABLE IF NOT EXISTS weights (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL UNIQUE,
    source      TEXT NOT NULL DEFAULT '',   -- e.g. the Hugging Face repo id, for reference
    created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS weight_locations (
    weight_id  INTEGER NOT NULL REFERENCES weights(id) ON DELETE CASCADE,
    host_id    INTEGER NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    path       TEXT NOT NULL,
    PRIMARY KEY (weight_id, host_id)
);

-- Agents asking to be added (DGXM_HUB_URL on the agent); approved under Hosts by comparing the code.
CREATE TABLE IF NOT EXISTS join_requests (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    url         TEXT NOT NULL,
    token       TEXT NOT NULL UNIQUE,
    code        TEXT NOT NULL,
    info        TEXT NOT NULL DEFAULT '{}',
    ip          TEXT NOT NULL DEFAULT '',
    state       TEXT NOT NULL DEFAULT 'pending',   -- pending | rejected
    created_at  TEXT NOT NULL,
    last_seen   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS start_times (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    recipe_id  INTEGER NOT NULL,
    seconds    REAL NOT NULL,
    source     TEXT NOT NULL DEFAULT '',
    ts         TEXT NOT NULL
);

-- One row per request through the /v1 gateway (usage.py): who asked which model, how fast and how many
-- tokens. Never the prompt or the answer. Pruned with the activity log (DGXM_RETENTION_DAYS).
CREATE TABLE IF NOT EXISTS gateway_requests (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    ts             TEXT NOT NULL,
    client         TEXT NOT NULL DEFAULT 'unknown',
    model          TEXT NOT NULL DEFAULT '',
    recipe_id      INTEGER,
    endpoint       TEXT NOT NULL DEFAULT '',
    status         INTEGER NOT NULL,
    stream         INTEGER NOT NULL DEFAULT 0,
    prompt_tokens  INTEGER,
    output_tokens  INTEGER,
    cached_tokens  INTEGER,
    ttft_ms        INTEGER,
    total_ms       INTEGER,
    estimated      INTEGER NOT NULL DEFAULT 0,
    waited_load    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS gateway_requests_ts ON gateway_requests(ts);

-- Every state of a recipe's settings that changes how it runs (see Database.snapshot_recipe), so a change
-- can be compared, rolled back and tied to the benchmarks measured with it.
CREATE TABLE IF NOT EXISTS recipe_versions (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    recipe_id   INTEGER NOT NULL,
    version     INTEGER NOT NULL,
    snapshot    TEXT NOT NULL,
    hash        TEXT NOT NULL,
    note        TEXT NOT NULL DEFAULT '',
    created_by  TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL,
    UNIQUE (recipe_id, version)
);

-- Saved benchmark runs: what was measured, with which recipe version, on which host.
CREATE TABLE IF NOT EXISTS benchmarks (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    recipe_id   INTEGER NOT NULL,
    recipe_name TEXT NOT NULL,
    version_id  INTEGER,
    version     INTEGER,
    host_name   TEXT NOT NULL DEFAULT '',
    params      TEXT NOT NULL DEFAULT '{}',
    summary     TEXT NOT NULL DEFAULT '{}',
    agents      TEXT NOT NULL DEFAULT '[]',
    note        TEXT NOT NULL DEFAULT '',
    created_by  TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS benchmarks_recipe ON benchmarks (recipe_id, id);

-- Finished comparisons (Compare page): the task, the settings and what came of it for each model.
-- The models' answers are not kept.
CREATE TABLE IF NOT EXISTS comparisons (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task        TEXT NOT NULL DEFAULT '',
    prompt      TEXT NOT NULL DEFAULT '',
    settings    TEXT NOT NULL DEFAULT '{}',
    entries     TEXT NOT NULL DEFAULT '[]',
    created_by  TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL
);

-- Background jobs (pull / download / copy / restart) as JSON, so a hub restart can pick up
-- unfinished ones: the agents keep their transfers running, the hub follows them again.
CREATE TABLE IF NOT EXISTS jobs (
    id       TEXT PRIMARY KEY,
    json     TEXT NOT NULL,
    updated  TEXT NOT NULL
);

-- Dashboard users (auth.py). No users = no login (the dashboard is open, see request_guard).
-- password_hash '' = no local password (reserved for single sign-on users).
CREATE TABLE IF NOT EXISTS users (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash  TEXT NOT NULL DEFAULT '',
    role           TEXT NOT NULL DEFAULT 'member',   -- admin | member
    -- 1 = the password was set by someone else (DGXM_PASSWORD or an admin): choose your own at the next login
    must_change_password  INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL,
    last_login     TEXT
);

-- Login sessions (the dashboard's cookie). Only a SHA-256 of the token is stored.
CREATE TABLE IF NOT EXISTS sessions (
    token_hash  TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  TEXT NOT NULL,
    expires_at  TEXT NOT NULL,
    last_seen   TEXT NOT NULL,
    ip          TEXT NOT NULL DEFAULT ''
);
"""

# Stored in SQLite's user_version pragma so a future migration pass can tell which databases
# already have the current layout. Bump when the schema (not just a column) changes.
SCHEMA_VERSION = 4

RECIPE_FIELDS = (
    "name", "description", "framework", "image", "model", "container_name", "host_port",
    "container_port", "command", "args", "env", "volumes", "docker_args", "gpus",
    "health_path", "est_memory_gb", "tags", "color", "runtime", "host_id", "pinned", "kind",
    "weights_id", "weights_ids",
)

# What a recipe version records: everything that changes how the model runs. Name, description, tags, color
# and pinned are labels - editing them is not a new version.
VERSIONED_FIELDS = tuple(f for f in RECIPE_FIELDS
                         if f not in ("name", "description", "tags", "color", "pinned"))

# Columns added after the first release, created on existing databases at startup.
MIGRATIONS = {
    ("recipes", "tags"): "ALTER TABLE recipes ADD COLUMN tags TEXT NOT NULL DEFAULT ''",
    ("recipes", "color"): "ALTER TABLE recipes ADD COLUMN color TEXT NOT NULL DEFAULT ''",
    ("recipes", "runtime"): "ALTER TABLE recipes ADD COLUMN runtime TEXT NOT NULL DEFAULT 'docker'",
    # NULL = the local host (also for recipes created before hosts existed).
    ("recipes", "host_id"): "ALTER TABLE recipes ADD COLUMN host_id INTEGER",
    # Host for stop_all / free_memory schedules; NULL = all hosts.
    ("schedules", "host_id"): "ALTER TABLE schedules ADD COLUMN host_id INTEGER",
    ("recipes", "pinned"): "ALTER TABLE recipes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
    # "model" (an LLM server) or "agent" (a program using one, e.g. a Hermes gateway).
    ("recipes", "kind"): "ALTER TABLE recipes ADD COLUMN kind TEXT NOT NULL DEFAULT 'model'",
    # Registered weights (Weights tab) whose per-host path fills {weights}; NULL = none.
    ("recipes", "weights_id"): "ALTER TABLE recipes ADD COLUMN weights_id INTEGER",
    # All selected weights, ordered (JSON list of ids): the first fills {weights}, the rest are
    # referenced by name as {weights:Name} - e.g. a model and its drafter as two entries.
    ("recipes", "weights_ids"): "ALTER TABLE recipes ADD COLUMN weights_ids TEXT NOT NULL DEFAULT '[]'",
    # The recipe this one is a copy of on another host ("Copy to hosts"); NULL = an original. Not in
    # RECIPE_FIELDS: editing a copy keeps the link, set_copy_of() changes it.
    ("recipes", "copy_of"): "ALTER TABLE recipes ADD COLUMN copy_of INTEGER",
    ("users", "must_change_password"):
        "ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0",
}

SCHEDULE_FIELDS = ("name", "action", "recipe_id", "cron", "run_at", "enabled", "host_id")


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def normalize_tags(tags: Any) -> list[str]:
    """Trimmed, whitespace-collapsed, de-duplicated (case-insensitively) tags in input order."""
    if isinstance(tags, str):
        tags = tags.split(",")
    out, seen = [], set()
    for t in tags or []:
        t = " ".join(str(t).replace(",", " ").split())[:40]
        if t and t.lower() not in seen:
            seen.add(t.lower())
            out.append(t)
    return out


class WeightExists(Exception):
    """A weights entry for this model - by name or by the folder on a host - is registered already.

    The Weights tab is one row per model, so a second row for the same model or the same folder is a
    mistake rather than a variant: it offers two downloads / copies for one thing on disk.
    """


def norm_weight_path(path: str) -> str:
    """How a weights path is stored: trimmed, no doubled or trailing slashes.

    `~/models/x`, `~/models/x/` and `~/models//x` name one folder, and the path goes straight into a
    docker volume, where the spelling would otherwise differ between hosts.
    """
    return re.sub(r"/{2,}", "/", (path or "").strip()).rstrip("/")


def canon_weight_path(path: str) -> str:
    """How weights paths are compared: expanduser + normpath, so `~/models/x`, `/home/u/models/x`,
    `~/models/./x` and `~/models/x/` are one folder. Stored paths keep their `~` (portable between
    hosts with other user names). Rest limitations: expanduser resolves against THIS machine's home,
    so a remote host whose user has another name cannot be matched `~` vs absolute here; and case is
    kept because Linux filesystems are case-sensitive (a case-insensitive macOS filesystem would
    need a per-host casefold)."""
    p = (path or "").strip()
    return os.path.normpath(os.path.expanduser(p)) if p else ""


# NOT NULL columns with a schema default; a missing or None input value would
# otherwise be inserted as NULL and violate the constraint (create_recipe and
# update_recipe always write the full RECIPE_FIELDS list).
RECIPE_DEFAULTS = {
    "description": "", "framework": "", "image": "", "model": "",
    "command": "", "args": "", "env": "", "volumes": "", "docker_args": "",
    "gpus": "all", "health_path": "/health", "color": "", "runtime": "docker", "pinned": 0, "kind": "model",
}


def weights_ids_of(data: dict[str, Any]) -> list[int]:
    """The ordered weights ids of a recipe input: an explicit `weights_ids` list wins, otherwise the
    single `weights_id` (older callers). A raw DB row stores weights_ids as its JSON string - parse it
    (iterating the string itself would read '[12]' as the ids 1 and 2). De-duplicated, non-positive/
    non-numeric entries dropped, order kept - the first is the primary that fills {weights}, the rest
    are named {weights:Name} references."""
    ids = data.get("weights_ids")
    if isinstance(ids, str):
        try:
            ids = json.loads(ids)
        except json.JSONDecodeError:
            ids = None
    if ids is not None and not isinstance(ids, (list, tuple)):
        ids = None  # not a stored list (e.g. a scalar): treat like a missing weights_ids, use weights_id
    if ids is None:
        ids = [data.get("weights_id")]
    out: list[int] = []
    seen: set[int] = set()
    for x in ids or []:
        try:
            x = int(x)
        except (TypeError, ValueError):
            continue
        if x > 0 and x not in seen:
            seen.add(x)
            out.append(x)
    return out


def _recipe_values(data: dict[str, Any]) -> tuple:
    # Tags are stored as a comma-separated string and exposed as a list.
    def value(field: str) -> Any:
        v = data.get(field)
        if v is None and field in RECIPE_DEFAULTS:
            return RECIPE_DEFAULTS[field]
        return v

    ids = weights_ids_of(data)
    return tuple(
        (1 if value("pinned") else 0) if f == "pinned"
        else ",".join(normalize_tags(value(f))) if f == "tags"
        else json.dumps(ids) if f == "weights_ids"
        else (ids[0] if ids else None) if f == "weights_id"
        else value(f)
        for f in RECIPE_FIELDS
    )


def _recipe_out(row: dict, local_host_id: int) -> dict:
    row["tags"] = normalize_tags(row.get("tags"))
    row["host_id"] = row.get("host_id") or local_host_id
    # weights_ids is authoritative; keep weights_id (the primary) in sync for the many single-weight
    # readers. An old row may only have weights_id set - derive the list from it.
    try:
        ids = [int(x) for x in json.loads(row.get("weights_ids") or "[]")]
    except (TypeError, ValueError, json.JSONDecodeError):
        ids = []
    ids = [x for x in ids if x]
    if not ids and row.get("weights_id"):
        ids = [int(row["weights_id"])]
    row["weights_ids"] = ids
    row["weights_id"] = ids[0] if ids else None
    return row


class LastAdmin(Exception):
    """The change would leave no admin."""


class Database:
    def __init__(self, path: Path | str, retention_days: Optional[int] = None):
        self.path = str(path)
        self.retention_days = config.RETENTION_DAYS if retention_days is None else retention_days
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            # The database holds agent tokens: readable by the owner only.
            Path(self.path).touch(mode=0o600, exist_ok=True)
            os.chmod(self.path, 0o600)
        self._conn = sqlite3.connect(self.path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA foreign_keys = ON")
        if self.path != ":memory:":
            self._conn.execute("PRAGMA journal_mode = WAL")
        self._lock = threading.Lock()
        with self._lock:
            self._conn.executescript(SCHEMA)
            for (table, column), sql in MIGRATIONS.items():
                existing = {r["name"] for r in self._conn.execute(f"PRAGMA table_info({table})")}
                if column not in existing:
                    self._conn.execute(sql)
            # Recipes from before multi-weights only have weights_id: carry it into weights_ids.
            for r in self._conn.execute("SELECT id, weights_id FROM recipes "
                                        "WHERE weights_id IS NOT NULL AND (weights_ids IS NULL OR weights_ids = '[]')"):
                self._conn.execute("UPDATE recipes SET weights_ids = ? WHERE id = ?",
                                   (json.dumps([r["weights_id"]]), r["id"]))
            # One row per model whatever the case: UNIQUE on the column is case-sensitive, so
            # "qwen3.8" could sit next to "Qwen3.8" - and list_weights sorts NOCASE, which puts the
            # two right beside each other. Skipped (with the old rows left alone) when a database
            # already holds such a pair: it must still start, and the API refuses the next one.
            try:
                self._conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS weights_name_ci "
                                   "ON weights(name COLLATE NOCASE)")
            except sqlite3.IntegrityError:
                pass
            # Paths were stored as typed: `~/models/x/` and `~/models/x` are one folder, and so are
            # `~/models//x` and `~/models/x` (one REPLACE pass collapses doubled slashes).
            self._conn.execute("UPDATE weight_locations SET path = RTRIM(TRIM(REPLACE(path, '//', '/')), '/') "
                               "WHERE LENGTH(path) > 1 AND path <> RTRIM(TRIM(REPLACE(path, '//', '/')), '/')")
            if not self._conn.execute("SELECT 1 FROM hosts WHERE url = ''").fetchone():
                self._conn.execute("INSERT INTO hosts (name, url, token, created_at) VALUES (?, '', '', ?)",
                                   (socket.gethostname().split(".")[0] or "local", now_iso()))
            # Record which layout this database has (no-op when it is already current).
            self._conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            self._prune_old_rows()
            self._conn.commit()
        self.backfill_versions()

    def _prune_old_rows(self) -> None:
        """Drop activity-log and start-time rows older than the retention window (0 = keep all).

        Runs on every start-up, so the database stays bounded; it is a cheap index-free scan of
        two tables that only the hub writes.
        """
        if self.retention_days <= 0:
            return
        cutoff = (datetime.now().astimezone() - timedelta(days=self.retention_days)).isoformat(timespec="seconds")
        self._conn.execute("DELETE FROM events WHERE ts < ?", (cutoff,))
        self._conn.execute("DELETE FROM start_times WHERE ts < ?", (cutoff,))
        self._conn.execute("DELETE FROM gateway_requests WHERE ts < ?", (cutoff,))
        self._conn.execute("DELETE FROM sessions WHERE expires_at < ?", (now_iso(),))

    def _query(self, sql: str, params: tuple = ()) -> list[dict]:
        with self._lock:
            return [dict(r) for r in self._conn.execute(sql, params).fetchall()]

    def _execute(self, sql: str, params: tuple = ()) -> int:
        with self._lock:
            cur = self._conn.execute(sql, params)
            self._conn.commit()
            return cur.lastrowid

    # ---- recipes -------------------------------------------------------

    def list_recipes(self) -> list[dict]:
        local = self.local_host_id()
        return [_recipe_out(r, local) for r in self._query("SELECT * FROM recipes ORDER BY name COLLATE NOCASE")]

    def get_recipe(self, recipe_id: int) -> Optional[dict]:
        rows = self._query("SELECT * FROM recipes WHERE id = ?", (recipe_id,))
        return _recipe_out(rows[0], self.local_host_id()) if rows else None

    def _local_host_id_locked(self) -> int:
        return self._conn.execute("SELECT id FROM hosts WHERE url = '' ORDER BY id LIMIT 1").fetchone()["id"]

    def _snapshot_locked(self, recipe_id: int, note: str = "", by: str = "", force: bool = False) -> Optional[int]:
        """Record the recipe's current settings as the next version while self._lock is held."""
        row = self._conn.execute("SELECT * FROM recipes WHERE id = ?", (recipe_id,)).fetchone()
        if not row:
            return None
        recipe = _recipe_out(dict(row), self._local_host_id_locked())
        snap = {f: recipe.get(f) for f in VERSIONED_FIELDS}
        digest = hashlib.sha1(json.dumps(snap, sort_keys=True, default=str).encode()).hexdigest()
        last = self._conn.execute("SELECT version, hash FROM recipe_versions WHERE recipe_id = ? "
                                  "ORDER BY version DESC LIMIT 1", (recipe_id,)).fetchone()
        if not force and last and last["hash"] == digest:
            return None
        number = (last["version"] if last else 0) + 1
        self._conn.execute(
            "INSERT INTO recipe_versions (recipe_id, version, snapshot, hash, note, created_by, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (recipe_id, number, json.dumps(snap, default=str), digest, note[:300], by[:80], now_iso()))
        return number

    def create_recipe(self, data: dict[str, Any], by: str = "") -> int:
        ts = now_iso()
        cols = ", ".join(RECIPE_FIELDS)
        marks = ", ".join("?" for _ in RECIPE_FIELDS)
        with self._lock:
            cur = self._conn.execute(
                f"INSERT INTO recipes ({cols}, created_at, updated_at) VALUES ({marks}, ?, ?)",
                _recipe_values(data) + (ts, ts),
            )
            rid = cur.lastrowid
            self._snapshot_locked(rid, "created", by)
            self._conn.commit()
        return rid

    def update_recipe(self, recipe_id: int, data: dict[str, Any], note: str = "", by: str = "",
                      force_version: bool = False) -> None:
        sets = ", ".join(f"{f} = ?" for f in RECIPE_FIELDS)
        with self._lock:
            self._conn.execute(
                f"UPDATE recipes SET {sets}, updated_at = ? WHERE id = ?",
                _recipe_values(data) + (now_iso(), recipe_id),
            )
            self._snapshot_locked(recipe_id, note, by, force=force_version)
            self._conn.commit()

    # ---- recipe versions -----------------------------------------------

    def snapshot_recipe(self, recipe_id: int, note: str = "", by: str = "", force: bool = False) -> Optional[dict]:
        """Record the recipe's current settings as the next version - unless they are the same as the latest
        version's (a label edit, or a save without changes). Returns the new version, else None."""
        with self._lock:
            number = self._snapshot_locked(recipe_id, note, by, force=force)
            if number is not None:
                self._conn.commit()
        return self.get_version(recipe_id, number) if number is not None else None

    def latest_version(self, recipe_id: int) -> Optional[dict]:
        rows = self._query("SELECT * FROM recipe_versions WHERE recipe_id = ? ORDER BY version DESC LIMIT 1",
                           (recipe_id,))
        return self._version_out(rows[0]) if rows else None

    def set_running_version(self, recipe_id: int, version_id: int) -> None:
        self.set_setting(f"running_version:{recipe_id}", str(version_id))

    def get_running_version(self, recipe_id: int) -> Optional[dict]:
        raw = self.get_setting(f"running_version:{recipe_id}")
        if not raw:
            return None
        try:
            return self.get_version_by_id(int(raw))
        except ValueError:
            return None

    def clear_running_version(self, recipe_id: int) -> None:
        self.clear_setting(f"running_version:{recipe_id}")

    def backfill_versions(self) -> None:
        """Version 1 for recipes that existed before versions did."""
        for r in self._query("SELECT id FROM recipes WHERE id NOT IN (SELECT recipe_id FROM recipe_versions)"):
            self.snapshot_recipe(r["id"], "initial version")

    @staticmethod
    def _version_out(row: dict) -> dict:
        row["snapshot"] = json.loads(row["snapshot"])
        return row

    def list_versions(self, recipe_id: int) -> list[dict]:
        return [self._version_out(r) for r in self._query(
            "SELECT * FROM recipe_versions WHERE recipe_id = ? ORDER BY version DESC", (recipe_id,))]

    def get_version(self, recipe_id: int, version: int) -> Optional[dict]:
        rows = self._query("SELECT * FROM recipe_versions WHERE recipe_id = ? AND version = ?",
                           (recipe_id, version))
        return self._version_out(rows[0]) if rows else None

    def get_version_by_id(self, version_id: int) -> Optional[dict]:
        rows = self._query("SELECT * FROM recipe_versions WHERE id = ?", (version_id,))
        return self._version_out(rows[0]) if rows else None

    def set_version_note(self, recipe_id: int, version: int, note: str) -> None:
        self._execute("UPDATE recipe_versions SET note = ? WHERE recipe_id = ? AND version = ?",
                      (note[:300], recipe_id, version))

    # ---- benchmarks ----------------------------------------------------

    @staticmethod
    def _benchmark_out(row: dict, with_agents: bool = True) -> dict:
        row["params"] = json.loads(row["params"] or "{}")
        row["summary"] = json.loads(row["summary"] or "{}")
        row["agents"] = json.loads(row["agents"] or "[]") if with_agents else []
        return row

    def add_benchmark(self, recipe: dict, version: Optional[dict], host_name: str, params: dict,
                      summary: dict, agents: list, note: str = "", by: str = "") -> int:
        return self._execute(
            "INSERT INTO benchmarks (recipe_id, recipe_name, version_id, version, host_name, params, summary, "
            "agents, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (recipe["id"], recipe["name"], version["id"] if version else None, version["version"] if version else None,
             host_name, json.dumps(params), json.dumps(summary), json.dumps(agents), note[:300], by[:80], now_iso()))

    def list_benchmarks(self, recipe_id: Optional[int] = None, limit: int = 200) -> list[dict]:
        sql = "SELECT * FROM benchmarks" + (" WHERE recipe_id = ?" if recipe_id is not None else "")
        rows = self._query(sql + " ORDER BY id DESC LIMIT ?",
                           ((recipe_id,) if recipe_id is not None else ()) + (limit,))
        return [self._benchmark_out(r, with_agents=False) for r in rows]

    def get_benchmark(self, benchmark_id: int) -> Optional[dict]:
        rows = self._query("SELECT * FROM benchmarks WHERE id = ?", (benchmark_id,))
        return self._benchmark_out(rows[0]) if rows else None

    def set_benchmark_note(self, benchmark_id: int, note: str) -> None:
        self._execute("UPDATE benchmarks SET note = ? WHERE id = ?", (note[:300], benchmark_id))

    def delete_benchmark(self, benchmark_id: int) -> None:
        self._execute("DELETE FROM benchmarks WHERE id = ?", (benchmark_id,))

    # ---- comparisons ---------------------------------------------------

    @staticmethod
    def _comparison_out(row: dict) -> dict:
        return {**row, "settings": json.loads(row["settings"]), "entries": json.loads(row["entries"])}

    def add_comparison(self, task: str, prompt: str, settings: dict, entries: list, by: str = "") -> int:
        return self._execute(
            "INSERT INTO comparisons (task, prompt, settings, entries, created_by, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (task, prompt, json.dumps(settings), json.dumps(entries), by[:80], now_iso()))

    def list_comparisons(self, limit: int = 100) -> list[dict]:
        rows = self._query("SELECT * FROM comparisons ORDER BY id DESC LIMIT ?", (limit,))
        return [self._comparison_out(r) for r in rows]

    def get_comparison(self, comparison_id: int) -> Optional[dict]:
        rows = self._query("SELECT * FROM comparisons WHERE id = ?", (comparison_id,))
        return self._comparison_out(rows[0]) if rows else None

    def delete_comparison(self, comparison_id: int) -> None:
        self._execute("DELETE FROM comparisons WHERE id = ?", (comparison_id,))

    def delete_recipe(self, recipe_id: int) -> None:
        self._execute("DELETE FROM recipe_versions WHERE recipe_id = ?", (recipe_id,))
        self._execute("DELETE FROM benchmarks WHERE recipe_id = ?", (recipe_id,))
        self._execute("DELETE FROM recipes WHERE id = ?", (recipe_id,))
        # Copies of a deleted original become originals of their own.
        self._execute("UPDATE recipes SET copy_of = NULL WHERE copy_of = ?", (recipe_id,))
        self.clear_pending_start(recipe_id)  # a start measurement of the deleted recipe is moot

    def set_copy_of(self, recipe_id: int, original_id: Optional[int]) -> None:
        self._execute("UPDATE recipes SET copy_of = ? WHERE id = ?", (original_id, recipe_id))

    # ---- schedules -----------------------------------------------------

    def list_schedules(self) -> list[dict]:
        return self._query("SELECT * FROM schedules ORDER BY id")

    def get_schedule(self, schedule_id: int) -> Optional[dict]:
        rows = self._query("SELECT * FROM schedules WHERE id = ?", (schedule_id,))
        return rows[0] if rows else None

    def create_schedule(self, data: dict[str, Any], next_run: Optional[str]) -> int:
        cols = ", ".join(SCHEDULE_FIELDS)
        marks = ", ".join("?" for _ in SCHEDULE_FIELDS)
        return self._execute(
            f"INSERT INTO schedules ({cols}, next_run, created_at) VALUES ({marks}, ?, ?)",
            tuple(data.get(f) for f in SCHEDULE_FIELDS) + (next_run, now_iso()),
        )

    def update_schedule(self, schedule_id: int, data: dict[str, Any], next_run: Optional[str]) -> None:
        sets = ", ".join(f"{f} = ?" for f in SCHEDULE_FIELDS)
        self._execute(
            f"UPDATE schedules SET {sets}, next_run = ? WHERE id = ?",
            tuple(data.get(f) for f in SCHEDULE_FIELDS) + (next_run, schedule_id),
        )

    def set_schedule_next_run(self, schedule_id: int, next_run: Optional[str], enabled: bool) -> None:
        self._execute(
            "UPDATE schedules SET next_run = ?, enabled = ? WHERE id = ?",
            (next_run, int(enabled), schedule_id),
        )

    def record_schedule_run(self, schedule_id: int, ok: bool, message: str) -> None:
        self._execute(
            "UPDATE schedules SET last_run = ?, last_ok = ?, last_message = ? WHERE id = ?",
            (now_iso(), int(ok), message, schedule_id),
        )

    def delete_schedule(self, schedule_id: int) -> None:
        self._execute("DELETE FROM schedules WHERE id = ?", (schedule_id,))

    # ---- settings ------------------------------------------------------

    def get_setting(self, key: str, default: Optional[str] = None) -> Optional[str]:
        rows = self._query("SELECT value FROM settings WHERE key = ?", (key,))
        return rows[0]["value"] if rows else default

    def set_setting(self, key: str, value: str) -> None:
        self._execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, str(value)),
        )

    def clear_setting(self, key: str) -> None:
        self._execute("DELETE FROM settings WHERE key = ?", (key,))

    # ---- start-time tracking -------------------------------------------

    def set_pending_start(self, recipe_id: int, ts: str, source: str) -> None:
        self.set_setting(f"pending_start:{recipe_id}", f"{ts}|{source}")

    def clear_pending_start(self, recipe_id: int) -> None:
        self.clear_setting(f"pending_start:{recipe_id}")

    def pending_starts(self) -> dict[int, tuple[str, str]]:
        """recipe id -> (start timestamp, source) for starts waiting to become ready."""
        out: dict[int, tuple[str, str]] = {}
        for r in self._query("SELECT key, value FROM settings WHERE key LIKE 'pending_start:%'"):
            _, _, rid = r["key"].partition(":")
            ts, _, source = r["value"].partition("|")
            out[int(rid)] = (ts, source)
        return out

    def add_start_time(self, recipe_id: int, seconds: float, source: str) -> None:
        self._execute(
            "INSERT INTO start_times (recipe_id, seconds, source, ts) VALUES (?, ?, ?, ?)",
            (recipe_id, round(seconds, 1), source, now_iso()),
        )

    # ---- gateway usage (usage.py) ------------------------------------------

    GATEWAY_REQUEST_FIELDS = ("client", "model", "recipe_id", "endpoint", "status", "stream", "prompt_tokens",
                              "output_tokens", "cached_tokens", "ttft_ms", "total_ms", "estimated", "waited_load")

    def add_gateway_request(self, row: dict[str, Any], ts: Optional[str] = None) -> int:
        fields = self.GATEWAY_REQUEST_FIELDS
        values = [row.get(f) for f in fields]
        for i, f in enumerate(fields):
            if f in ("stream", "estimated", "waited_load"):
                values[i] = int(bool(values[i]))
        return self._execute(
            f"INSERT INTO gateway_requests (ts, {', '.join(fields)}) VALUES (?{', ?' * len(fields)})",
            (ts or now_iso(), *values))

    def list_gateway_requests(self, since: str, until: Optional[str] = None) -> list[dict]:
        if until:
            return self._query("SELECT * FROM gateway_requests WHERE ts >= ? AND ts < ? ORDER BY ts", (since, until))
        return self._query("SELECT * FROM gateway_requests WHERE ts >= ? ORDER BY ts", (since,))

    def recent_gateway_requests(self, limit: int = 20) -> list[dict]:
        return self._query("SELECT * FROM gateway_requests ORDER BY id DESC LIMIT ?", (limit,))

    def list_start_times(self, limit: int = 200) -> list[dict]:
        return self._query("SELECT recipe_id, seconds, source, ts FROM start_times ORDER BY id DESC LIMIT ?", (limit,))

    # ---- hosts ---------------------------------------------------------

    def list_hosts(self) -> list[dict]:
        # Local machine first, then by name.
        return self._query("SELECT * FROM hosts ORDER BY url != '', name COLLATE NOCASE")

    def get_host(self, host_id: int) -> Optional[dict]:
        rows = self._query("SELECT * FROM hosts WHERE id = ?", (host_id,))
        return rows[0] if rows else None

    def local_host_id(self) -> int:
        return self._query("SELECT id FROM hosts WHERE url = '' ORDER BY id LIMIT 1")[0]["id"]

    # ---- join requests -------------------------------------------------

    def list_join_requests(self) -> list[dict]:
        rows = self._query("SELECT * FROM join_requests ORDER BY created_at")
        for r in rows:
            r["info"] = json.loads(r["info"] or "{}")
        return rows

    def get_join_request(self, request_id: int) -> Optional[dict]:
        return next((r for r in self.list_join_requests() if r["id"] == request_id), None)

    def upsert_join_request(self, name: str, url: str, token: str, code: str, info: dict, ip: str) -> dict:
        """A new request, or the same agent (same token) announcing itself again."""
        ts = now_iso()
        self._execute(
            "INSERT INTO join_requests (name, url, token, code, info, ip, created_at, last_seen) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET name = excluded.name, "
            "url = excluded.url, info = excluded.info, ip = excluded.ip, last_seen = excluded.last_seen",
            (name, url, token, code, json.dumps(info), ip, ts, ts))
        return next(r for r in self.list_join_requests() if r["token"] == token)

    def set_join_request_state(self, request_id: int, state: str) -> None:
        self._execute("UPDATE join_requests SET state = ?, last_seen = ? WHERE id = ?", (state, now_iso(), request_id))

    def delete_join_request(self, request_id: int) -> None:
        self._execute("DELETE FROM join_requests WHERE id = ?", (request_id,))

    def expire_join_requests(self, pending_before: str, rejected_before: str) -> None:
        self._execute("DELETE FROM join_requests WHERE (state = 'pending' AND last_seen < ?) "
                      "OR (state = 'rejected' AND last_seen < ?)", (pending_before, rejected_before))

    def create_host(self, name: str, url: str, token: str) -> int:
        return self._execute("INSERT INTO hosts (name, url, token, created_at) VALUES (?, ?, ?, ?)",
                             (name, url, token, now_iso()))

    def update_host(self, host_id: int, name: str, url: str, token: str) -> None:
        self._execute("UPDATE hosts SET name = ?, url = ?, token = ? WHERE id = ?", (name, url, token, host_id))

    def delete_host(self, host_id: int) -> None:
        self._execute("DELETE FROM hosts WHERE id = ?", (host_id,))

    def count_host_recipes(self, host_id: int) -> int:
        local = host_id == self.local_host_id()
        sql = "SELECT COUNT(*) AS n FROM recipes WHERE host_id = ?" + (" OR host_id IS NULL" if local else "")
        return self._query(sql, (host_id,))[0]["n"]

    # ---- weights -------------------------------------------------------

    def list_weights(self) -> list[dict]:
        """Every registered weights entry with `locations` {host_id: path} and the ids of the recipes using it."""
        weights = self._query("SELECT * FROM weights ORDER BY name COLLATE NOCASE")
        locs = self._query("SELECT * FROM weight_locations")
        users = self._query("SELECT id, weights_id, weights_ids FROM recipes")
        for w in weights:
            w["locations"] = {l["host_id"]: l["path"] for l in locs if l["weight_id"] == w["id"]}
            w["recipe_ids"] = [r["id"] for r in users if w["id"] in weights_ids_of(r)]
        return weights

    def get_weight(self, weight_id: int) -> Optional[dict]:
        return next((w for w in self.list_weights() if w["id"] == weight_id), None)

    def weight_path(self, weight_id: Optional[int], host_id: int) -> Optional[str]:
        if not weight_id:
            return None
        rows = self._query("SELECT path FROM weight_locations WHERE weight_id = ? AND host_id = ?", (weight_id, host_id))
        return rows[0]["path"] if rows else None

    def _require_free_name(self, name: str, skip_id: Optional[int] = None) -> None:
        """No second row for a model that is registered already, whatever the case."""
        wanted = name.strip().casefold()
        for w in self._query("SELECT id, name FROM weights"):
            if w["id"] != skip_id and w["name"].strip().casefold() == wanted:
                raise WeightExists(f"Weights named '{w['name']}' already exist")

    def _require_free_paths(self, locations: dict[int, str], skip_id: Optional[int] = None) -> None:
        """No second row pointing at a folder that another entry already has on that host."""
        taken = {(l["host_id"], canon_weight_path(l["path"])): l["weight_id"]
                 for l in self._query("SELECT weight_id, host_id, path FROM weight_locations")
                 if l["weight_id"] != skip_id and canon_weight_path(l["path"])}
        if not taken:
            return
        names = {w["id"]: w["name"] for w in self._query("SELECT id, name FROM weights")}
        for host_id, path in locations.items():
            key = (host_id, canon_weight_path(path))
            if key[1] and key in taken:
                raise WeightExists(f"'{key[1]}' is already registered on this host as "
                                   f"'{names.get(taken[key], '?')}': one folder is one row - pick that "
                                   "entry, or keep this model in a folder of its own")

    def _set_locations(self, weight_id: int, locations: dict[int, str]) -> None:
        # Caller holds the lock. An empty path removes the host's entry.
        self._conn.execute("DELETE FROM weight_locations WHERE weight_id = ?", (weight_id,))
        for host_id, path in locations.items():
            if path.strip():
                self._conn.execute("INSERT INTO weight_locations (weight_id, host_id, path) VALUES (?, ?, ?)",
                                   (weight_id, host_id, norm_weight_path(path)))

    def create_weight(self, name: str, source: str, locations: dict[int, str]) -> int:
        self._require_free_name(name)
        self._require_free_paths(locations)
        with self._lock:
            wid = self._conn.execute("INSERT INTO weights (name, source, created_at) VALUES (?, ?, ?)",
                                     (name.strip(), source, now_iso())).lastrowid
            self._set_locations(wid, locations)
            self._conn.commit()
            return wid

    def set_weight_source(self, weight_id: int, source: str) -> None:
        """Remember where an entry comes from (its Hugging Face repo id), e.g. after downloading it."""
        self._execute("UPDATE weights SET source = ? WHERE id = ?", (source, weight_id))

    def update_weight(self, weight_id: int, name: str, source: str, locations: dict[int, str]) -> None:
        self._require_free_name(name, skip_id=weight_id)
        self._require_free_paths(locations, skip_id=weight_id)
        with self._lock:
            self._conn.execute("UPDATE weights SET name = ?, source = ? WHERE id = ?",
                               (name.strip(), source, weight_id))
            self._set_locations(weight_id, locations)
            self._conn.commit()

    def set_weight_location(self, weight_id: int, host_id: int, path: str) -> None:
        self._require_free_paths({host_id: path}, skip_id=weight_id)
        if path.strip():
            self._execute("INSERT INTO weight_locations (weight_id, host_id, path) VALUES (?, ?, ?) "
                          "ON CONFLICT(weight_id, host_id) DO UPDATE SET path = excluded.path",
                          (weight_id, host_id, norm_weight_path(path)))
        else:
            self._execute("DELETE FROM weight_locations WHERE weight_id = ? AND host_id = ?", (weight_id, host_id))

    def delete_weight(self, weight_id: int) -> None:
        self._execute("DELETE FROM weights WHERE id = ?", (weight_id,))

    # ---- background jobs ----------------------------------------------

    def save_job(self, job: dict) -> None:
        """Persist a job (created, on item state transitions, finished) - not on progress ticks."""
        self._execute(
            "INSERT INTO jobs (id, json, updated) VALUES (?, ?, ?) "
            "ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated = excluded.updated",
            (job["id"], json.dumps(job), now_iso()))

    def load_jobs(self) -> list[dict]:
        return [json.loads(r["json"]) for r in self._query("SELECT json FROM jobs ORDER BY updated")]

    def delete_job(self, job_id: str) -> None:
        self._execute("DELETE FROM jobs WHERE id = ?", (job_id,))

    # ---- users and login sessions -----------------------------------------

    USER_COLUMNS = "id, username, role, must_change_password, created_at, last_login"

    def has_users(self) -> bool:
        return bool(self._query("SELECT 1 FROM users LIMIT 1"))

    @staticmethod
    def _user_out(row: dict) -> dict:
        row["must_change_password"] = bool(row["must_change_password"])
        return row

    def list_users(self) -> list[dict]:
        """All users, without password hashes."""
        return [self._user_out(r) for r in
                self._query(f"SELECT {self.USER_COLUMNS} FROM users ORDER BY username COLLATE NOCASE")]

    def get_user(self, user_id: int) -> Optional[dict]:
        rows = self._query(f"SELECT {self.USER_COLUMNS} FROM users WHERE id = ?", (user_id,))
        return self._user_out(rows[0]) if rows else None

    def get_user_login(self, username: str) -> Optional[dict]:
        """The user with this name (any case), including the password hash - for checking a login only."""
        rows = self._query(f"SELECT {self.USER_COLUMNS}, password_hash FROM users WHERE username = ?", (username,))
        return self._user_out(rows[0]) if rows else None

    def count_admins(self) -> int:
        return self._query("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'")[0]["n"]

    def create_user(self, username: str, password_hash: str, role: str, must_change: bool = False) -> int:
        return self._execute("INSERT INTO users (username, password_hash, role, must_change_password, created_at) "
                             "VALUES (?, ?, ?, ?, ?)", (username, password_hash, role, int(must_change), now_iso()))

    def set_user_role(self, user_id: int, role: str) -> None:
        self._execute("UPDATE users SET role = ? WHERE id = ?", (role, user_id))

    def set_user_password(self, user_id: int, password_hash: str, must_change: bool = False) -> None:
        """New password; must_change = set by someone else, so the user picks their own at the next login."""
        self._execute("UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?",
                      (password_hash, int(must_change), user_id))

    def record_login(self, user_id: int) -> None:
        self._execute("UPDATE users SET last_login = ? WHERE id = ?", (now_iso(), user_id))

    def update_user(self, user_id: int, role: Optional[str] = None, password_hash: Optional[str] = None,
                    must_change: bool = False, expected_hash: Optional[str] = None, keep_session: str = "") -> bool:
        """Change role and/or password in one transaction. A new password also logs the user out everywhere
        except the session whose token hash is `keep_session`, so a crash cannot leave old sessions behind.

        expected_hash: change only if the stored password hash is still this one (the password was verified a
        moment ago; an admin's reset in between wins). Returns False, changing nothing, if not (or no such
        user). Raises LastAdmin, changing nothing, when the last admin would lose the role."""
        with self._lock:
            conn = self._conn
            try:
                row = conn.execute("SELECT role, password_hash FROM users WHERE id = ?", (user_id,)).fetchone()
                if not row or (expected_hash is not None and row["password_hash"] != expected_hash):
                    return False
                if role and role != row["role"]:
                    if row["role"] == "admin" and \
                            conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin'").fetchone()[0] <= 1:
                        raise LastAdmin()
                    conn.execute("UPDATE users SET role = ? WHERE id = ?", (role, user_id))
                if password_hash is not None:
                    conn.execute("UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?",
                                 (password_hash, int(must_change), user_id))
                    conn.execute("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?", (user_id, keep_session))
                conn.commit()
                return True
            except BaseException:
                conn.rollback()
                raise

    def delete_user(self, user_id: int) -> None:
        """Delete a user (their sessions go with it). Raises LastAdmin for the last admin."""
        with self._lock:
            row = self._conn.execute("SELECT role FROM users WHERE id = ?", (user_id,)).fetchone()
            if row and row["role"] == "admin" and \
                    self._conn.execute("SELECT COUNT(*) FROM users WHERE role = 'admin'").fetchone()[0] <= 1:
                raise LastAdmin()
            self._conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
            self._conn.commit()

    def create_session(self, token_hash: str, user_id: int, expires_at: str, ip: str,
                       password_hash: Optional[str] = None) -> bool:
        """A login session. With password_hash: only while the user's password is still that one (checked
        and inserted in one statement), so a login verified just before a password change gets no session."""
        ts = now_iso()
        with self._lock:
            cur = self._conn.execute(
                "INSERT INTO sessions (token_hash, user_id, created_at, expires_at, last_seen, ip) "
                "SELECT ?, id, ?, ?, ?, ? FROM users WHERE id = ? AND (? IS NULL OR password_hash = ?)",
                (token_hash, ts, expires_at, ts, ip, user_id, password_hash, password_hash))
            self._conn.commit()
            return cur.rowcount == 1

    def session_user(self, token_hash: str) -> Optional[dict]:
        """The user of an unexpired session, with the session's last_seen; None if unknown or expired."""
        rows = self._query(
            "SELECT u.id, u.username, u.role, u.must_change_password, s.last_seen AS session_seen FROM sessions s "
            "JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?", (token_hash, now_iso()))
        return self._user_out(rows[0]) if rows else None

    def touch_session(self, token_hash: str) -> None:
        self._execute("UPDATE sessions SET last_seen = ? WHERE token_hash = ?", (now_iso(), token_hash))

    def delete_session(self, token_hash: str) -> None:
        self._execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash,))

    def delete_user_sessions(self, user_id: int, keep: str = "") -> None:
        """Log a user out everywhere, except the session with token hash `keep` (the one in use)."""
        self._execute("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?", (user_id, keep))

    # ---- events --------------------------------------------------------

    def add_event(self, source: str, action: str, ok: bool, message: str = "",
                  recipe_id: Optional[int] = None, target: Optional[str] = None) -> None:
        self._execute(
            "INSERT INTO events (ts, source, action, recipe_id, target, ok, message) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (now_iso(), source, action, recipe_id, target, int(ok), message),
        )

    def list_events(self, limit: int = 200, source: Optional[str] = None) -> list[dict]:
        if source:
            return self._query("SELECT * FROM events WHERE source = ? ORDER BY id DESC LIMIT ?", (source, limit))
        return self._query("SELECT * FROM events ORDER BY id DESC LIMIT ?", (limit,))

    def last_start_source(self, recipe_id: int) -> Optional[str]:
        """Source of the latest successful start / switch / restart of a recipe ("gateway", "user:...", ...)."""
        rows = self._query("SELECT source FROM events WHERE recipe_id = ? AND ok = 1 "
                           "AND action IN ('start', 'switch', 'restart') ORDER BY id DESC LIMIT 1", (recipe_id,))
        return rows[0]["source"] if rows else None

    def clear_events(self) -> None:
        self._execute("DELETE FROM events")

    # ---- self-monitoring ------------------------------------------------

    def ping(self) -> bool:
        """True if the database answers a trivial query (for the /healthz endpoint)."""
        try:
            self._query("SELECT 1")
            return True
        except sqlite3.Error:
            return False

    def counts(self) -> dict[str, int]:
        """How many recipes / hosts / schedules are stored (for the /metrics endpoint)."""
        out = {table: self._query(f"SELECT COUNT(*) AS n FROM {table}")[0]["n"]
               for table in ("recipes", "hosts", "schedules")}
        out["schedules_enabled"] = self._query("SELECT COUNT(*) AS n FROM schedules WHERE enabled = 1")[0]["n"]
        return out

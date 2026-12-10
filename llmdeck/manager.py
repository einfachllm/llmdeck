"""Model lifecycle across hosts: start / stop / restart / switch recipes, with status and health.

The Manager owns the rules (port conflicts, memory check, what "switch" stops, the activity log);
executors (executor.py) do the actual work on this machine or on a remote agent.
"""

import asyncio
import logging
import os
import secrets
import time
from collections import Counter
from datetime import datetime, timezone
from typing import Any, AsyncIterator, Optional

import httpx

from .db import Database, canon_weight_path, weights_ids_of
from .docker import Docker, split_image
from .executor import (RUNNING_STATES, transport_of, ActionError, LocalExecutor, RemoteExecutor, agent_payload_recipe,
                       resolve_model_target, _volume_host_paths)
from .processes import ProcessRunner
from .recipes import (UnknownPlaceholderError, check_placeholders, fill_weights, model_mount,
                      is_weights_ref, use_weights_mount, uses_weights, weights_refs)

log = logging.getLogger(__name__)

__all__ = ["ActionError", "Manager"]


class Manager:
    PULL_FIRST = True  # default of .pull_first (see __init__)

    def __init__(self, db: Database, docker: Optional[Docker] = None, procs: Optional[ProcessRunner] = None,
                 remote_transport: Optional[httpx.AsyncBaseTransport] = None):
        self.db = db
        self.local = LocalExecutor(docker, procs)
        # Only for tests: route remote calls to an in-process agent app.
        self.remote_transport = remote_transport
        # One lock per host: actions on the same machine (scheduler, UI, bulk jobs) run one after another,
        # while a slow start on one host (e.g. pulling an image) does not hold up the others.
        self._host_locks: dict[int, asyncio.Lock] = {}
        # Background jobs (e.g. restarting the copies of a recipe on several hosts), newest last.
        self.jobs: dict[str, dict[str, Any]] = {}
        self._tasks: set[asyncio.Task] = set()
        self.local.transfers.transport = remote_transport  # copies from other machines (tests: in-process)
        # Seconds between asking a host how its pull / download is going.
        self.transfer_poll = 3.0
        # A transfer whose progress does not change for this long is considered stuck.
        self.transfer_stall = 1800.0
        # Start / switch with an image the host does not have: pull it first as a background job (with
        # progress, in the activity log, independent of the browser), then start. Off = the old way, where
        # `docker run` pulls inside the start request (tests whose fake Docker has no image list).
        self.pull_first = self.PULL_FIRST
        # Starts / switches still checking whether to pull first (recipe id -> markers): a stop meanwhile
        # cancels them too, before their pull job exists.
        self._preparing: dict[int, list[dict[str, Any]]] = {}
        # Self-metrics: (action, ok/error) -> how many times since the manager started.
        self.actions: Counter = Counter()

    # ---- hosts ---------------------------------------------------------

    def executor_for(self, host_id: int) -> LocalExecutor | RemoteExecutor:
        host = self.db.get_host(host_id)
        if host is None:
            raise ActionError(f"Host #{host_id} does not exist", 404)
        if not host["url"]:
            return self.local
        return RemoteExecutor(host, self.remote_transport)

    def _executor(self, recipe: dict) -> LocalExecutor | RemoteExecutor:
        return self.executor_for(recipe["host_id"])

    async def host_overview(self) -> list[dict[str, Any]]:
        """Every host with online state, platform info and memory/GPU readings (never the token)."""

        async def one(host: dict) -> dict[str, Any]:
            out = {"id": host["id"], "name": host["name"], "url": host["url"], "is_local": not host["url"],
                   "has_token": bool(host["token"]), "online": False, "info": None, "system": None, "error": None,
                   "transport": await asyncio.to_thread(transport_of, host["url"])}
            try:
                ex = self.executor_for(host["id"])
                out["info"], out["system"] = await asyncio.gather(ex.info(), ex.system())
                out["online"] = True
            except ActionError as e:
                out["error"] = e.message
            return out

        return list(await asyncio.gather(*(one(h) for h in self.db.list_hosts())))

    async def images_overview(self) -> dict[str, Any]:
        """Docker images used by recipes: which recipes use each, whether each of their hosts has it locally
        (age, size), and other local tags of the same repository there - e.g. a newer nightly to switch to."""
        recipes = [r for r in self.db.list_recipes() if r.get("runtime", "docker") == "docker" and r.get("image")]

        async def fetch(host: dict) -> tuple[int, Optional[list[dict]], Optional[str]]:
            try:
                return host["id"], await self.executor_for(host["id"]).images(), None
            except ActionError as e:
                return host["id"], None, e.message

        needed = {r["host_id"] for r in recipes}
        results = await asyncio.gather(*(fetch(h) for h in self.db.list_hosts() if h["id"] in needed))
        local = {hid: imgs for hid, imgs, _ in results if imgs is not None}
        errors = {hid: err for hid, _, err in results if err}

        groups: dict[tuple[str, str], dict[str, Any]] = {}
        for r in recipes:
            repo, tag = split_image(r["image"])
            g = groups.setdefault((repo, tag), {"image": r["image"].strip(), "repository": repo, "tag": tag,
                                                "recipes": [], "host_ids": set()})
            g["recipes"].append({"id": r["id"], "name": r["name"], "host_id": r["host_id"]})
            g["host_ids"].add(r["host_id"])

        images = []
        for (repo, tag), g in sorted(groups.items()):
            hosts = []
            for hid in sorted(g.pop("host_ids")):
                if hid not in local:
                    hosts.append({"host_id": hid, "state": "unknown", "error": errors.get(hid), "other_tags": []})
                    continue
                same_repo = [i for i in local[hid] if i["repository"] == repo]
                mine = _image_match(local[hid], repo, tag)
                others = sorted((i for i in same_repo if i["tag"] != tag), key=lambda i: _created(i), reverse=True)
                hosts.append({"host_id": hid, "state": "present" if mine else "missing", "local": mine,
                              "other_tags": [{**i, "newer": bool(mine) and _created(i) > _created(mine)}
                                             for i in others]})
            images.append({**g, "hosts": hosts})
        native = sum(1 for r in self.db.list_recipes() if r.get("runtime") == "process")
        return {"images": images, "native_recipes": native}

    async def image_status(self, image: str, host_id: int) -> dict[str, Any]:
        """Whether one Docker image is present on one host (recipe editor checks this as you type)."""
        repo, tag = split_image(image)
        try:
            images = await self.executor_for(host_id).images()
        except ActionError as e:
            return {"image": image, "repository": repo, "tag": tag, "host_id": host_id,
                    "state": "unknown", "local": None, "other_tags": [], "error": e.message}
        same_repo = [i for i in images if i["repository"] == repo]
        mine = _image_match(images, repo, tag)
        others = sorted((i for i in same_repo if i["tag"] != tag), key=lambda i: _created(i), reverse=True)
        return {"image": image, "repository": repo, "tag": tag, "host_id": host_id,
                "state": "present" if mine else "missing", "local": mine,
                "other_tags": others, "error": None}

    async def copy_check(self, recipe: dict, host_ids: list[int]) -> list[dict[str, Any]]:
        """What copying a recipe to other hosts would meet there: whether its weights and image are on
        each host, other recipes on the same port, and a copy that is there already."""
        repo, tag = split_image(recipe.get("image") or "") if recipe.get("runtime") == "docker" else ("", "")
        recipes = self.db.list_recipes()

        async def one(hid: int) -> dict[str, Any]:
            out: dict[str, Any] = {"host_id": hid, "weights": None, "image": None, "error": None,
                                   "port_users": [x["name"] for x in recipes if x["host_id"] == hid
                                                  and x["host_port"] == recipe["host_port"]
                                                  and x["id"] != recipe["id"] and x.get("copy_of") != recipe["id"]],
                                   "existing_copy": next((x["id"] for x in recipes if x["host_id"] == hid
                                                          and x.get("copy_of") == recipe["id"]), None)}
            ids = weights_ids_of(recipe)
            if ids:
                checks = []
                for wid in ids:
                    w = self.db.get_weight(wid)
                    checks.append({**await self.check_weight(wid, hid), "name": w["name"] if w else str(wid)})
                out["weights_all"] = checks
                # One representative check for the simple display: the first problem, else the first.
                out["weights"] = next((c for c in checks if c["state"] != "present"), checks[0])
            if repo:
                try:
                    images = await self.executor_for(hid).images()
                    out["image"] = "present" if _image_match(images, repo, tag) else "missing"
                except ActionError as e:
                    out["image"], out["error"] = "unknown", e.message
            return out

        return list(await asyncio.gather(*(one(h) for h in host_ids)))

    async def models_overview(self) -> dict[str, Any]:
        """Models referenced by model recipes that are not on registered weights: which recipes use each,
        and whether each of their hosts has the weights locally (Hugging Face cache, a mounted host path,
        or a model dir)."""
        groups: dict[str, dict[str, Any]] = {}
        for r in self.db.list_recipes():
            if r.get("kind", "model") != "model" or not (r.get("model") or "").strip():
                continue
            if weights_ids_of(r) and uses_weights(r):
                continue  # on registered weights: the registry above it has their per-host paths
            target = resolve_model_target(r["model"], r.get("volumes", ""))
            ref = target["reference"]
            g = groups.setdefault(ref, {"model": ref, "kind": target["kind"], "target": target,
                                         "recipes": [], "host_ids": set()})
            g["recipes"].append({"id": r["id"], "name": r["name"], "host_id": r["host_id"]})
            g["host_ids"].add(r["host_id"])
            # Can move onto a registry entry (adopt_weights) when every recipe mounts the folder itself.
            g["adoptable"] = g.get("adoptable", True) and model_mount(r["model"], r.get("volumes", "")) is not None

        # Build per-host item lists: one resolved target per distinct reference on that host.
        by_host: dict[int, set[str]] = {}
        for ref, g in groups.items():
            for hid in g["host_ids"]:
                by_host.setdefault(hid, set()).add(ref)

        async def fetch(host: dict) -> tuple[int, list[dict[str, Any]], Optional[str]]:
            items = [groups[ref]["target"] for ref in sorted(by_host[host["id"]])]
            try:
                return host["id"], await self.executor_for(host["id"]).check_models(items), None
            except ActionError as e:
                return host["id"], [], e.message

        results = await asyncio.gather(*(fetch(h) for h in self.db.list_hosts() if h["id"] in by_host))
        presence = {hid: {d["reference"]: d for d in data} for hid, data, _ in results if data is not None}
        errors = {hid: err for hid, _, err in results if err}

        models = []
        for ref, g in sorted(groups.items()):
            hosts = []
            for hid in sorted(g.pop("host_ids")):
                d = presence.get(hid, {}).get(ref)
                if d is None:
                    hosts.append({"host_id": hid, "state": "unknown", "error": errors.get(hid), "location": None})
                elif d["present"]:
                    hosts.append({"host_id": hid, "state": "present", "error": None, "location": d.get("location")})
                else:
                    hosts.append({"host_id": hid, "state": "missing", "error": None, "location": d.get("expected")})
            g.pop("target")  # don't serialise the internal target dict
            models.append({**g, "hosts": hosts})
        return {"models": models}

    # ---- weights -------------------------------------------------------

    def _weights_for(self, recipe: dict, host_id: int) -> list[dict[str, Any]]:
        """The recipe's selected weights entries in order, each with its path on this host (empty when
        it is not there): the first fills {weights}, the rest are matched by name for {weights:Name}."""
        out: list[dict[str, Any]] = []
        for wid in weights_ids_of(recipe):
            w = self.db.get_weight(wid)
            if w:
                out.append({"name": w["name"], "path": self.db.weight_path(wid, host_id) or ""})
        return out

    def _payload(self, recipe: dict) -> dict:
        """What an executor gets: the recipe with its weights placeholders filled in for its host
        (older agents need nothing new for this, they only see the resolved paths)."""
        return agent_payload_recipe(fill_weights(recipe, self._weights_for(recipe, recipe["host_id"])))

    async def _check_paths(self, host_id: int, paths: list[str]) -> tuple[dict[str, dict], Optional[str]]:
        """path -> {present, location, expected} on one host, or ({}, error) when the host can't tell."""
        items = [{"kind": "volume", "reference": p, "host_path": p} for p in paths]
        try:
            res = await self.executor_for(host_id).check_models(items)
        except ActionError as e:
            return {}, e.message
        return {d["reference"]: d for d in res}, None

    async def check_weight(self, weight_id: int, host_id: int) -> dict[str, Any]:
        """Whether a weights entry is usable on a host: "unset" (no path there), "present", "missing" or
        "unknown" (the host could not be asked)."""
        path = self.db.weight_path(weight_id, host_id)
        if not path:
            return {"host_id": host_id, "state": "unset", "path": None, "location": None, "error": None}
        found, err = await self._check_paths(host_id, [path])
        d = found.get(path)
        if d is None:
            return {"host_id": host_id, "state": "unknown", "path": path, "location": None, "error": err}
        return {"host_id": host_id, "state": "present" if d["present"] else "missing", "path": path,
                "location": d.get("location") or d.get("expected"), "error": None}

    async def weights_overview(self) -> dict[str, Any]:
        """Registered weights with, for every host, the path set there and whether it exists."""
        weights = self.db.list_weights()
        hosts = self.db.list_hosts()

        async def fetch(host: dict) -> tuple[int, dict[str, dict], Optional[str]]:
            paths = sorted({w["locations"][host["id"]] for w in weights if host["id"] in w["locations"]})
            if not paths:
                return host["id"], {}, None
            found, err = await self._check_paths(host["id"], paths)
            return host["id"], found, err

        results = {hid: (found, err) for hid, found, err in await asyncio.gather(*(fetch(h) for h in hosts))}
        out = []
        for w in weights:
            cells = []
            for h in hosts:
                path = w["locations"].get(h["id"])
                found, err = results[h["id"]]
                d = found.get(path) if path else None
                state = "unset" if not path else "unknown" if d is None else "present" if d["present"] else "missing"
                cells.append({"host_id": h["id"], "state": state, "path": path, "error": err if state == "unknown" else None,
                              "location": (d.get("location") or d.get("expected")) if d else None,
                              "size_gb": d.get("size_gb") if (d and d.get("present")) else None})
            out.append({"id": w["id"], "name": w["name"], "source": w["source"], "recipe_ids": w["recipe_ids"],
                        "hosts": cells})
        return {"weights": out}

    async def discover_weights(self) -> dict[str, Any]:
        """Ask every host for the model folders in its model dirs. Returns, per host, what it found;
        suggestions (a registered entry without a path on a host, and a folder there with the same name
        as the entry's folder elsewhere, its name or its source repo); and found folders nobody registered."""
        hosts = self.db.list_hosts()
        weights = self.db.list_weights()

        async def scan(host: dict) -> tuple[int, Optional[dict], Optional[str]]:
            try:
                return host["id"], await self.executor_for(host["id"]).scan_weights(), None
            except ActionError as e:
                return host["id"], None, e.message

        scans = await asyncio.gather(*(scan(h) for h in hosts))
        registered = {(hid, _norm_path(p)) for w in weights for hid, p in w["locations"].items()}
        keys = {w["id"]: {_norm_name(n) for n in [w["name"], w["source"].rsplit("/", 1)[-1],
                                                    *(p.rstrip("/").rsplit("/", 1)[-1] for p in w["locations"].values())] if n}
                for w in weights}
        out_hosts, suggestions, unregistered = [], [], []
        for hid, res, err in scans:
            found = (res or {}).get("found", [])
            out_hosts.append({"host_id": hid, "error": err, "dirs": (res or {}).get("dirs", []), "count": len(found)})
            for f in found:
                if (hid, _norm_path(f["path"])) not in registered:
                    unregistered.append({**f, "host_id": hid})
            for w in weights:
                if hid in w["locations"]:
                    continue
                match = next((f for f in found if _norm_name(f["name"]) in keys[w["id"]]), None)
                if match:
                    suggestions.append({"weight_id": w["id"], "name": w["name"], "host_id": hid,
                                        "path": match["path"], "size_gb": match.get("size_gb")})
        # Found folders matching a suggestion are not "unregistered" news as well.
        suggested = {(s["host_id"], s["path"]) for s in suggestions}
        unregistered = [f for f in unregistered if (f["host_id"], f["path"]) not in suggested]
        return {"hosts": out_hosts, "suggestions": suggestions, "unregistered": unregistered}

    def adopt_weights(self, recipe_ids: list[int], name: Optional[str] = None) -> dict[str, Any]:
        """Move recipes whose model is a volume mount of its own onto a registry entry: the mount's host
        side becomes {weights}, and its path is stored for the recipe's host. Recipes mounting the same
        folder name share one entry (found by name, created when missing)."""
        recipes = [self._get(rid) for rid in recipe_ids]
        mounts = {}
        for r in recipes:
            m = model_mount(r.get("model", ""), r.get("volumes", ""))
            if not m or is_weights_ref(m[1]):
                raise ActionError(f"{r['name']}: its model is not mounted from a folder of its own "
                                  f"(a volume like ~/models/x:{r.get('model') or '/model'})", 422)
            mounts[r["id"]] = m
        name = (name or "").strip() or mounts[recipes[0]["id"]][1].rstrip("/").rsplit("/", 1)[-1]
        weight = next((w for w in self.db.list_weights() if w["name"].lower() == name.lower()), None)
        wid = weight["id"] if weight else self.db.create_weight(name, "", {})
        locations = dict(weight["locations"]) if weight else {}
        for r in recipes:
            index, path = mounts[r["id"]]
            if r["host_id"] not in locations:
                locations[r["host_id"]] = path
                self.db.set_weight_location(wid, r["host_id"], path)
            elif _norm_path(locations[r["host_id"]]) != _norm_path(path):
                raise ActionError(f"{r['name']} mounts {path}, but '{name}' is already at "
                                  f"{locations[r['host_id']]} on that host", 409)
            others = [x for x in weights_ids_of(r) if x != wid]
            self.db.update_recipe(r["id"], {**r, "volumes": use_weights_mount(r["volumes"], index),
                                            "weights_id": wid, "weights_ids": [wid] + others})
        return self.db.get_weight(wid)

    # ---- status --------------------------------------------------------

    async def _statuses(self, recipes: list[dict]) -> dict[int, dict[str, Any]]:
        """Status per recipe id, asking each host once. Unreachable hosts give status "offline"."""
        by_host: dict[int, list[dict]] = {}
        for r in recipes:
            by_host.setdefault(r["host_id"], []).append(r)

        async def one(host_id: int, rs: list[dict]) -> dict[int, dict[str, Any]]:
            try:
                return await self.executor_for(host_id).statuses([self._payload(r) for r in rs])
            except ActionError as e:
                return {r["id"]: {"status": "offline", "container": None, "error": e.message} for r in rs}

        out: dict[int, dict[str, Any]] = {}
        for part in await asyncio.gather(*(one(h, rs) for h, rs in by_host.items())):
            out.update(part)
        return out

    async def recipes_with_status(self) -> list[dict[str, Any]]:
        recipes = self.db.list_recipes()
        statuses = await self._statuses(recipes)
        self._check_start_times(statuses)
        for r in recipes:
            r.update(statuses.get(r["id"], {"status": "offline", "container": None}))
        return recipes

    def _check_start_times(self, statuses: dict[int, dict[str, Any]]) -> None:
        """Close pending start measurements once the model is ready (or note that it never was)."""
        for rid, (ts, source) in self.db.pending_starts().items():
            status = statuses.get(rid, {}).get("status")
            if status == "ready":
                try:
                    seconds = (datetime.now().astimezone() - datetime.fromisoformat(ts)).total_seconds()
                except ValueError:
                    seconds = -1
                if 0 < seconds < 24 * 3600:
                    self.db.add_start_time(rid, seconds, source)
                self.db.clear_pending_start(rid)
            elif status in ("stopped", "failed", "offline"):
                # Stopped or crashed before becoming ready: drop the measurement.
                self.db.clear_pending_start(rid)

    async def recipe_status(self, recipe_id: int) -> dict[str, Any]:
        recipe = self._get(recipe_id)
        recipe.update((await self._statuses([recipe]))[recipe_id])
        return recipe

    def _get(self, recipe_id: int) -> dict:
        recipe = self.db.get_recipe(recipe_id)
        if not recipe:
            raise ActionError("Recipe not found", 404)
        return recipe

    # ---- logs ----------------------------------------------------------

    async def logs(self, recipe: dict, tail: int = 500) -> str:
        return await self._executor(recipe).logs(self._payload(recipe), tail)

    def follow_logs(self, recipe: dict, tail: int = 200) -> AsyncIterator[str]:
        return self._executor(recipe).follow_logs(self._payload(recipe), tail)

    # ---- actions -------------------------------------------------------

    def _count(self, action: str, ok: bool) -> None:
        self.actions[(action, "ok" if ok else "error")] += 1

    def host_lock(self, host_id: int) -> asyncio.Lock:
        return self._host_locks.setdefault(host_id, asyncio.Lock())

    async def _on_hosts(self, host_id: Optional[int], fn) -> list[str]:
        """Run fn(host_id) under that host's lock: on one host, or on every host at the same time. Hosts
        that fail don't stop the others; their errors are raised together at the end."""
        host_ids = [host_id] if host_id is not None else [h["id"] for h in self.db.list_hosts()]

        async def one(hid: int) -> str:
            async with self.host_lock(hid):
                return await fn(hid)

        results = await asyncio.gather(*(one(h) for h in host_ids), return_exceptions=True)
        errors = [r for r in results if isinstance(r, BaseException)]
        if errors:
            for e in errors:
                if not isinstance(e, ActionError):
                    raise e
            if len(errors) == 1 and host_id is not None:
                raise errors[0]
            done = [r for r in results if isinstance(r, str) and r]
            raise ActionError("; ".join([*(e.message for e in errors), *done]), errors[0].status_code)
        return [r for r in results if r]

    async def _locked_recipe(self, recipe_id: int, fn, action: str) -> str:
        """fn(recipe) under the lock of the recipe's host (read again once the lock is held)."""
        host_id = self._get(recipe_id)["host_id"]
        async with self.host_lock(host_id):
            try:
                result = await fn(self._get(recipe_id))
            except ActionError:
                self._count(action, False)
                raise
            self._count(action, True)
            return result

    async def start(self, recipe_id: int, source: str = "user", force: bool = False) -> str:
        if (msg := await self._pull_first(recipe_id, "start", source, force)) is not None:
            return msg
        return await self._locked_recipe(recipe_id, lambda r: self._start(r, source, force), "start")

    async def stop(self, recipe_id: int, source: str = "user") -> str:
        cancelled = self._cancel_pull_jobs(source, "it was stopped", recipe_id=recipe_id)
        msg = await self._locked_recipe(recipe_id, lambda r: self._stop(r, source), "stop")
        return cancelled or msg  # still pulling: cancelling the start after it was the stop

    async def restart(self, recipe_id: int, source: str = "user", force: bool = False) -> str:
        """Stop, remove and re-create the container/process so edits to the recipe take effect."""
        return await self._locked_recipe(recipe_id, lambda r: self._restart(r, source, force), "restart")

    async def stop_all(self, source: str = "user", except_id: Optional[int] = None,
                       host_id: Optional[int] = None) -> str:
        self._cancel_pull_jobs(source, "all models were stopped", host_id=host_id, except_recipe=except_id)
        try:
            msgs = await self._on_hosts(host_id, lambda hid: self._stop_all(source, except_id, hid))
        except ActionError:
            self._count("stop_all", False)
            raise
        self._count("stop_all", True)
        stopped = [m for m in msgs if m.startswith("Stopped")]
        return "; ".join(stopped) if stopped else msgs[0] if host_id is not None else "No other models running"

    async def switch(self, recipe_id: int, source: str = "user", drop_caches: bool = True) -> str:
        """Switch to this recipe; a missing image is pulled first, while the other models keep running.
        A start / switch another pull job would do on this host afterwards is cancelled: it would undo this
        switch (e.g. Undo right after a switch that is still pulling)."""
        recipe = self._get(recipe_id)
        if recipe.get("kind") != "agent":  # an agent is refused below: it changes nothing else
            self._cancel_pull_jobs(source, f"switched to {recipe['name']} meanwhile", host_id=recipe["host_id"],
                                   except_recipe=recipe_id)
        if (msg := await self._pull_first(recipe_id, "switch", source, False, drop_caches)) is not None:
            return msg
        return await self._switch(recipe_id, source, drop_caches)

    async def _switch(self, recipe_id: int, source: str = "user", drop_caches: bool = True) -> str:
        """Stop every other model on the same host, free memory there, then start this one.

        Agents on the host keep running: they use a model rather than compete with it for memory.
        If any stop fails, the others are still stopped, but this one is not started: the error
        carries the full balance of what stopped and what did not.
        """
        async def run(recipe: dict) -> str:
            if recipe.get("kind") == "agent":
                msg = f"{recipe['name']} is an agent: start it instead of switching to it"
                self.db.add_event(source, "switch", False, msg, recipe["id"], self._target(recipe))
                raise ActionError(msg, 409)
            msgs = [await self._stop_all(source, except_id=recipe_id, host_id=recipe["host_id"], keep_agents=True)]
            if drop_caches:
                msgs.append(await self._drop_caches(source, recipe["host_id"]))
            msgs.append(await self._start(recipe, source, force=False, action="switch"))
            return "; ".join(m for m in msgs if m)

        return await self._locked_recipe(recipe_id, run, "switch")

    async def free_memory(self, source: str = "user", host_id: Optional[int] = None) -> str:
        """Stop all models and drop the page cache, on one host or (host_id None) on all of them."""
        self._cancel_pull_jobs(source, "memory was freed (all models stopped)", host_id=host_id)

        async def run(hid: int) -> str:
            msgs = [await self._stop_all(source, host_id=hid), await self._drop_caches(source, hid)]
            return "; ".join(m for m in msgs if m)

        try:
            msgs = await self._on_hosts(host_id, run)
        except ActionError:
            self._count("free_memory", False)
            raise
        self._count("free_memory", True)
        return "; ".join(msgs)

    # ---- background jobs: run on the hub, so closing the browser does not stop them -----------

    def _new_job(self, kind: str, title: str, items: list[dict[str, Any]], runner=None, whole=None,
                 spec: Optional[dict[str, Any]] = None) -> dict[str, Any]:
        """A background job: runner(item) for every item at once, or whole(items) deciding the order itself.
        Errors end up on their item; the job always finishes. spec holds what resume_jobs() needs to
        pick the job up after a hub restart (targets, weight id, sources, hub url)."""
        job = {"id": secrets.token_hex(4), "kind": kind, "title": title, "done": False, "items": items,
               "created": datetime.now().astimezone().isoformat(timespec="seconds"), "spec": spec or {}}
        self.jobs[job["id"]] = job
        self._evict_jobs()
        self._persist(job)

        async def run() -> None:
            cancelled = False
            try:
                if whole:
                    await whole(items)
                else:
                    await asyncio.gather(*(self._guarded(job, i, runner) for i in items))
            except asyncio.CancelledError:
                cancelled = True  # hub shutdown: the job stays unfinished so resume_jobs() picks it up
                self._persist(job)
                raise
            except Exception as e:  # a failing whole() must not leave the job hanging or the task unretrieved
                log.exception("job %s failed", job["id"])
                for i in items:
                    if i["state"] in ("waiting", "running"):
                        i["state"], i["message"] = "failed", f"{type(e).__name__}: {e}"
            finally:
                if not cancelled:
                    for i in items:
                        if i["state"] in ("waiting", "running"):
                            i["state"], i["message"] = "failed", i["message"] or "not done"
                    job["finished"] = datetime.now().astimezone().isoformat(timespec="seconds")
                    job["done"] = True
                    self._persist(job)
                    self._evict_jobs()

        task = asyncio.create_task(run())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return job

    def _persist(self, job: dict[str, Any]) -> None:
        self.db.save_job(job)

    def _evict_jobs(self) -> None:
        """Keep the last few jobs for the dashboard - but never drop a running one."""
        while len(self.jobs) > 20:
            oldest_done = next((jid for jid, j in self.jobs.items() if j["done"]), None)
            if oldest_done is None:
                break  # more than 20 running: let them grow instead of losing track of one
            del self.jobs[oldest_done]
            self.db.delete_job(oldest_done)

    async def _guarded(self, job: dict[str, Any], item: dict[str, Any], coro_fn) -> None:
        try:
            await coro_fn(item)
        except ActionError as e:
            item["state"], item["message"] = "failed", e.message
        except Exception as e:  # keep the other items going
            log.exception("job %s: %s failed", job["id"], item.get("name") or item.get("host_id"))
            item["state"], item["message"] = "failed", f"{type(e).__name__}: {e}"
        finally:
            self._persist(job)

    async def _follow(self, ex, task: dict[str, Any], item: dict[str, Any], prefix: str = "",
                      job: Optional[dict[str, Any]] = None, restart=None) -> dict[str, Any]:
        """Ask the host how its transfer goes until it is done; its progress goes onto the item.
        restart (an async callable returning a fresh task) is used when the agent lost the task in
        its own restart (404): the transfer starts again there - copies resume from their .part."""
        item["state"] = "running"
        item["task_id"] = task["id"]
        if job is not None:
            self._persist(job)
        lost = 0
        last_progress, last_change = task.get("progress"), time.monotonic()
        while task["state"] == "running":
            item["progress"] = prefix + (task.get("progress") or "")
            await asyncio.sleep(self.transfer_poll)
            try:
                task = await ex.transfer(task["id"])
                lost = 0
            except ActionError as e:
                if e.status_code == 404:
                    if restart is None or item.get("restarts", 0) >= 3:
                        raise ActionError(f"The transfer was lost (the host restarted): {e.message}", 502)
                    item["restarts"] = item.get("restarts", 0) + 1
                    item["progress"] = f"{prefix}the host restarted - resuming the transfer"
                    task = await restart()
                    item["task_id"] = task["id"]
                    if job is not None:
                        self._persist(job)
                    last_progress, last_change = task.get("progress"), time.monotonic()
                    continue
                lost += 1  # the host is busy or the network hiccups: the transfer goes on there
                item["progress"] = f"{prefix}no answer from the host ({lost}×), still waiting"
                if lost * self.transfer_poll > 600:
                    raise ActionError(f"No answer from the host for 10 minutes: {e.message}", 502)
            if task.get("progress") != last_progress:
                last_progress, last_change = task.get("progress"), time.monotonic()
            elif time.monotonic() - last_change > self.transfer_stall:
                raise ActionError("No progress for 30 minutes - the transfer seems stuck, giving up", 502)
        item["progress"] = prefix + (task.get("progress") or "")
        if task["state"] != "ok":
            raise ActionError(task["message"] or "failed", 502)
        item["message"] = task["message"]
        return task

    def _host_items(self, host_ids: list[int]) -> list[dict[str, Any]]:
        for hid in host_ids:
            self.executor_for(hid)  # 404 for unknown hosts before anything starts
        return [{"host_id": hid, "name": "", "state": "waiting", "message": "", "progress": ""}
                for hid in dict.fromkeys(host_ids)]

    def start_transfer_job(self, kind: str, target: str, host_ids: list[int], name: str = "",
                           weight_id: Optional[int] = None, once: bool = False, hub_url: str = "") -> dict[str, Any]:
        """Pull an image ("pull") or download Hugging Face weights ("download") on several hosts at once.
        Each host runs its transfer itself; the hub only follows it. A finished download is registered in
        the Weights tab (entry weight_id, or one found / created by name). With `once`, only the first host
        downloads and the others copy from it over the local network (see start_copy_job)."""
        items = self._host_items(host_ids)
        state: dict[str, Any] = {"weight_id": weight_id}
        for i in items:
            i["transfer"] = {"kind": kind, "target": target, "name": name}
        once_mode = kind == "download" and once and len(items) > 1
        spec = {"target": target, "name": name, "weight_id": weight_id, "once": once_mode, "hub_url": hub_url}

        async def runner(item: dict[str, Any]) -> None:
            ex = self.executor_for(item["host_id"])

            async def restart():
                return await ex.start_transfer(kind, target, name)

            task = await self._follow(ex, await ex.start_transfer(kind, target, name), item,
                                      job=job, restart=restart)
            if kind == "download":
                self._register_download(state, target, name, item["host_id"], task["path"])
                job["spec"]["weight_id"] = state["weight_id"]
            item["state"] = "ok"

        async def download_then_copy(all_items: list[dict[str, Any]]) -> None:
            first, rest = all_items[0], all_items[1:]
            for i in rest:
                i["progress"] = f"waiting for the download on {self._host_name(first['host_id'])}"
            await self._guarded(job, first, runner)
            if first["state"] != "ok":
                for i in rest:
                    i["state"], i["message"] = "failed", "the download it would copy from failed"
                return
            await self._distribute(job, state["weight_id"], rest, [first["host_id"]], hub_url)

        what = target if kind == "pull" else (name or target)
        title = f"{'Pulling' if kind == 'pull' else 'Downloading'} {what}"
        if once_mode:
            job = self._new_job(kind, title, items, whole=download_then_copy, spec=spec)
        else:
            job = self._new_job(kind, title, items, runner, spec=spec)
        return job

    def _register_download(self, state: dict[str, Any], repo: str, name: str, host_id: int, path: str) -> None:
        """Set the downloaded folder as the host's path of the weights entry (created on the first host)."""
        if not state["weight_id"]:
            wname = name or repo.rsplit("/", 1)[-1]
            w = next((w for w in self.db.list_weights() if w["name"].lower() == wname.lower()
                      or (w["source"] and w["source"] == repo)), None)
            state["weight_id"] = w["id"] if w else self.db.create_weight(wname, repo, {})
        self.db.set_weight_location(state["weight_id"], host_id, path)

    # ---- copying weights between hosts ---------------------------------------------------------

    def start_copy_job(self, weight_id: int, host_ids: list[int], hub_url: str = "") -> dict[str, Any]:
        """Copy registered weights to these hosts over the local network, straight from host to host (the
        hub only arranges it). Like a snowball: every host that has them serves one copy at a time, and
        each finished host becomes a source too - 5 machines are done in 3 rounds. Files are checked
        with SHA-256; files a host has already are skipped."""
        w = self.db.get_weight(weight_id)
        if not w:
            raise ActionError("Weights not found", 404)
        items = self._host_items(host_ids)
        job: dict[str, Any] = {}

        async def whole(all_items: list[dict[str, Any]]) -> None:
            await self._distribute(job, weight_id, all_items, None, hub_url)

        job = self._new_job("copy", f"Copying {w['name']}", items, whole=whole,
                            spec={"weight_id": weight_id, "hub_url": hub_url})
        return job

    async def _distribute(self, job: dict[str, Any], weight_id: int, items: list[dict[str, Any]],
                          sources: Optional[list[int]], hub_url: str) -> None:
        w = self.db.get_weight(weight_id)
        if sources is None:  # every host whose path exists (asked, not just registered)
            checks = await asyncio.gather(*(self.check_weight(weight_id, hid) for hid in w["locations"]))
            sources = [c["host_id"] for c in checks if c["state"] == "present"]
        spec = job.setdefault("spec", {})
        spec["sources"] = list(sources)  # resume_jobs() continues the snowball from here
        spec["weight_id"] = weight_id
        self._persist(job)
        targets = []
        for item in items:
            if item["host_id"] in sources:
                item["state"], item["message"] = "ok", "already there"
            else:
                targets.append(item)
        if not sources:
            for item in targets:
                item["state"], item["message"] = "failed", "No host has these weights yet: download them first"
            self._persist(job)
            return
        free, pending, running = list(sources), list(targets), {}
        while pending or running:
            while free and pending:
                src, item = free.pop(0), pending.pop(0)
                t = asyncio.create_task(self._guarded(job, item,
                                                      lambda i, s=src: self._copy_one(weight_id, s, i, hub_url, job)))
                running[t] = (src, item)
            if not running:
                break
            done, _ = await asyncio.wait(running, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                src, item = running.pop(t)
                if not item.get("source_failed"):
                    free.append(src)
                if item["state"] == "ok":
                    free.append(item["host_id"])  # the snowball: it can serve the next one
                self._persist(job)
            if not free and pending and not running:
                for item in pending:
                    item["state"], item["message"] = "failed", "No working source left"
                self._persist(job)
                break

    async def _links_as_files(self, ex) -> bool:
        """Whether a copy target needs symlinks served as ordinary files: agents from before 0.3.0
        cannot recreate links and do not advertise `copy_links` in their info. A local target is this
        (current) code; when the info cannot be read, be conservative and send files (every target
        understands those)."""
        if isinstance(ex, LocalExecutor):
            return False
        try:
            info = await ex.info()  # RemoteExecutor.info has a short connect/read timeout
        except ActionError:
            return True
        return not info.get("copy_links", False)

    async def _guard_copy_target(self, host_id: int, name: str) -> None:
        """Refuse a copy into a folder that a running model on the target host mounts: replacing
        files under a loading server can crash it. Checked: the recipe's {weights} path, its volume
        host paths, and a native recipe's model path. An ancestor mount like ~/models cannot be seen
        from here - the target's model dir is its own setting (rest limitation)."""
        recipes = [r for r in self.db.list_recipes() if r["host_id"] == host_id]
        if not recipes:
            return
        statuses = await self._statuses(recipes)
        for r in recipes:
            if statuses[r["id"]]["status"] not in RUNNING_STATES:
                continue
            payload = self._payload(r)
            paths = [p for p in (self.db.weight_path(wid, host_id) for wid in weights_ids_of(r)) if p]
            paths += list(_volume_host_paths(payload.get("volumes", "")).values())
            if r.get("runtime") == "process" and str(payload.get("model", "")).startswith(("/", "~")):
                paths.append(payload["model"])
            for p in paths:
                if name in str(p).rstrip("/").split("/"):
                    raise ActionError(f"Stop the model using this folder first: '{r['name']}' on "
                                      f"{self._host_name(host_id)} mounts {p}", 409)

    async def _copy_one(self, weight_id: int, src: int, item: dict[str, Any], hub_url: str,
                        job: Optional[dict[str, Any]] = None) -> None:
        w = self.db.get_weight(weight_id)
        path = w["locations"][src]
        name = path.rstrip("/").rsplit("/", 1)[-1]
        await self._guard_copy_target(item["host_id"], name)
        src_name = self._host_name(src)
        prefix = f"from {src_name}: "
        item["state"], item["progress"] = "running", f"{prefix}starting"
        item["src"] = src
        url = self.db.get_host(src)["url"] or hub_url
        ex = self.executor_for(item["host_id"])
        links_as_files = await self._links_as_files(ex)
        try:
            if not url:
                raise ActionError("The hub's own address is unknown: open the dashboard by the hub's network "
                                  "name or IP (not localhost), or set DGXM_PUBLIC_URL", 409)
            share = await self.executor_for(src).create_share(path, links_as_files=links_as_files)
        except ActionError:
            item["source_failed"] = True
            raise

        async def restart():
            # A fresh share (the old ticket may have expired); if the agent's copy is still running,
            # its start_copy dedups by target folder and hands that task back.
            again = await self.executor_for(src).create_share(path, links_as_files=links_as_files)
            return await ex.start_transfer("copy", url, name, {"id": again["id"], "ticket": again["ticket"]})

        task = await ex.start_transfer("copy", url, name, {"id": share["id"], "ticket": share["ticket"]})
        task = await self._follow(ex, task, item, prefix, job=job, restart=restart)
        self.db.set_weight_location(weight_id, item["host_id"], task["path"])
        item["state"] = "ok"

    def start_restart_job(self, recipe_ids: list[int], source: str = "user", title: str = "") -> dict[str, Any]:
        """Restart these recipes in the background: hosts in parallel, one after another on the same host.
        Returns the job; GET it again (jobs[id]) to follow its progress."""
        items = []
        for rid in dict.fromkeys(recipe_ids):
            r = self._get(rid)
            items.append({"recipe_id": rid, "name": r["name"], "host_id": r["host_id"], "state": "waiting",
                          "message": "", "progress": ""})

        return self._new_job("restart", title or "Restart", items, self._restart_runner(source),
                             spec={"source": source})

    def _restart_runner(self, source: str):
        async def runner(item: dict[str, Any]) -> None:
            async def run(recipe: dict) -> str:
                item["state"] = "running"  # "waiting" until this host's lock is free
                return await self._restart(recipe, source, force=False)

            item["message"] = await self._locked_recipe(item["recipe_id"], run, "restart")
            item["state"] = "ok"

        return runner

    # ---- pulling a missing image before a start / switch ----------------------------------------------

    def pull_job_for(self, recipe_id: int) -> Optional[dict[str, Any]]:
        """The unfinished pull-then-start job of this recipe, if any (cancelled ones included)."""
        return self._pull_job_for(recipe_id)

    def _pull_job_for(self, recipe_id: int, recipe: Optional[dict] = None) -> Optional[dict[str, Any]]:
        """With recipe: a cancelled job only if it still pulls that recipe's image on its host (edited after
        a stop: the old pull finishes on its own, and a new start pulls what the recipe now names)."""
        for j in self.jobs.values():
            if j["kind"] != "pull_start" or j["done"]:
                continue
            for i in j["items"]:
                if i.get("recipe_id") != recipe_id:
                    continue
                if recipe is not None and j["spec"].get("cancelled") and (
                        j["spec"].get("target") != (recipe.get("image") or "").strip()
                        or i["host_id"] != recipe["host_id"]):
                    continue
                return j
        return None

    def _cancel_pull_jobs(self, source: str, reason: str, recipe_id: Optional[int] = None,
                          host_id: Optional[int] = None, except_recipe: Optional[int] = None) -> str:
        """Cancel the start / switch pending pull jobs would do when their pull is done (the pull itself goes
        on - an image on the host does no harm): for one recipe, or every recipe on a host (None: all hosts).
        Returns what was cancelled, for the caller's message ("" if nothing)."""
        done = []
        for rid, markers in self._preparing.items():
            if rid == except_recipe or (recipe_id is not None and rid != recipe_id):
                continue
            for marker in markers:
                if (host_id is None or marker["host_id"] == host_id) and not marker["cancelled"]:
                    marker["cancelled"] = reason
        for job in self.jobs.values():
            spec = job.get("spec") or {}
            if job["kind"] != "pull_start" or job["done"] or spec.get("cancelled"):
                continue
            for item in job["items"]:
                rid = item.get("recipe_id")
                if rid == except_recipe or (recipe_id is not None and rid != recipe_id) or \
                        (host_id is not None and item["host_id"] != host_id) or item["state"] in ("ok", "failed"):
                    continue
                spec["cancelled"] = reason
                self._persist(job)
                what = "start" if spec.get("action", "start") == "start" else "switch"
                msg = f"Cancelled the {what} of {item['name']} after the pull of {spec['target']}: {reason}"
                recipe = self.db.get_recipe(rid)
                self.db.add_event(source, "pull", True, msg, rid, self._target(recipe) if recipe else None)
                done.append(msg)
        return "; ".join(done)

    async def _missing_image(self, recipe: dict) -> Optional[str]:
        """The recipe's Docker image if its host certainly lacks it ("unknown", e.g. host offline: None,
        and the normal start reports what is wrong)."""
        image = (recipe.get("image") or "").strip()
        if not self.pull_first or recipe.get("runtime", "docker") != "docker" or not image:
            return None
        status = await self.image_status(image, recipe["host_id"])
        return image if status["state"] == "missing" else None

    async def _pull_first(self, recipe_id: int, action: str, source: str, force: bool,
                          drop_caches: bool = True) -> Optional[str]:
        """Before a start / switch whose image is not on the host: pull it as a background job and do the
        start / switch when it is done. Returns the message for the caller, or None to go on as usual.

        A pull inside the start request (`docker run` pulling on its own) showed nothing while it ran, wrote
        nothing to the activity log until it ended, and the dashboard lost track of it when the phone went to
        sleep or the network dropped - and a switch stopped the running models before a long pull."""
        recipe = self._get(recipe_id)
        verb = "starts" if action == "start" else "switches over"
        wanted = {"source": source, "force": force, "action": action, "drop_caches": drop_caches}

        def still_pulling(job: dict[str, Any]) -> str:
            spec = job["spec"]
            if spec.get("cancelled"):  # stopped meanwhile, now wanted again: the pull goes on anyway
                spec.update(wanted, cancelled=None)
            elif action == "switch" and spec.get("action") != "switch":  # a pending start becomes the switch
                spec.update(action="switch", source=source, drop_caches=drop_caches)
            self._persist(job)
            return f"Still pulling {spec['target']} for {recipe['name']}: it {verb} when the pull is done"

        if job := self._pull_job_for(recipe_id, recipe):
            return still_pulling(job)
        if action == "switch" and recipe.get("kind") == "agent":
            return None  # refused by the switch itself
        marker: dict[str, Any] = {"host_id": recipe["host_id"], "cancelled": None}
        self._preparing.setdefault(recipe_id, []).append(marker)
        try:
            image = await self._missing_image(recipe)
            if not image:
                return None
            if action == "start":
                # The cheap checks first: no 30 GB pull for a start that is refused anyway (port, memory, weights).
                async with self.host_lock(recipe["host_id"]):
                    if (early := await self._preflight(self._get(recipe_id), source, force, action)) is not None:
                        return early
            if marker["cancelled"]:  # stopped while the checks above ran: no pull job, nothing starts
                return f"{recipe['name']} was not {'started' if action == 'start' else 'switched to'}: " \
                       f"{marker['cancelled']}"
            if job := self._pull_job_for(recipe_id, recipe):  # a second request got here during the awaits
                return still_pulling(job)
        finally:
            markers = self._preparing.get(recipe_id, [])
            if marker in markers:
                markers.remove(marker)
            if not markers:
                self._preparing.pop(recipe_id, None)
        host = self._host_name(recipe["host_id"])
        self.db.add_event(source, "pull", True, f"{image} is not on {host} yet: pulling it first, then "
                          f"{'starting' if action == 'start' else 'switching to'} {recipe['name']}",
                          recipe_id, self._target(recipe))
        item = {"recipe_id": recipe_id, "name": recipe["name"], "host_id": recipe["host_id"], "state": "waiting",
                "message": "", "progress": "", "transfer": {"kind": "pull", "target": image, "name": ""}}
        job: dict[str, Any] = {}

        async def runner(it: dict[str, Any]) -> None:
            await self._pull_start_runner(job)(it)

        job = self._new_job("pull_start", f"Pulling {image} for {recipe['name']}", [item], runner,
                            spec={"target": image, "name": "", **wanted})
        return f"Pulling {image} on {host} first (progress at the bottom of the page): {recipe['name']} {verb} " \
               f"when it is done"

    def _pull_start_runner(self, job: dict[str, Any]):
        """Pull the image (followed like any pull: progress, stall detection, picked up again after a hub
        restart), then start / switch. Both ends are written to the activity log."""
        spec = job.setdefault("spec", {})
        pull = self._transfer_runner(job)

        async def runner(item: dict[str, Any]) -> None:
            recipe = self._get(item["recipe_id"])
            target, host = self._target(recipe), self._host_name(item["host_id"])
            # Read when used: a stop / switch meanwhile cancels the follow-up, a start again revives it.
            source, action = spec.get("source", "user"), spec.get("action", "start")
            if not item.get("pulled"):
                try:
                    await pull(item)
                except Exception as e:
                    reason = e.message if isinstance(e, ActionError) else f"{type(e).__name__}: {e}"
                    self.db.add_event(source, "pull", False, f"Pulling {spec['target']} on {host} failed, so "
                                      f"{recipe['name']} was not {'started' if action == 'start' else 'switched to'}"
                                      f": {reason}", recipe["id"], target)
                    raise
                item["pulled"] = True
                self.db.add_event(source, "pull", True, f"Pulled {spec['target']} on {host}", recipe["id"], target)
            source, action = spec.get("source", "user"), spec.get("action", "start")
            force, drop_caches = spec.get("force", False), spec.get("drop_caches", True)
            if spec.get("cancelled"):
                item["state"], item["cancelled"] = "ok", True
                item["message"] = f"Image pulled; not {'started' if action == 'start' else 'switched to'}: " \
                                  f"{spec['cancelled']}"
                return
            item["state"] = "running"
            item["progress"] = f"image pulled - {'starting' if action == 'start' else 'switching to'} {recipe['name']}"
            self._persist(job)
            if action == "switch":
                # Picked up again after a hub restart, the switch may have happened already: then stopping
                # the other models again would only undo what ran since.
                if (await self._statuses([recipe]))[recipe["id"]]["status"] in RUNNING_STATES:
                    item["message"], item["state"] = f"{recipe['name']} is already running", "ok"
                    return
                item["message"] = await self._switch(recipe["id"], source, drop_caches)
            else:
                item["message"] = await self._locked_recipe(recipe["id"], lambda r: self._start(r, source, force),
                                                            "start")
            item["state"] = "ok"

        return runner

    # ---- picking jobs up after a hub restart ------------------------------------------------------

    def resume_jobs(self) -> None:
        """Load the persisted jobs and continue the unfinished ones. The agents kept their transfers
        running across the hub's restart; a transfer the agent lost in its own restart is started
        again there (copies resume from their .part files). No exactly-once guarantee: an item may
        run twice, which for pulls / downloads / copies means 'skip what is already there'."""
        for job in self.db.load_jobs():
            self.jobs[job["id"]] = job
            if not job.get("done"):
                task = asyncio.create_task(self._resume_job(job))
                self._tasks.add(task)
                task.add_done_callback(self._tasks.discard)
        self._evict_jobs()

    async def _resume_job(self, job: dict[str, Any]) -> None:
        items = job["items"]
        spec = job.get("spec") or {}
        unfinished = [i for i in items if i["state"] in ("waiting", "running")]
        cancelled = False
        try:
            if job["kind"] == "copy":
                await self._resume_copy(job, unfinished)
            elif job["kind"] == "restart":
                runner = self._restart_runner(spec.get("source", "user"))
                await asyncio.gather(*(self._guarded(job, i, runner) for i in unfinished))
            elif job["kind"] == "pull_start":
                runner = self._pull_start_runner(job)
                await asyncio.gather(*(self._guarded(job, i, runner) for i in unfinished))
            elif spec.get("once"):
                # download once, then copy: finish the download first, then distribute to the rest
                first = items[0]
                if first["state"] in ("waiting", "running"):
                    await self._guarded(job, first, self._transfer_runner(job))
                if first["state"] == "ok":
                    rest = [i for i in items[1:] if i["state"] in ("waiting", "running")]
                    await self._distribute(job, spec["weight_id"], rest, [first["host_id"]], spec.get("hub_url", ""))
                else:
                    for i in items[1:]:
                        if i["state"] in ("waiting", "running"):
                            i["state"], i["message"] = "failed", "the download it would copy from failed"
            else:
                runner = self._transfer_runner(job)
                await asyncio.gather(*(self._guarded(job, i, runner) for i in unfinished))
        except asyncio.CancelledError:
            cancelled = True  # hub shutdown again: stay unfinished for the next resume_jobs()
            self._persist(job)
            raise
        except Exception as e:
            log.exception("job %s: resume failed", job["id"])
            for i in items:
                if i["state"] in ("waiting", "running"):
                    i["state"], i["message"] = "failed", f"{type(e).__name__}: {e}"
        finally:
            if not cancelled:
                for i in items:
                    if i["state"] in ("waiting", "running"):
                        i["state"], i["message"] = "failed", i["message"] or "not done"
                job["finished"] = datetime.now().astimezone().isoformat(timespec="seconds")
                job["done"] = True
                self._persist(job)

    def _transfer_runner(self, job: dict[str, Any]):
        """Resume one pull / download item: follow the agent's task again when it is still there
        (task_id), start it again when the agent lost it (404) - the download skips files it has."""
        spec = job.get("spec") or {}
        state = {"weight_id": spec.get("weight_id")}

        async def runner(item: dict[str, Any]) -> None:
            ex = self.executor_for(item["host_id"])
            tr = item.get("transfer") or {"kind": job["kind"], "target": spec.get("target", ""),
                                          "name": spec.get("name", "")}
            task = None
            if item.get("task_id"):
                try:
                    task = await ex.transfer(item["task_id"])
                except ActionError as e:
                    if e.status_code != 404:
                        raise
            if task is None:
                task = await ex.start_transfer(tr["kind"], tr["target"], tr["name"])

            async def restart():
                return await ex.start_transfer(tr["kind"], tr["target"], tr["name"])

            task = await self._follow(ex, task, item, job=job, restart=restart)
            if tr["kind"] == "download":
                self._register_download(state, tr["target"], tr["name"], item["host_id"], task["path"])
                job["spec"]["weight_id"] = state["weight_id"]
            item["state"] = "ok"

        return runner

    async def _resume_copy(self, job: dict[str, Any], unfinished: list[dict[str, Any]]) -> None:
        """Continue the snowball: hosts that finished (plus the persisted sources) serve again, the
        unfinished targets are reassigned. A copy still running on its agent is followed again -
        start_copy there dedups by target folder and hands the running task back."""
        spec = job.get("spec") or {}
        sources = list(spec.get("sources") or [])
        sources += [i["host_id"] for i in job["items"] if i["state"] == "ok"]
        for i in unfinished:
            i["state"], i["progress"] = "waiting", ""
        await self._distribute(job, spec["weight_id"], unfinished, sources or None, spec.get("hub_url", ""))

    # ---- internals (caller holds the host's lock) ----------------------

    async def _restart(self, recipe: dict, source: str, force: bool) -> str:
        await self._stop(recipe, source, record=False)
        return await self._start(recipe, source, force, action="restart")

    def _host_name(self, host_id: int) -> str:
        host = self.db.get_host(host_id)
        return host["name"] if host else f"#{host_id}"

    def _target(self, recipe: dict) -> str:
        if len(self.db.list_hosts()) > 1:
            return f"{self._host_name(recipe['host_id'])}: {recipe['container_name']}"
        return recipe["container_name"]

    async def _start(self, recipe: dict, source: str, force: bool, action: str = "start") -> str:
        if (early := await self._preflight(recipe, source, force, action)) is not None:
            return early
        target = self._target(recipe)
        ex = self._executor(recipe)

        def fail(msg: str, code: int):
            self.db.add_event(source, action, False, msg, recipe["id"], target)
            raise ActionError(msg, code)

        try:
            text = await ex.start(self._payload(recipe))
        except ActionError as e:
            fail(e.message, e.status_code)
        self.db.set_pending_start(recipe["id"], datetime.now().astimezone().isoformat(timespec="seconds"), source)
        if ver := self.db.latest_version(recipe["id"]):
            self.db.set_running_version(recipe["id"], ver["id"])
        self.db.add_event(source, action, True, text, recipe["id"], target)
        return text.split("\n", 1)[0]

    async def _preflight(self, recipe: dict, source: str, force: bool, action: str = "start") -> Optional[str]:
        """The checks before a start: host online, not running yet, port free, enough memory, placeholders
        and weights. Raises (and logs) a refusal; returns a message when it is already running, else None."""
        target = self._target(recipe)
        ex = self._executor(recipe)

        def fail(msg: str, code: int):
            self.db.add_event(source, action, False, msg, recipe["id"], target)
            raise ActionError(msg, code)

        same_host = [r for r in self.db.list_recipes() if r["host_id"] == recipe["host_id"]]
        try:
            statuses = await self._statuses(same_host)
        except ActionError as e:
            fail(e.message, e.status_code)
        own = statuses[recipe["id"]]
        if own["status"] == "offline":
            fail(own.get("error") or f"Host {self._host_name(recipe['host_id'])} is offline", 502)
        if own["status"] in RUNNING_STATES:
            msg = f"{recipe['name']} is already running"
            self.db.add_event(source, action, True, msg, recipe["id"], target)
            return msg

        # Refuse to start if another recipe on the same host already holds the port.
        for other in same_host:
            if other["id"] != recipe["id"] and other["host_port"] == recipe["host_port"] \
                    and statuses[other["id"]]["status"] in RUNNING_STATES:
                fail(f"Port {recipe['host_port']} is in use by running recipe '{other['name']}'", 409)

        est = recipe.get("est_memory_gb")
        if est and not force:
            try:
                available = (await ex.system())["memory"]["available_gb"]
            except ActionError as e:
                fail(e.message, e.status_code)
            if available and est > available:
                fail(f"Not enough free memory for {recipe['name']}: needs ~{est:g} GB, "
                     f"{available:g} GB available. Stop other models or start with force.", 409)

        try:
            check_placeholders(recipe)  # refuse before the agent builds anything (also old agents)
        except UnknownPlaceholderError as e:
            fail(str(e), 422)

        if uses_weights(recipe):
            await self._require_weights(recipe, fail)
        return None

    async def _require_weights(self, recipe: dict, fail) -> None:
        """Refuse to start a recipe whose weights have no path on its host, or whose path is not there.
        Every selected entry is checked - a model and its drafter can be two separate entries."""
        host = self._host_name(recipe["host_id"])
        ids = weights_ids_of(recipe)
        if not ids:
            refs = weights_refs(recipe)
            which = "{" + f"weights:{refs[0]}" + "}" if refs else "{weights}"
            fail(f"{recipe['name']} uses {which} but has no weights selected: pick them in the recipe", 409)
        weights = [self.db.get_weight(wid) for wid in ids]
        if any(w is None for w in weights):
            fail(f"{recipe['name']} selects weights that do not exist (any more): pick them again in the recipe", 409)
        # A {weights:Name} reference must name one of the selected entries.
        selected = {w["name"].strip().casefold() for w in weights}
        for name in weights_refs(recipe):
            if name.casefold() not in selected:
                fail(f"{recipe['name']} references {{weights:{name}}}, but '{name}' is not among its selected "
                     f"weights: pick that entry in the recipe (or fix the placeholder)", 409)
        present = []
        for weight in weights:
            check = await self.check_weight(weight["id"], recipe["host_id"])
            if check["state"] == "unset":
                fail(f"Weights '{weight['name']}' have no path on {host}: set it in the Weights tab", 409)
            if check["state"] == "missing":
                fail(f"Weights '{weight['name']}' not found on {host} at {check['location'] or check['path']}: "
                     f"copy them there or fix the path in the Weights tab", 409)
            # "unknown" (e.g. an agent too old to check): let the container report it.
            if check["state"] == "present":
                present.append(weight)
        for weight in present:
            await self._require_model_in_weights(recipe, weight, fail)

    async def _require_model_in_weights(self, recipe: dict, weight: dict, fail) -> None:
        """The weights folder exists - but the recipe's model must sit inside it. A drafter recipe mounts
        one parent folder and reads `model:` (and the drafter) from subfolders of it; registering the model
        folder itself instead of that parent mounts the weights one level too deep, and the engine then
        looks for /models/<name> inside itself and crashes (SGLang: "Repo id must be in the form ...").
        Catch that here with the fix, instead of letting the container start and fail."""
        weight_path = self.db.weight_path(weight["id"], recipe["host_id"]) or ""
        payload = self._payload(recipe)
        model = str(payload.get("model") or "").strip()
        mount_target = ""
        if recipe.get("runtime") == "docker":
            target = resolve_model_target(model, payload.get("volumes") or "")
            if target["kind"] != "volume":
                return  # a Hugging Face id or a path no mount covers: not a {weights} subfolder
            host_path = target["host_path"]
            for cont in _volume_host_paths(payload.get("volumes") or ""):
                cont = cont.rstrip("/")
                if (model == cont or model.startswith(cont + "/")) and len(cont) > len(mount_target):
                    mount_target = cont
        elif model.startswith(("/", "~")):
            host_path = model  # a native process reads the model straight from the host
        else:
            return
        root, full = os.path.normpath(weight_path), os.path.normpath(host_path)
        if full == root or not full.startswith(root + os.sep):
            return  # the weights folder itself (checked above) or a model outside it
        found, _ = await self._check_paths(recipe["host_id"], [host_path])
        d = found.get(host_path)
        if d is None or d["present"]:
            return  # present, or the host could not answer ("unknown"): let the container report it
        sub = full[len(root) + 1:]
        folder_name = root.rsplit("/", 1)[-1]
        host = self._host_name(recipe["host_id"])
        expected = d.get("expected") or host_path
        if sub.split("/", 1)[0] == folder_name:
            alternative = (f" Or point the recipe's model at the mount target '{mount_target}'."
                           if recipe.get("runtime") == "docker" and mount_target else "")
            fail(f"Weights '{weight['name']}' is the model folder itself ({weight_path}), but '{recipe['name']}' "
                 f"reads '{sub}' from inside it - so it looks for {expected}, which does not exist on {host}. "
                 f"Register the parent folder that contains '{folder_name}' (and its drafter) in the Weights tab "
                 f"and pick that entry in the recipe.{alternative}", 409)
        fail(f"The model of '{recipe['name']}' resolves to {expected}, which does not exist on {host}. "
             f"Check that the weights folder '{weight['name']}' contains '{sub}' and that the recipe's "
             f"model path and volumes match.", 409)

    async def _stop(self, recipe: dict, source: str, record: bool = True) -> str:
        target = self._target(recipe)
        status = (await self._statuses([recipe]))[recipe["id"]]
        if status["status"] not in RUNNING_STATES:
            msg = f"{recipe['name']} is not running"
            if status["status"] == "offline":
                msg = status.get("error") or f"Host {self._host_name(recipe['host_id'])} is offline"
            if record:
                self.db.add_event(source, "stop", status["status"] != "offline", msg, recipe["id"], target)
            return msg
        try:
            msg = await self._executor(recipe).stop(self._payload(recipe))
        except ActionError as e:
            self.db.add_event(source, "stop", False, e.message, recipe["id"], target)
            raise
        self.db.clear_running_version(recipe["id"])
        if record:
            self.db.add_event(source, "stop", True, msg, recipe["id"], target)
        return msg

    async def _stop_all(self, source: str, except_id: Optional[int] = None, host_id: Optional[int] = None,
                        keep_agents: bool = False) -> str:
        """Stop the running recipes; a failed stop does not abandon the others. When any stop failed,
        raises with the full balance (stopped / could not stop + reasons) so callers like switch do not
        start on top of models that are still running."""
        recipes = [r for r in self.db.list_recipes() if (host_id is None or r["host_id"] == host_id)
                   and not (keep_agents and r.get("kind") == "agent")]
        statuses = await self._statuses(recipes)
        offline = next((statuses[r["id"]] for r in recipes if statuses[r["id"]]["status"] == "offline"), None)
        if offline:
            # Cannot tell what is running (e.g. the Docker daemon is down): report it instead of
            # claiming "no other models running" and letting a switch start on top of them.
            raise ActionError(offline.get("error") or f"Host {self._host_name(host_id)} is offline", 502)
        stopped, failed = [], []
        for recipe in recipes:
            if recipe["id"] != except_id and statuses[recipe["id"]]["status"] in RUNNING_STATES:
                try:
                    await self._stop(recipe, source)
                    stopped.append(recipe["name"])
                except ActionError as e:
                    failed.append(f"{recipe['name']}: {e.message}")
        where = f" on {self._host_name(host_id)}" if host_id is not None else ""
        parts = ([f"Stopped {', '.join(stopped)}"] if stopped else []) + \
                ([f"could not stop: {'; '.join(failed)}"] if failed else [])
        if not parts:
            return f"No other models running{where}"
        msg = "; ".join(parts)
        if failed:
            raise ActionError(f"{msg}{where}", 502)
        return msg

    async def _drop_caches(self, source: str, host_id: int) -> str:
        name = self._host_name(host_id)
        try:
            ok, msg = await self.executor_for(host_id).drop_caches()
        except ActionError as e:
            ok, msg = False, e.message
        if len(self.db.list_hosts()) > 1:
            msg = f"{name}: {msg}"
        self.db.add_event(source, "drop_caches", ok, msg, target=name)
        return msg


def _image_match(images: list[dict], repo: str, tag: str) -> Optional[dict]:
    """The local image matching a recipe's reference: by tag, or - for a digest reference
    (repo@sha256:...) - by the digests the host reports for its images ("digests" from
    docker.list_images; hosts that do not report digests simply have none)."""
    same_repo = [i for i in images if i["repository"] == repo]
    mine = next((i for i in same_repo if i["tag"] == tag), None)
    if mine is None and tag.startswith("@"):
        mine = next((i for i in same_repo if f"{repo}{tag}" in (i.get("digests") or [])), None)
    return mine


def _norm_name(name: str) -> str:
    """Folder / model names compared loosely: "NVIDIA-Nemotron_VL" == "nvidia nemotron vl"."""
    return "".join(c for c in name.lower() if c.isalnum())


def _norm_path(path: str) -> str:
    """The canonical comparison form of a weights path (db.canon_weight_path): `~/models/x`,
    `/home/u/models/x` and `~/models/x/` are one folder - for discovery and adopt alike."""
    return canon_weight_path(path)


def _created(image: dict) -> datetime:
    """Creation time of a local image for comparisons; unknown values sort as oldest."""
    try:
        value = datetime.fromisoformat(image.get("created") or "")
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    except ValueError:
        return datetime.min.replace(tzinfo=timezone.utc)

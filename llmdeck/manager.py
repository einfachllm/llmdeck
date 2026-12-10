"""Model lifecycle across hosts: start / stop / restart / switch recipes, with status and health.

The Manager owns the rules (port conflicts, memory check, what "switch" stops, the activity log);
executors (executor.py) do the actual work on this machine or on a remote agent.
"""

import asyncio
import logging
import os
from collections import Counter
from datetime import datetime
from typing import Any, AsyncIterator, Optional

import httpx

from .db import Database, weights_ids_of
from .docker import Docker
from .executor import (RUNNING_STATES, ActionError, LocalExecutor, RemoteExecutor, _volume_host_paths,
                       resolve_model_target)
from .manager_inventory import InventoryMixin
from .manager_jobs import JobsMixin
from .processes import ProcessRunner
from .recipes import UnknownPlaceholderError, check_placeholders, uses_weights, weights_refs

log = logging.getLogger(__name__)

__all__ = ["ActionError", "Manager"]


class Manager(InventoryMixin, JobsMixin):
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


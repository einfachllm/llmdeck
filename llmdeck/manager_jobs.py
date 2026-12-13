"""Background job orchestration (transfers, weight copies, restarts, pull-first, resume) for Manager."""

import asyncio
import logging
import secrets
import time
from datetime import datetime
from typing import Any, Optional

from .db import weights_ids_of
from .executor import RUNNING_STATES, ActionError, LocalExecutor, _volume_host_paths

log = logging.getLogger(__name__)


class JobsMixin:
    """Hub-side background jobs mixed into Manager."""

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
        elif not (self.db.get_weight(state["weight_id"]) or {}).get("source"):
            self.db.set_weight_source(state["weight_id"], repo)  # the next host's download knows the repo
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

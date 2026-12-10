"""Recipe CRUD, copies, quick-create, import/export, lifecycle actions, logs, and background jobs."""

import asyncio
import re
from typing import Any, Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import PlainTextResponse, Response, StreamingResponse
from pydantic import ValidationError

from ..db import canon_weight_path, weights_ids_of
from ..executor import transport_of
from ..importer import ScriptImportError, import_script
from ..manager import ActionError
from ..recipefile import RecipeFileError, compact_recipe, dump_recipe_file, parse_recipe_file, recipe_from_file
from ..recipes import (FRAMEWORKS, GgufChoiceError, UnknownPlaceholderError, annotate_copies, build_run_argv,
                       check_placeholders, fill_weights, format_command, format_process_command, quick_recipe,
                       resolve_gguf, slug, synced_copy)
from ..schemas import CopyIn, CopyJobIn, DownloadJobIn, ImportIn, PullJobIn, QuickIn, RecipeIn, RestartJobIn
from ..script_check import check_script
from ..transfers import check_image, check_name, check_repo
from .deps import AppContext, hub_url


def register(app: FastAPI, ctx: AppContext) -> None:
    db, manager, health = ctx.db, ctx.manager, ctx.health

    def recipe_data(body: RecipeIn) -> dict:
        data = body.model_dump()
        data["host_id"] = ctx.get_host_or_404(body.host_id)["id"] if body.host_id else db.local_host_id()
        for wid in body.weights_ids or []:
            if not db.get_weight(wid):
                raise HTTPException(422, "The selected weights do not exist (any more)")
        return data

    def original_of(recipe_id: int) -> dict:
        """The recipe copies are made from: the recipe itself, or the original a copy came from."""
        r = ctx.get_recipe_or_404(recipe_id)
        return (db.get_recipe(r["copy_of"]) if r.get("copy_of") else None) or r

    def copy_hosts(original: dict, host_ids: list[int]) -> list[int]:
        for hid in host_ids:
            ctx.get_host_or_404(hid)
        if original["host_id"] in host_ids:
            raise HTTPException(422, "The original already runs on that host: pick other hosts")
        return list(dict.fromkeys(host_ids))

    def export_text(recipe: dict[str, Any], fmt: str) -> str:
        try:
            names = [w["name"] for w in (db.get_weight(wid) for wid in weights_ids_of(recipe)) if w]
            data = compact_recipe(recipe, names)
            return dump_recipe_file(data, fmt)
        except RecipeFileError as e:
            raise HTTPException(422, str(e))

    # ---- recipes CRUD --------------------------------------------------

    @app.get("/api/recipes")
    async def list_recipes():
        recipes = annotate_copies(await manager.recipes_with_status())
        findings = health.findings()
        for r in recipes:
            r["findings"] = [f for f in findings if f["recipe_id"] == r["id"]]
        return recipes

    @app.get("/api/recipes/{recipe_id}")
    async def get_recipe(recipe_id: int):
        return await manager.recipe_status(recipe_id)

    @app.post("/api/recipes", status_code=201)
    async def create_recipe(body: RecipeIn, request: Request):
        rid = db.create_recipe(recipe_data(body), by=ctx.actor(request))
        return db.get_recipe(rid)

    @app.put("/api/recipes/{recipe_id}")
    async def update_recipe(recipe_id: int, body: RecipeIn, request: Request):
        old = ctx.get_recipe_or_404(recipe_id)
        data = recipe_data(body)
        status = await manager.recipe_status(recipe_id)
        running = status["status"] in ("ready", "loading", "starting")
        if running and old["container_name"] != body.container_name:
            raise HTTPException(409, "Stop the model before renaming its container")
        if running and old["host_id"] != data["host_id"]:
            raise HTTPException(409, "Stop the model before moving it to another host")
        if running:
            # The running container/process keeps the settings it was started with: changing them
            # here would silently diverge from what runs. Metadata stays editable.
            for field in ("host_port", "container_port", "command", "args", "image", "env", "volumes",
                          "docker_args", "gpus", "model", "weights_id", "weights_ids", "framework", "runtime"):
                if old.get(field) != data.get(field):
                    raise HTTPException(409, f"Stop the model before changing {field} "
                                             "(the running container keeps the old settings)")
        # After the awaits above (a start may have begun meanwhile), with none before the write.
        pending = manager.pull_job_for(recipe_id)
        if pending and not pending["spec"].get("cancelled"):
            # It starts with what was pulled: another image or host would start something never pulled.
            for field in ("image", "host_id", "runtime"):
                if old.get(field) != data.get(field):
                    raise HTTPException(409, f"Wait until the image pull for this model is done (or stop it) "
                                             f"before changing its {field.replace('_id', '')}")
        db.update_recipe(recipe_id, data, by=ctx.actor(request))
        return db.get_recipe(recipe_id)

    @app.delete("/api/recipes/{recipe_id}", status_code=204)
    async def delete_recipe(recipe_id: int):
        r = ctx.get_recipe_or_404(recipe_id)
        status = await manager.recipe_status(recipe_id)
        if status["status"] in ("ready", "loading", "starting"):
            raise HTTPException(409, "Stop the model before deleting its recipe")
        db.delete_recipe(recipe_id)
        # The on-disk state (logs, exit code, stop marker) is keyed by container name: remove it so
        # a recipe created under the same name later does not inherit an old crash.
        if not any(x["container_name"] == r["container_name"] for x in db.list_recipes()):
            manager.local.procs.cleanup_state(r["container_name"])
        return Response(status_code=204)

    @app.post("/api/recipes/{recipe_id}/duplicate", status_code=201)
    async def duplicate_recipe(recipe_id: int):
        r = ctx.get_recipe_or_404(recipe_id)
        names = {x["name"] for x in db.list_recipes()}
        containers = {x["container_name"] for x in db.list_recipes()}
        i = 1
        while f"{r['name']} (copy {i})" in names or f"{r['container_name']}-copy{i}" in containers:
            i += 1
        r["name"] = f"{r['name']} (copy {i})"
        r["container_name"] = f"{r['container_name']}-copy{i}"
        return db.get_recipe(db.create_recipe(r))

    # ---- copies on other hosts -----------------------------------------

    @app.post("/api/recipes/{recipe_id}/copies/check")
    async def check_copies(recipe_id: int, body: CopyIn):
        """Per host: are the weights and the image there, who else uses the port, is there a copy already."""
        original = original_of(recipe_id)
        return {"original_id": original["id"], "hosts": await manager.copy_check(original, copy_hosts(original, body.host_ids))}

    @app.post("/api/recipes/{recipe_id}/copies", status_code=201)
    async def create_copies(recipe_id: int, body: CopyIn):
        """Put a copy of the recipe on each host (a host that has one already gets it updated). Copies keep
        their own name, container name and host; everything else follows the original on "Sync"."""
        original = original_of(recipe_id)
        created, updated = [], []
        for hid in copy_hosts(original, body.host_ids):
            recipes = db.list_recipes()
            existing = next((x for x in recipes if x["host_id"] == hid and x.get("copy_of") == original["id"]), None)
            if existing:
                if (await manager.recipe_status(existing["id"]))["status"] in ("ready", "loading", "starting"):
                    if not db.get_running_version(existing["id"]) and (prev := db.latest_version(existing["id"])):
                        db.set_running_version(existing["id"], prev["id"])
                db.update_recipe(existing["id"], synced_copy(existing, original))
                updated.append(db.get_recipe(existing["id"]))
                continue
            host = db.get_host(hid)["name"]
            names, containers = {x["name"].lower() for x in recipes}, {x["container_name"] for x in recipes}
            name, container, i = f"{original['name']} · {host}", f"{original['container_name']}-{slug(host)}", 2
            while name.lower() in names or container in containers:
                name, container = f"{original['name']} · {host} {i}", f"{original['container_name']}-{slug(host)}-{i}"
                i += 1
            rid = db.create_recipe(synced_copy({"name": name, "container_name": container, "host_id": hid,
                                                "pinned": False}, original))
            db.set_copy_of(rid, original["id"])
            created.append(db.get_recipe(rid))
        return {"created": created, "updated": updated}

    @app.post("/api/recipes/{recipe_id}/sync")
    async def sync_copies(recipe_id: int):
        """Give copies the original's current settings: all copies of an original, or just this copy.
        Running ones keep running with the old settings until restarted (listed in `running`)."""
        r = ctx.get_recipe_or_404(recipe_id)
        original = original_of(recipe_id)
        targets = [r] if original["id"] != r["id"] else [x for x in db.list_recipes() if x.get("copy_of") == r["id"]]
        statuses = {x["id"]: x["status"] for x in await manager.recipes_with_status()}
        updated, running = [], []
        for c in targets:
            is_running = statuses.get(c["id"]) in ("ready", "loading", "starting")
            if is_running and not db.get_running_version(c["id"]) and (prev := db.latest_version(c["id"])):
                db.set_running_version(c["id"], prev["id"])
            db.update_recipe(c["id"], synced_copy(c, original))
            updated.append(c["id"])
            if is_running:
                running.append(c["id"])
        return {"updated": updated, "running": running}

    @app.post("/api/recipes/{recipe_id}/unlink")
    async def unlink_copy(recipe_id: int):
        """Make a copy an original of its own: syncing no longer changes it."""
        ctx.get_recipe_or_404(recipe_id)
        db.set_copy_of(recipe_id, None)
        return db.get_recipe(recipe_id)

    # ---- background jobs -----------------------------------------------

    @app.post("/api/jobs/restart", status_code=202)
    async def restart_job(body: RestartJobIn, request: Request):
        """Restart several recipes (e.g. the copies of one) in the background: hosts in parallel."""
        for rid in body.recipe_ids:
            ctx.get_recipe_or_404(rid)
        return manager.start_restart_job(body.recipe_ids, ctx.actor(request), title=body.title)

    @app.post("/api/jobs/pull", status_code=202)
    async def pull_job(body: PullJobIn):
        """`docker pull` the image on each host at the same time; each host pulls from the registry itself."""
        try:
            image = check_image(body.image)
            return manager.start_transfer_job("pull", image, body.host_ids)
        except ValueError as e:
            raise HTTPException(422, str(e))
        except ActionError as e:
            raise HTTPException(e.status_code, e.message)

    @app.post("/api/jobs/copy", status_code=202)
    async def copy_job(body: CopyJobIn, request: Request):
        """Copy registered weights to these hosts, host to host over the network, checked with SHA-256."""
        ctx.get_weight_or_404(body.weight_id)
        try:
            return manager.start_copy_job(body.weight_id, body.host_ids, hub_url(request, transport_of))
        except ActionError as e:
            raise HTTPException(e.status_code, e.message)

    @app.post("/api/jobs/download", status_code=202)
    async def download_job(body: DownloadJobIn, request: Request):
        """Download Hugging Face weights on each host into its model dir (DGXM_MODEL_DIR) and register the
        folders in the Weights tab. Gated models need HF_TOKEN in that host's .env."""
        if body.weight_id is not None:
            ctx.get_weight_or_404(body.weight_id)
        try:
            repo, name = check_repo(body.repo), check_name(body.name) if body.name.strip() else ""
            return manager.start_transfer_job("download", repo, body.host_ids, name, body.weight_id,
                                              once=body.once, hub_url=hub_url(request, transport_of))
        except ValueError as e:
            raise HTTPException(422, str(e))
        except ActionError as e:
            raise HTTPException(e.status_code, e.message)

    @app.get("/api/jobs")
    async def list_jobs():
        return list(reversed(manager.jobs.values()))

    @app.get("/api/jobs/{job_id}")
    async def get_job(job_id: str):
        job = manager.jobs.get(job_id)
        if not job:
            raise HTTPException(404, "Job not found (jobs are kept until the manager restarts)")
        return job

    # ---- quick recipe, preview, import, export -------------------------

    @app.post("/api/recipes/quick")
    async def quick(body: QuickIn):
        """Create a model recipe in one step: the settings of an existing recipe (or a preset), other
        weights, a name, port and served model name filled in. With save=false only the draft."""
        host_id = ctx.get_host_or_404(body.host_id)["id"] if body.host_id else db.local_host_id()
        recipes = db.list_recipes()
        if body.base_recipe_id:
            base = ctx.get_recipe_or_404(body.base_recipe_id)
        else:
            preset = FRAMEWORKS[body.framework]
            base = {**preset, "framework": body.framework, "model": "",
                    "gpus": "all" if preset["runtime"] == "docker" else ""}

        weight, path = None, ""
        if body.weights_id:
            weight = db.get_weight(body.weights_id)
            if not weight:
                raise HTTPException(422, "The selected weights do not exist (any more)")
            path = weight["locations"].get(host_id, "")
        elif body.path:
            path = body.path
            weight = next((w for w in db.list_weights()
                           if canon_weight_path(w["locations"].get(host_id, "")) == canon_weight_path(path)), None)
        folder = path.rstrip("/").rsplit("/", 1)[-1]
        default_name = (weight["name"] if weight else re.sub(r"\.gguf$", "", folder, flags=re.I) if path
                        else body.model.rstrip("/").rsplit("/", 1)[-1])
        names = {r["name"].lower() for r in recipes}
        name, i = body.name or default_name, 2
        while name.lower() in names:
            name, i = f"{body.name or default_name} {i}", i + 1
        try:
            r, notes = quick_recipe(base, name=name, weights=bool(path or weight), model=body.model,
                                    context=body.context)
        except ValueError as e:
            raise HTTPException(422, str(e))

        if body.port:
            port = body.port
        elif base.get("id") and base.get("host_id") == host_id:
            port = base["host_port"]
            notes.append(f"Port {port} as “{base['name']}”: Switch to swaps them, the endpoint stays the same.")
        else:
            used, port = {x["host_port"] for x in recipes if x["host_id"] == host_id}, 8100
            while port in used:
                port += 1
        containers, container, i = {x["container_name"] for x in recipes}, slug(name), 2
        while container in containers:
            container, i = f"{slug(name)}-{i}", i + 1
        r.update(host_id=host_id, host_port=port, container_name=container,
                 description=f"Settings from {base['name'] if base.get('id') else base['label']}.")
        try:
            data = recipe_data(RecipeIn(**r))
        except ValidationError as e:
            raise HTTPException(422, "; ".join(err["msg"] for err in e.errors()))

        preview = fill_weights(data, path or None)
        try:
            check_placeholders(preview)
            preview = await asyncio.to_thread(resolve_gguf, preview)
        except (UnknownPlaceholderError, GgufChoiceError) as e:
            raise HTTPException(422, str(e))
        command = (format_process_command(preview) if data["runtime"] == "process"
                   else format_command(build_run_argv(preview)))
        if path and not weight:
            notes.insert(0, f"“{folder}” will be registered in the Weights tab.")
        elif weight and not path:
            notes.insert(0, "These weights have no path on this host yet: set it in the Weights tab.")
        if not body.save:
            return {"recipe": data, "command": command, "notes": notes}

        if path and not weight:
            base_name = re.sub(r"\.gguf$", "", folder, flags=re.I) or "model"
            wname, i = base_name, 2
            existing = {w["name"].lower(): w for w in db.list_weights()}
            while wname.lower() in existing and host_id in existing[wname.lower()]["locations"]:
                wname, i = f"{base_name} {i}", i + 1
            if wname.lower() in existing:
                weight = existing[wname.lower()]
                db.set_weight_location(weight["id"], host_id, path)
            else:
                weight = db.get_weight(db.create_weight(wname, "", {host_id: path}))
        data["weights_id"] = weight["id"] if weight else None
        data["weights_ids"] = [weight["id"]] if weight else []
        return {"recipe": db.get_recipe(db.create_recipe(data)), "command": command, "notes": notes}

    @app.post("/api/recipes/preview")
    async def preview(body: RecipeIn, recipe_id: Optional[int] = None):
        recipe = body.model_dump()
        if recipe_id is not None:
            recipe["id"] = recipe_id  # an edited recipe's label, as `start` would set it
        host_id = body.host_id or db.local_host_id()
        entries = []
        for wid in body.weights_ids or []:
            w = db.get_weight(wid)
            if w:
                entries.append({"name": w["name"], "path": db.weight_path(wid, host_id) or ""})
        recipe = fill_weights(recipe, entries)
        try:
            check_placeholders(recipe)
            recipe = await asyncio.to_thread(resolve_gguf, recipe)
        except (UnknownPlaceholderError, GgufChoiceError) as e:
            raise HTTPException(422, str(e))
        if body.runtime == "process":
            return {"command": format_process_command(recipe)}
        return {"command": format_command(build_run_argv(recipe))}

    @app.post("/api/recipes/import/check")
    async def check_import(body: ImportIn):
        """Static review of a script before importing it. Nothing is executed."""
        if parse_recipe_file(body.text) is not None:
            return {"count": 0, "findings": []}
        return check_script(body.text)

    @app.post("/api/recipes/import")
    async def import_recipe(body: ImportIn):
        """Parse a starter script, `docker run` command or compact JSON/YAML recipe into a draft."""
        data = parse_recipe_file(body.text)
        if data is not None:
            try:
                recipe, warnings = recipe_from_file(data, db.list_weights())
            except RecipeFileError as e:
                raise HTTPException(422, str(e))
            result = {"recipe": recipe, "warnings": warnings, "docker_argv": None, "process_argv": None,
                      "skipped_calls": [], "check": {"count": 0, "findings": []}}
        else:
            check = check_script(body.text)
            blocking = [f for f in check["findings"] if not f["skipped"]]
            if blocking and not body.trust:
                raise HTTPException(422, "The script contains risky calls. Review them and confirm that you trust the script.")
            try:
                result = await import_script(body.text)
            except ScriptImportError as e:
                raise HTTPException(422, str(e))
            result["check"] = check
            if blocking:
                db.add_event("user", "import", True, "Imported a script with risky calls after confirmation:\n"
                             + "\n".join(f"line {f['line']}: {f['message']}" for f in blocking))
        recipe = result["recipe"]
        existing = db.list_recipes()
        names = {r["name"] for r in existing}
        containers = {r["container_name"] for r in existing}
        base, i = recipe["name"], 2
        while recipe["name"] in names:
            recipe["name"], i = f"{base} ({i})", i + 1
        if recipe["container_name"] in containers:
            base, i = recipe["container_name"], 2
            while recipe["container_name"] in containers:
                recipe["container_name"], i = f"{base}-{i}", i + 1
            result["warnings"].append(f"Container name changed to {recipe['container_name']} (already used)")
        return result

    @app.get("/api/recipes/{recipe_id}/export")
    async def export_recipe(recipe_id: int, format: str = "yaml"):
        """The saved recipe as a compact JSON/YAML file (omitted settings come from its preset)."""
        fmt = format.strip().lower()
        text = export_text(ctx.get_recipe_or_404(recipe_id), fmt)
        return Response(text, media_type="application/json" if fmt == "json" else "text/yaml")

    @app.post("/api/recipes/export")
    async def export_recipe_body(body: RecipeIn, recipe_id: Optional[int] = None, format: str = "yaml"):
        """Export the editor's current settings, also before the recipe is saved."""
        recipe = body.model_dump()
        if recipe_id is not None:
            recipe["id"] = recipe_id
        fmt = format.strip().lower()
        text = export_text(recipe, fmt)
        return Response(text, media_type="application/json" if fmt == "json" else "text/yaml")

    # ---- recipe lifecycle & logs ---------------------------------------

    @app.post("/api/recipes/{recipe_id}/start")
    async def start(recipe_id: int, request: Request, force: bool = False):
        return {"message": await manager.start(recipe_id, ctx.actor(request), force=force)}

    @app.post("/api/recipes/{recipe_id}/stop")
    async def stop(recipe_id: int, request: Request):
        return {"message": await manager.stop(recipe_id, ctx.actor(request))}

    @app.post("/api/recipes/{recipe_id}/restart")
    async def restart(recipe_id: int, request: Request, force: bool = False):
        return {"message": await manager.restart(recipe_id, ctx.actor(request), force=force)}

    @app.post("/api/recipes/{recipe_id}/switch")
    async def switch(recipe_id: int, request: Request):
        return {"message": await manager.switch(recipe_id, ctx.actor(request))}

    @app.get("/api/recipes/{recipe_id}/logs", response_class=PlainTextResponse)
    async def logs(recipe_id: int, tail: int = 500):
        r = ctx.get_recipe_or_404(recipe_id)
        return await manager.logs(r, tail=max(1, min(tail, 20000)))

    @app.get("/api/recipes/{recipe_id}/logs/stream")
    async def logs_stream(recipe_id: int, tail: int = 200):
        r = ctx.get_recipe_or_404(recipe_id)

        async def events():
            async for line in manager.follow_logs(r, tail=max(0, min(tail, 20000))):
                yield f"data: {ctx.sse_text(line)}\n\n"
            yield "event: end\ndata: \n\n"

        return StreamingResponse(events(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


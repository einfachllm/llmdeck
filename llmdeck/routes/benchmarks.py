"""Recipe version history and saved benchmark routes."""

from typing import Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import Response

from .. import benchmark as bench
from ..db import VERSIONED_FIELDS
from ..schemas import BenchmarkIn, NoteIn
from ..versions import diff_snapshots
from .deps import AppContext


def register(app: FastAPI, ctx: AppContext) -> None:
    db, manager = ctx.db, ctx.manager
    bench_hosts: set[int] = set()  # hosts with a benchmark running: two at once would measure each other

    def get_version_or_404(recipe_id: int, version: int) -> dict:
        ctx.get_recipe_or_404(recipe_id)
        v = db.get_version(recipe_id, version)
        if not v:
            raise HTTPException(404, "Version not found")
        return v

    def get_benchmark_or_404(benchmark_id: int) -> dict:
        b = db.get_benchmark(benchmark_id)
        if not b:
            raise HTTPException(404, "Benchmark not found")
        return b

    # ---- recipe versions -----------------------------------------------

    @app.get("/api/recipes/{recipe_id}/versions")
    async def list_versions(recipe_id: int):
        """Every version of the recipe's settings, newest first, with what each one changed."""
        ctx.get_recipe_or_404(recipe_id)
        versions = db.list_versions(recipe_id)
        benchmarks = db.list_benchmarks(recipe_id, limit=1000)
        for i, v in enumerate(versions):
            older = versions[i + 1]["snapshot"] if i + 1 < len(versions) else {}
            v["changed"] = [d["field"] for d in diff_snapshots(older, v["snapshot"])] if older else []
            v["benchmarks"] = sum(1 for b in benchmarks if b["version"] == v["version"])
        return versions

    @app.get("/api/recipes/{recipe_id}/versions/{version}")
    async def get_version(recipe_id: int, version: int):
        return get_version_or_404(recipe_id, version)

    @app.get("/api/recipes/{recipe_id}/versions/{a}/diff/{b}")
    async def diff_versions(recipe_id: int, a: int, b: int):
        va, vb = get_version_or_404(recipe_id, a), get_version_or_404(recipe_id, b)
        return {"from": a, "to": b, "changes": diff_snapshots(va["snapshot"], vb["snapshot"])}

    @app.put("/api/recipes/{recipe_id}/versions/{version}")
    async def note_version(recipe_id: int, version: int, body: NoteIn):
        get_version_or_404(recipe_id, version)
        db.set_version_note(recipe_id, version, body.note.strip())
        return db.get_version(recipe_id, version)

    @app.post("/api/recipes/{recipe_id}/versions/{version}/restore")
    async def restore_version(recipe_id: int, version: int, request: Request):
        """Put the settings of an older version back (as a new version, so nothing is lost)."""
        old = ctx.get_recipe_or_404(recipe_id)
        v = get_version_or_404(recipe_id, version)
        if (await manager.recipe_status(recipe_id))["status"] in ("ready", "loading", "starting"):
            raise HTTPException(409, "Stop the model before restoring an older version")
        pending = manager.pull_job_for(recipe_id)
        if pending and not pending["spec"].get("cancelled"):
            raise HTTPException(409, "Wait until the image pull for this model is done (or stop it) first")
        data = {**old, **{f: v["snapshot"][f] for f in VERSIONED_FIELDS if f in v["snapshot"]}}
        if not db.get_host(data["host_id"]):
            raise HTTPException(409, "The host of that version no longer exists")
        for wid in data.get("weights_ids") or []:
            if not db.get_weight(wid):
                raise HTTPException(409, "That version uses weights that no longer exist")
        db.update_recipe(recipe_id, data, note=f"restored from v{version}", by=ctx.actor(request), force_version=True)
        return db.get_recipe(recipe_id)

    # ---- benchmarks ----------------------------------------------------

    @app.post("/api/recipes/{recipe_id}/benchmarks", status_code=201)
    async def run_benchmark(recipe_id: int, body: BenchmarkIn, request: Request):
        """Measure the running model and keep the result with the recipe version it ran with."""
        recipe, endpoint, served = await ctx.ready_model_target(recipe_id)
        if not served:
            raise HTTPException(422, "The recipe has no served model name (--served-model-name)")
        host_id = recipe.get("host_id") or db.local_host_id()
        if host_id in bench_hosts:
            raise HTTPException(409, "A benchmark is already running on this host")
        bench_hosts.add(host_id)
        try:
            # Record the version the engine is actually running (survives syncing a running copy).
            version = db.get_running_version(recipe_id) or db.latest_version(recipe_id)
            reasoning = (body.reasoning_effort or "").strip() or None
            try:
                summary, agents = await bench.run_benchmark(endpoint, served, body.prompt.strip(), body.agents,
                                                            body.max_tokens, body.warmup,
                                                            api=body.api, reasoning_effort=reasoning)
            except (bench.BenchmarkError, ValueError) as e:
                raise HTTPException(502, str(e))
        finally:
            bench_hosts.discard(host_id)
        host = db.get_host(host_id)
        params = {"prompt": body.prompt.strip(), "agents": body.agents, "max_tokens": body.max_tokens,
                  "warmup": body.warmup, "model": served, "api": body.api}
        if reasoning:
            params["reasoning_effort"] = reasoning
        bid = db.add_benchmark(recipe, version, (host or {}).get("name", ""), params, summary, agents,
                               body.note.strip(), ctx.actor(request))
        return db.get_benchmark(bid)

    @app.get("/api/benchmarks")
    async def list_benchmarks(recipe_id: Optional[int] = None, limit: int = 200):
        return db.list_benchmarks(recipe_id, max(1, min(limit, 1000)))

    # Registered before /{benchmark_id}: "compare" must not be read as an id.
    @app.get("/api/benchmarks/compare")
    async def compare_benchmarks(a: int, b: int):
        """Two saved runs side by side: metric deltas, what is unfair about the comparison, and which
        recipe settings differ between the versions they ran with."""
        ba, bb = get_benchmark_or_404(a), get_benchmark_or_404(b)
        va = db.get_version_by_id(ba["version_id"]) if ba["version_id"] else None
        vb = db.get_version_by_id(bb["version_id"]) if bb["version_id"] else None
        result = bench.compare(ba, bb)
        result.update(a=ba, b=bb, config_changes=(diff_snapshots(va["snapshot"], vb["snapshot"])
                                                  if va and vb else None))
        return result

    @app.get("/api/benchmarks/{benchmark_id}")
    async def get_benchmark(benchmark_id: int):
        return get_benchmark_or_404(benchmark_id)

    @app.put("/api/benchmarks/{benchmark_id}")
    async def note_benchmark(benchmark_id: int, body: NoteIn):
        get_benchmark_or_404(benchmark_id)
        db.set_benchmark_note(benchmark_id, body.note.strip())
        return db.get_benchmark(benchmark_id)

    @app.delete("/api/benchmarks/{benchmark_id}", status_code=204)
    async def delete_benchmark(benchmark_id: int):
        get_benchmark_or_404(benchmark_id)
        db.delete_benchmark(benchmark_id)
        return Response(status_code=204)


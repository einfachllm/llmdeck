"""Model weights inventory, discovery, adoption, and per-host path routes."""

import sqlite3

from fastapi import FastAPI, HTTPException
from fastapi.responses import Response

from ..db import WeightExists
from ..manager import ActionError
from ..schemas import AdoptIn, WeightIn, WeightPathIn
from .deps import AppContext


def register(app: FastAPI, ctx: AppContext) -> None:
    db, manager = ctx.db, ctx.manager

    def weight_locations(body: WeightIn) -> dict[int, str]:
        for host_id in body.locations:
            ctx.get_host_or_404(host_id)
        return body.locations

    @app.get("/api/weights")
    async def list_weights(check: bool = True):
        """Registered weights; with check (default) also whether each host's path exists."""
        if not check:
            return {"weights": db.list_weights()}
        return await manager.weights_overview()

    @app.post("/api/weights", status_code=201)
    async def create_weight(body: WeightIn):
        try:
            wid = db.create_weight(body.name, body.source, weight_locations(body))
        except WeightExists as e:
            raise HTTPException(409, str(e))
        except sqlite3.IntegrityError:
            raise HTTPException(409, f"Weights named '{body.name}' already exist")
        return db.get_weight(wid)

    @app.put("/api/weights/{weight_id}")
    async def update_weight(weight_id: int, body: WeightIn):
        ctx.get_weight_or_404(weight_id)
        try:
            db.update_weight(weight_id, body.name, body.source, weight_locations(body))
        except WeightExists as e:
            raise HTTPException(409, str(e))
        except sqlite3.IntegrityError:
            raise HTTPException(409, f"Weights named '{body.name}' already exist")
        return db.get_weight(weight_id)

    @app.get("/api/weights/discover")
    async def discover_weights():
        """Search every host's model dirs (DGXM_MODEL_DIR) and match the folders to registered weights."""
        return await manager.discover_weights()

    @app.post("/api/weights/adopt")
    async def adopt_weights(body: AdoptIn):
        """Put recipes that mount their model folder directly onto a registered weights entry."""
        try:
            return manager.adopt_weights(body.recipe_ids, body.name)
        except WeightExists as e:
            raise HTTPException(409, str(e))
        except ActionError as e:
            raise HTTPException(e.status_code, e.message)

    @app.put("/api/weights/{weight_id}/hosts/{host_id}")
    async def set_weight_path(weight_id: int, host_id: int, body: WeightPathIn):
        """Set (or, with an empty path, remove) the path of one entry on one host."""
        ctx.get_weight_or_404(weight_id)
        ctx.get_host_or_404(host_id)
        path = body.path.strip()
        if ":" in path or "\n" in path:
            raise HTTPException(422, "a path may not contain ':' or line breaks (it becomes a docker volume)")
        try:
            db.set_weight_location(weight_id, host_id, path)
        except WeightExists as e:
            raise HTTPException(409, str(e))
        return await manager.check_weight(weight_id, host_id)

    @app.get("/api/weights/{weight_id}/hosts/{host_id}")
    async def check_weight(weight_id: int, host_id: int):
        """Whether an entry has a path on a host and whether it exists there (the recipe editor asks
        this when the host or the weights change)."""
        ctx.get_weight_or_404(weight_id)
        ctx.get_host_or_404(host_id)
        return await manager.check_weight(weight_id, host_id)

    @app.delete("/api/weights/{weight_id}", status_code=204)
    async def delete_weight(weight_id: int):
        w = ctx.get_weight_or_404(weight_id)
        if w["recipe_ids"]:
            n = len(w["recipe_ids"])
            raise HTTPException(409, f"{n} recipe{'s use' if n != 1 else ' uses'} these weights: pick other weights there first")
        db.delete_weight(weight_id)
        return Response(status_code=204)


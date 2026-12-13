"""The recipe catalog (ready-made example recipes) and the weights check before a start."""

import asyncio
from typing import Optional

from fastapi import FastAPI, HTTPException, Request

from .. import catalog
from ..db import weights_ids_of
from .deps import AppContext


def register(app: FastAPI, ctx: AppContext) -> None:
    db, manager = ctx.db, ctx.manager

    @app.get("/api/catalog")
    async def list_catalog():
        """The example recipes that ship with LLMDeck, and whether each is in the library already."""
        return catalog.entries(db)

    @app.post("/api/catalog/{file}", status_code=201)
    async def add_from_catalog(file: str, request: Request, host_id: Optional[int] = None):
        """Put one example into the library (on this machine, or on host_id)."""
        if host_id is not None:
            ctx.get_host_or_404(host_id)
        try:
            rid = catalog.add(db, file, host_id)
        except KeyError:
            raise HTTPException(404, f"No example recipe {file}")
        except ValueError as e:
            raise HTTPException(409, str(e))
        db.add_event(ctx.actor(request), "recipe", True, f"Added {db.get_recipe(rid)['name']} from the catalog",
                     target=db.get_recipe(rid)["name"])
        return db.get_recipe(rid)

    @app.get("/api/recipes/{recipe_id}/weights")
    async def recipe_weights(recipe_id: int):
        """Before a start: is each weights entry of the recipe on its host, and which online hosts have it
        (to copy from)? state: present, missing, unset or unknown."""
        recipe = ctx.get_recipe_or_404(recipe_id)
        hosts = [h for h in db.list_hosts() if h["id"] != recipe["host_id"]]
        out = []
        for wid in weights_ids_of(recipe):
            w = db.get_weight(wid)
            if w is None:
                continue
            here = await manager.check_weight(wid, recipe["host_id"])
            elsewhere = []
            if here["state"] != "present":
                others = [h for h in hosts if h["id"] in w["locations"]]
                checks = await asyncio.gather(*(manager.check_weight(wid, h["id"]) for h in others))
                elsewhere = [c["host_id"] for c in checks if c["state"] == "present"]
            out.append({"weight_id": wid, "name": w["name"], "source": w["source"], "state": here["state"],
                        "path": here["path"], "location": here["location"], "present_on": elsewhere})
        return out

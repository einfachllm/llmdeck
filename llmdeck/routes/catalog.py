"""The recipe catalog (ready-made example recipes) and the preflight / weights check before a start."""

import asyncio
import os
from typing import Optional

from fastapi import FastAPI, HTTPException, Request

from .. import catalog
from ..db import weights_ids_of
from ..docker import split_image
from ..recipes import secret_names
from .deps import AppContext

# Env vars that are commonly optional (e.g. public models work without HF_TOKEN).
_OPTIONAL_ENV = frozenset({"HF_TOKEN", "TENSORFOLD_API_KEY"})


def register(app: FastAPI, ctx: AppContext) -> None:
    db, manager = ctx.db, ctx.manager

    async def _weights_status(recipe: dict) -> list[dict]:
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
        return await _weights_status(recipe)

    @app.get("/api/recipes/{recipe_id}/preflight")
    async def recipe_preflight(recipe_id: int):
        """Everything a user should know before starting a recipe: missing weights, unset secrets in .env,
        local-only Docker image, native process inside Docker, and catalog setup notes."""
        recipe = ctx.get_recipe_or_404(recipe_id)
        weights = await _weights_status(recipe)
        host = db.get_host(recipe["host_id"])
        is_local = bool(host and not host.get("url"))
        dockerized = catalog.in_docker()
        native_in_docker = bool(recipe.get("runtime") == "process" and is_local and dockerized)

        missing_env: list[str] = []
        optional_missing_env: list[str] = []
        if is_local:
            for key in secret_names(recipe):
                if not os.environ.get(key):
                    if key in _OPTIONAL_ENV:
                        optional_missing_env.append(key)
                    else:
                        missing_env.append(key)

        local_image_only = False
        image = (recipe.get("image") or "").strip()
        if recipe.get("runtime", "docker") == "docker" and image:
            repo, _ = split_image(image)
            if "/" not in repo:
                img = await manager.image_status(image, recipe["host_id"])
                local_image_only = img.get("state") == "missing"

        cat_entry = catalog.entry_for_name(recipe.get("name") or "")
        return {
            "weights": weights,
            "missing_env": missing_env,
            "optional_missing_env": optional_missing_env,
            "in_docker": dockerized,
            "native_in_docker": native_in_docker,
            "local_image_only": local_image_only,
            "image": image,
            "requires": cat_entry["requires"] if cat_entry else [],
        }

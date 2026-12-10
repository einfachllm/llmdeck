"""Host, Docker image, and model weights inventory helpers mixed into Manager."""

import asyncio
from datetime import datetime, timezone
from typing import Any, Optional

from .db import canon_weight_path, weights_ids_of
from .docker import split_image
from .executor import ActionError, agent_payload_recipe, resolve_model_target, transport_of
from .recipes import fill_weights, is_weights_ref, model_mount, use_weights_mount, uses_weights


def _image_match(images: list[dict], repo: str, tag: str) -> Optional[dict]:
    """The local image matching a recipe's reference: by tag, or - for a digest reference
    (repo@sha256:...) - by the digests the host reports for its images."""
    same_repo = [i for i in images if i["repository"] == repo]
    mine = next((i for i in same_repo if i["tag"] == tag), None)
    if mine is None and tag.startswith("@"):
        mine = next((i for i in same_repo if f"{repo}{tag}" in (i.get("digests") or [])), None)
    return mine


def _norm_name(name: str) -> str:
    """Folder / model names compared loosely: "NVIDIA-Nemotron_VL" == "nvidia nemotron vl"."""
    return "".join(c for c in name.lower() if c.isalnum())


def _norm_path(path: str) -> str:
    """The canonical comparison form of a weights path (db.canon_weight_path)."""
    return canon_weight_path(path)


def _created(image: dict) -> datetime:
    """Creation time of a local image for comparisons; unknown values sort as oldest."""
    try:
        value = datetime.fromisoformat(image.get("created") or "")
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    except ValueError:
        return datetime.min.replace(tzinfo=timezone.utc)


class InventoryMixin:
    """Hosts, Docker images, model presence, and weights registry operations for Manager."""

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

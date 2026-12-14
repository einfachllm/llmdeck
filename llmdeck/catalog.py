"""The recipe catalog: the ready-made example recipes that ship with LLMDeck.

A fresh install starts with every example model in its library, so the first step is pressing Start.
The catalog also lists the examples that are not in the library (yet), to add them later with one click.
The files come from examples/recipes in a checkout, or from the packaged copy in llmdeck/seed after a
pip install (tests/test_packaging.py keeps the two identical).
"""

from pathlib import Path
from typing import Any, Optional

from .db import Database
from .recipefile import RecipeFileError, parse_recipe_file, recipe_from_file
from .recipes import FRAMEWORKS

EXAMPLES_DIR = Path(__file__).resolve().parent.parent / "examples" / "recipes"
PACKAGED_DIR = Path(__file__).resolve().parent / "seed"


def in_docker() -> bool:
    """True when LLMDeck itself runs inside a Docker container (native host binaries are unavailable)."""
    return Path("/.dockerenv").exists()


def catalog_dir() -> Optional[Path]:
    for d in (EXAMPLES_DIR, PACKAGED_DIR):
        if d.is_dir() and any(d.glob("*.yaml")):
            return d
    return None


def _weight_names(data: dict[str, Any]) -> list[str]:
    raw = data.get("weights")
    return [str(n).strip() for n in (raw if isinstance(raw, (list, tuple)) else [raw]) if str(n or "").strip()]


def _weight_sources(data: dict[str, Any]) -> dict[str, str]:
    raw = data.get("weights_sources")
    if not isinstance(raw, dict):
        return {}
    return {str(k).strip(): str(v).strip() for k, v in raw.items() if str(k or "").strip() and str(v or "").strip()}


def _requires(data: dict[str, Any]) -> list[str]:
    raw = data.get("requires")
    if not raw:
        return []
    items = raw if isinstance(raw, (list, tuple)) else [raw]
    return [str(x).strip() for x in items if str(x or "").strip()]


def _runtime_of(data: dict[str, Any]) -> str:
    fw = str(data.get("framework") or "custom").strip().lower()
    return str(data.get("runtime") or FRAMEWORKS.get(fw, {}).get("runtime") or "docker").strip().lower()


def _load(path: Path) -> Optional[dict[str, Any]]:
    try:
        data = parse_recipe_file(path.read_text())
    except (OSError, RecipeFileError):
        return None
    return data if data and data.get("name") else None


def entries(db: Optional[Database] = None) -> list[dict[str, Any]]:
    """Every example recipe, with whether a recipe of that name is already in the library."""
    d = catalog_dir()
    if d is None:
        return []
    have = {str(r["name"]).lower() for r in db.list_recipes()} if db else set()
    out = []
    for path in sorted(d.glob("*.yaml")):
        data = _load(path)
        if data is None:
            continue
        out.append({
            "file": path.name,
            "name": str(data["name"]),
            "description": str(data.get("description") or ""),
            "framework": str(data.get("framework") or "custom"),
            "runtime": _runtime_of(data),
            "kind": str(data.get("kind") or "model"),
            "weights": _weight_names(data),
            "weights_sources": _weight_sources(data),
            "requires": _requires(data),
            "local_image": bool(data.get("local_image")),
            "est_memory_gb": data.get("est_memory_gb"),
            "host_port": data.get("host_port") or data.get("port"),
            "added": str(data["name"]).lower() in have,
        })
    return out


def entry_for_name(name: str) -> Optional[dict[str, Any]]:
    """Return the catalog entry matching a recipe name (case-insensitive), or None."""
    target = (name or "").strip().lower()
    if not target:
        return None
    return next((e for e in entries() if e["name"].lower() == target), None)


def add(db: Database, file: str, host_id: Optional[int] = None) -> int:
    """Put one example into the library (registering the weights entries it names). Returns the recipe id.
    Raises KeyError for an unknown file and ValueError when a recipe of that name exists already."""
    d = catalog_dir()
    path = (d / file) if d and "/" not in file and "\\" not in file else None
    data = _load(path) if path and path.suffix == ".yaml" and path.is_file() else None
    if data is None:
        raise KeyError(file)
    if any(str(r["name"]).lower() == str(data["name"]).lower() for r in db.list_recipes()):
        raise ValueError(f"A recipe named “{data['name']}” is already in your library")
    existing = {str(w["name"]).lower() for w in db.list_weights()}
    sources = {k.lower(): v for k, v in _weight_sources(data).items()}
    for name in _weight_names(data):
        if name.lower() not in existing:
            db.create_weight(name, sources.get(name.lower(), ""), {})
            existing.add(name.lower())
    recipe, _ = recipe_from_file(data, db.list_weights())
    recipe["host_id"] = host_id or db.local_host_id()
    # Two examples may name the same container (e.g. one model on two engines): keep each one unique.
    taken = {str(r["container_name"]) for r in db.list_recipes()}
    base, n = recipe["container_name"], 2
    while recipe["container_name"] in taken:
        recipe["container_name"], n = f"{base}-{n}", n + 1
    return db.create_recipe(recipe)


def seed(db: Database) -> None:
    """On a fresh database, add every example model (agents stay in the catalog: they need secrets,
    and native-process recipes stay in the catalog when LLMDeck itself runs inside Docker)."""
    if db.list_recipes():
        return
    dockerized = in_docker()
    for entry in entries():
        if entry["kind"] != "model":
            continue
        if dockerized and entry["runtime"] == "process":
            continue
        try:
            add(db, entry["file"])
        except (KeyError, ValueError, RecipeFileError):
            continue

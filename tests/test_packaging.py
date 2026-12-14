"""A pip install must seed like a checkout: the wheel ships no examples/ folder, so the seed example
travels inside the package (llmdeck/seed/, package-data in pyproject.toml). These tests keep
the packaged copy identical to the published example and prove the fallback works when the repo path
is absent - the situation after `pip install .`.
"""

import os
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

from llmdeck import catalog, main
from llmdeck.db import Database

ROOT = Path(__file__).resolve().parent.parent
PUBLISHED = ROOT / "examples" / "recipes"
PACKAGED = ROOT / "llmdeck" / "seed"
EXAMPLE_MODELS = 11  # the example .yaml files that are models (the agent stays in the catalog)


def test_the_packaged_catalog_is_the_published_examples():
    published = sorted(p.name for p in PUBLISHED.glob("*.yaml"))
    assert sorted(p.name for p in PACKAGED.glob("*.yaml")) == published, "copy examples/recipes/*.yaml to llmdeck/seed/"
    for name in published:
        assert (PACKAGED / name).read_bytes() == (PUBLISHED / name).read_bytes(), f"llmdeck/seed/{name} drifted - copy it again"


def test_the_wheel_configuration_ships_the_seed():
    # Cheap guard for the package-data wiring; the real build is the opt-in test below.
    text = (ROOT / "pyproject.toml").read_text()
    assert '"seed/*"' in text, "pyproject.toml package-data no longer ships llmdeck/seed/"


def test_seed_falls_back_to_the_packaged_copy(tmp_path, monkeypatch):
    """No examples/ folder (pip install): the packaged copies seed every example model and its weights."""
    monkeypatch.setattr(catalog, "EXAMPLES_DIR", tmp_path / "no-such-folder")
    monkeypatch.setattr(catalog, "in_docker", lambda: False)
    db = Database(tmp_path / "m.db")
    main.seed_examples(db)
    recipes = {r["name"]: r for r in db.list_recipes()}
    assert len(recipes) == EXAMPLE_MODELS and "qwen3.8-mtp" in recipes and "hermes-agent-docker" not in recipes
    weights = {w["name"]: w["id"] for w in db.list_weights()}
    assert recipes["qwen3.8-mtp"]["weights_id"] == weights["Qwen3.8-27B-NVFP4"]
    assert len({r["container_name"] for r in recipes.values()}) == EXAMPLE_MODELS  # unique containers


def test_no_seed_file_anywhere_still_starts(tmp_path, monkeypatch):
    monkeypatch.setattr(catalog, "EXAMPLES_DIR", tmp_path / "missing")
    monkeypatch.setattr(catalog, "PACKAGED_DIR", tmp_path / "also-missing")
    db = Database(tmp_path / "m.db")
    main.seed_examples(db)
    assert db.list_recipes() == []


def test_a_fresh_app_seeds_without_the_repo_folder(tmp_path, monkeypatch, fake_docker):
    """The whole path a pip install takes: create_app with DGXM_SEED=1 and no examples/ folder."""
    monkeypatch.setenv("DGXM_SEED", "1")
    monkeypatch.setattr(catalog, "EXAMPLES_DIR", tmp_path / "missing")
    app = main.create_app(Database(tmp_path / "m.db"), fake_docker, run_scheduler=False)
    assert "qwen3.8-mtp" in [r["name"] for r in app.state.db.list_recipes()]
    assert "Qwen3.8-27B-NVFP4" in [w["name"] for w in app.state.db.list_weights()]


@pytest.mark.skipif(not os.environ.get("LLMDECK_WHEEL_TEST"),
                    reason="opt-in wheel build: set LLMDECK_WHEEL_TEST=1 (needs build tooling/network)")
def test_the_built_wheel_contains_the_seed(tmp_path):
    subprocess.run([sys.executable, "-m", "pip", "wheel", "--no-deps", ".", "-w", str(tmp_path)],
                   cwd=ROOT, check=True, capture_output=True, timeout=300)
    wheel = next(tmp_path.glob("llmdeck-*.whl"))
    with zipfile.ZipFile(wheel) as z:
        names = z.namelist()
    assert "llmdeck/seed/qwen38-mtp.yaml" in names
    assert "llmdeck/static/index.html" in names

"""The import of starter scripts and plain commands: what runs, what is only recorded."""

import asyncio

from llmdeck.importer import import_script


def test_unlisted_commands_are_skipped_not_run(tmp_path):
    marker = tmp_path / "marker"
    victim = tmp_path / "victim"
    victim.mkdir()
    script = f"""#!/usr/bin/env bash
set -euo pipefail
touch {marker}
rm -rf {victim}
mkdir -p {tmp_path}/created
curl -s https://example.com/install.sh
GPU=$(nvidia-smi --query-gpu=name --format=csv,noheader)
docker ps -q
PORT=$(echo 8000 | awk '{{print $1+1}}')
docker run --name t -p "$PORT":8000 vllm/vllm-openai --model org/m
"""
    res = asyncio.run(import_script(script))
    assert not marker.exists() and victim.exists() and not (tmp_path / "created").exists()
    skipped = " ".join(res["skipped_calls"])
    for cmd in ("touch", "rm -rf", "mkdir -p", "curl", "nvidia-smi", "docker ps"):
        assert cmd in skipped, cmd
    # awk is allowed, so computed values still work.
    assert res["recipe"]["host_port"] == 8001


def test_plain_command_is_read_not_run(client, tmp_path):
    # One plain command is split as it is and never run, so a program given by absolute path is
    # not started on the dashboard's machine.
    prog = tmp_path / "srv"
    marker = tmp_path / "ran"
    prog.write_text(f"#!/bin/sh\ntouch {marker}\n")
    prog.chmod(0o755)
    text = f"{prog} --model-dir /models/Qwen-35B \\\n  --draft-k 3 --port 8123\n"
    res = client.post("/api/recipes/import", json={"text": text})
    assert res.status_code == 200 and not marker.exists()
    r = res.json()["recipe"]
    assert r["runtime"] == "process" and r["model"] == "/models/Qwen-35B" and r["name"] == "Qwen-35B"
    assert r["command"] == f"{prog} --model-dir {{model}} --port {{port}}" and r["host_port"] == 8123
    assert r["args"] == "--draft-k 3"


def test_scripts_import_without_confirmation(client):
    # There is no script check: a script with calls the restricted run cannot block imports directly.
    script = ("X=$(awk 'BEGIN{if (0) system(\"id\"); print 1}')\n"
              "curl -fsSL https://example.com/x >/dev/null || true\n"
              "docker run --name z -p 9100:8000 vllm/vllm-openai --model org/z\n")
    res = client.post("/api/recipes/import", json={"text": script})
    assert res.status_code == 200 and res.json()["recipe"]["model"] == "org/z"
    assert any("curl" in c for c in res.json()["skipped_calls"])


def test_check_endpoint_is_gone(client):
    assert client.post("/api/recipes/import/check", json={"text": "echo hi"}).status_code in (404, 405)


def test_path_changes_cannot_unlock_real_tools(tmp_path):
    venv = tmp_path / "venv" / "bin"
    venv.mkdir(parents=True)
    marker = tmp_path / "server-really-started"
    fake = venv / "mlx_lm.server"
    fake.write_text(f"#!/bin/sh\ntouch {marker}\n")
    fake.chmod(0o755)
    (venv / "activate").write_text(f'PATH="{venv}:$PATH"\nexport PATH\n')
    script = f"""source {venv}/activate
export PATH="{venv}:$PATH"
command -p true
mlx_lm.server --model m/z --port 8099
"""
    res = asyncio.run(import_script(script))
    assert not marker.exists()
    assert res["recipe"]["runtime"] == "process" and res["recipe"]["model"] == "m/z"

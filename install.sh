#!/usr/bin/env bash
# Install LLMDeck as a systemd service running as the current user.
# For Docker recipes, the user must be able to run docker without sudo (member of the "docker" group);
# native-only setups (e.g. TensorFold, llama.cpp) work without Docker.
set -euo pipefail
cd "$(dirname "$0")"
APP_DIR="$(pwd)"
if [ -n "${SUDO_USER:-}" ]; then
  echo "Run this as your normal user, not with sudo: the service must run as you." >&2
  exit 1
fi
# Settings live in .env next to the code - the same file run.sh, docker compose and install-macos.sh use.
ENV_FILE="${APP_DIR}/.env"
LEGACY_ENV_FILE="${HOME}/.config/local-llm-manager.env"

# Docker is only needed for Docker recipes - warn, don't refuse the install.
DOCKER_BIN="${DGXM_DOCKER:-docker}"
if ! "$DOCKER_BIN" info >/dev/null 2>&1; then
  echo "Note: cannot talk to ${DOCKER_BIN} as ${USER} - Docker recipes will not start on this machine." >&2
  echo "For Docker recipes: sudo usermod -aG docker ${USER} (then log in again), or set DGXM_DOCKER (e.g. podman)." >&2
fi

# Python 3.10+ is required (the code uses 3.10 syntax). PYTHON overrides the interpreter.
PYTHON="${PYTHON:-python3}"
if ! "$PYTHON" -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
  echo "Python 3.10+ is required, but ${PYTHON} is $("$PYTHON" --version 2>&1 || echo 'not usable')." >&2
  echo "Install a newer Python and rerun, e.g.: PYTHON=python3.12 ./install.sh" >&2
  exit 1
fi
# An existing venv from an older Python would keep its old interpreter - recreate it.
if [ -x .venv/bin/python ] && ! .venv/bin/python -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
  echo "The existing .venv uses Python < 3.10 - recreating it." >&2
  rm -rf .venv
fi
"$PYTHON" -m venv .venv
.venv/bin/pip install -q --upgrade pip
.venv/bin/pip install -q -r requirements.txt

# Earlier versions kept the settings in ~/.config (and before that under old names): move them here
# if there is no .env yet. If both exist, .env wins and the old file is no longer read.
for old in "$LEGACY_ENV_FILE" "${HOME}/.config/dgxspark-manager.env"; do
  if [ -f "$old" ] && [ ! -f "$ENV_FILE" ]; then
    mv "$old" "$ENV_FILE"
    echo "Moved your settings from ${old} to ${ENV_FILE}"
  elif [ -f "$old" ]; then
    echo "Note: ${old} is no longer read - your settings are in ${ENV_FILE} (you can delete the old file)."
  fi
done
for old_unit in local-llm-manager dgxspark-manager; do
  if [ -f "/etc/systemd/system/${old_unit}.service" ]; then
    sudo systemctl disable --now "$old_unit" || true
    sudo rm -f "/etc/systemd/system/${old_unit}.service"
  fi
done
if [ ! -f "$ENV_FILE" ]; then
  cp .env.example "$ENV_FILE"
  echo "Created ${ENV_FILE}"
fi
# Fills an empty agent token, chmod 600, and prints the initial login (admin / admin).
.venv/bin/python -m llmdeck.envfile "$ENV_FILE"

sudo tee /etc/systemd/system/llmdeck.service >/dev/null <<UNIT
[Unit]
Description=LLMDeck (local LLM recipes dashboard)
After=network-online.target docker.service
Wants=network-online.target docker.service

[Service]
User=${USER}
WorkingDirectory=${APP_DIR}
Environment=HOME=${HOME}
# systemd's default PATH omits ~/.local/bin and ~/.cargo/bin, where native engines (qwen4-engine, hf, ...) live.
Environment=PATH=${HOME}/.local/bin:${HOME}/.cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
Environment=DGXM_DB=${APP_DIR}/data/manager.db
EnvironmentFile=-${ENV_FILE}
ExecStart=${APP_DIR}/.venv/bin/python -m llmdeck.main
Restart=on-failure
RestartSec=5
# 78 = configuration error (e.g. weak password): retrying cannot help, so don't loop; fix .env and restart.
RestartPreventExitStatus=78
# Only stop the manager itself; native-process models keep running across restarts (like containers).
KillMode=process

[Install]
WantedBy=multi-user.target
UNIT

# If Docker ran here previously, ./data (and manager.db) may be owned by root: hand it back to this user.
if [ -d "${APP_DIR}/data" ]; then
  sudo chown -R "${USER}:$(id -gn)" "${APP_DIR}/data"
fi

sudo systemctl daemon-reload
sudo systemctl enable llmdeck
# restart, not start: rerunning the script after `git pull` must load the new code.
sudo systemctl restart llmdeck

# Did it come up? Configuration errors are reported right at start-up.
sleep 3
if ! systemctl is-active --quiet llmdeck; then
  echo "The service did not start. Its last log lines:" >&2
  journalctl -u llmdeck -n 8 --no-pager -o cat >&2 || true
  echo "Fix ${ENV_FILE}, then: sudo systemctl restart llmdeck" >&2
  exit 1
fi

setting() { grep -E "^$1=" "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true; }
PORT="$(setting DGXM_PORT)"
case "$(setting DGXM_HOST)" in
  ""|0.0.0.0) ADDR="$(hostname -I | awk '{print $1}')" ;;
  tailscale)  ADDR="$(hostname -s) (Tailscale: $(tailscale ip -4 2>/dev/null | head -n 1))" ;;
  *)          ADDR="$(setting DGXM_HOST)" ;;
esac
URL="http://${ADDR%% *}:${PORT:-8090}"
if [ "$(setting DGXM_MODE)" = "agent" ] && [ -n "$(setting DGXM_HUB_URL)" ]; then
  CODE="$(.venv/bin/python -m llmdeck.joining code "$(setting DGXM_AGENT_TOKEN)")"
  echo "Installed as agent on ${ADDR}. It asks the hub $(setting DGXM_HUB_URL) to add it."
  echo "On the hub, open Hosts and approve it only if it shows this code:  ${CODE}"
elif [ "$(setting DGXM_MODE)" = "agent" ]; then
  echo "Installed as agent on ${ADDR}. In the hub: Hosts -> Add host with URL ${URL}"
  echo "and the DGXM_AGENT_TOKEN from ${ENV_FILE}."
  echo "(Or set DGXM_HUB_URL=http://<hub>:8090 in ${ENV_FILE} and run this again: it then asks the hub itself.)"
else
  echo "Installed and running on ${ADDR}. Open ${URL} (user: $(setting DGXM_USER))"
fi
echo "Settings: ${ENV_FILE}   Logs: journalctl -u llmdeck -f"

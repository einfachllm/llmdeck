#!/usr/bin/env bash
# Remove the LLMDeck launchd agent installed by install-macos.sh.
# Your data (data/manager.db), settings (.env) and the virtualenv stay on disk;
# add --purge to delete them too. Model processes keep running either way
# (launchd only supervises the manager, like the containers do on Linux).
set -euo pipefail
cd "$(dirname "$0")"
APP_DIR="$(pwd)"

if [ -n "${SUDO_USER:-}" ]; then
  echo "Run this as your normal user, not with sudo." >&2
  exit 1
fi

LOG="${HOME}/Library/Logs/llmdeck.log"
LEGACY_LOG="${HOME}/Library/Logs/local-llm-manager.log"
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

# bootout takes the label when the plist is already gone, so try both.
for label in com.llmdeck com.local-llm-manager com.dgxspark-manager; do
  plist="${HOME}/Library/LaunchAgents/${label}.plist"
  launchctl bootout "gui/$(id -u)/${label}" 2>/dev/null \
    || launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || true
  if [ -f "$plist" ]; then
    rm -f "$plist"
    echo "Removed the ${label} launchd agent."
  fi
done

if [ "$PURGE" = 1 ]; then
  rm -rf "${APP_DIR}/.venv" "${APP_DIR}/data" "${APP_DIR}/.env"
  rm -f "$LOG" "$LEGACY_LOG"
  echo "Deleted .venv, data/, .env and the service log."
else
  echo "Kept ${APP_DIR}/data, ${APP_DIR}/.env, .venv and ${LOG}"
  echo "(rerun with --purge to delete them, or ./install-macos.sh to install again)."
fi

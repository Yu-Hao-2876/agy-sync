#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TARGET_DIR="${AGY_SYNC_TARGET_DIR:-$HOME/.gemini/config/plugins/agy-sync}"

if [[ "${1:-}" == "--uninstall" ]]; then
  if [[ -d "$TARGET_DIR" ]]; then
    rm -rf "$TARGET_DIR"
    echo "[agy-sync] Removed plugin directory: $TARGET_DIR"
  else
    echo "[agy-sync] Plugin directory not found: $TARGET_DIR"
  fi
  exit 0
fi

mkdir -p "$TARGET_DIR"
for item in plugin.json package.json README.md assets skills src sidecars scripts; do
  if [[ -e "$SOURCE_DIR/$item" ]]; then
    cp -R "$SOURCE_DIR/$item" "$TARGET_DIR/"
  fi
done

echo "[agy-sync] Installed cleanly to: $TARGET_DIR"
echo "[agy-sync] Zero persistent token cost. Open AGY Sync Studio via sidecar://agy-sync/sync_studio/"

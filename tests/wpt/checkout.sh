#!/usr/bin/env bash
# Checkout of WPT at WPT_COMMIT (versions.env) with its manifest (needs PyYAML):
# checkout.sh [folder, default build/wpt/checkout]
set -euo pipefail
cd "$(dirname "$0")/../.."
# shellcheck source=versions.env
source versions.env
wpt="${1:-build/wpt/checkout}"
mkdir -p "$wpt"
cd "$wpt"
[ -d .git ] || git init -q .
git fetch -q --depth 1 https://github.com/web-platform-tests/wpt.git "$WPT_COMMIT"
git checkout -q --force --detach FETCH_HEAD
venv="$(mktemp -d)"
trap 'rm -rf "$venv"' EXIT
python3 -m venv --without-pip --system-site-packages "$venv"
python3 wpt --venv "$venv" --skip-venv-setup manifest --no-download

#!/usr/bin/env bash
# Runs a command with the names of WPT in /etc/hosts and a Python environment for its tools, in a
# container as root: container.sh <checkout> <command...>
set -euo pipefail
wpt="$1"
shift
# Not in every image of Playwright
command -v python3 > /dev/null || { apt-get update && apt-get install -y python3 python3-venv; } > /dev/null
(cd "$wpt" && python3 wpt make-hosts-file) >> /etc/hosts
# Without pip, which the image of Playwright lacks: wptserve needs no other package
export WPT_VENV=/tmp/wpt-venv
python3 -m venv --without-pip --system-site-packages "$WPT_VENV"
exec "$@"

#!/usr/bin/env bash
# Runs a command with the names of WPT in /etc/hosts and a Python environment for its tools, in a
# container as root: container.sh <checkout> <command...>
set -euo pipefail
wpt="$1"
shift
(cd "$wpt" && python3 wpt make-hosts-file) >> /etc/hosts
# Without pip, which the image of Playwright lacks: wptserve needs no other package
export WPT_VENV=/tmp/wpt-venv
python3 -m venv --without-pip --system-site-packages "$WPT_VENV"
exec "$@"

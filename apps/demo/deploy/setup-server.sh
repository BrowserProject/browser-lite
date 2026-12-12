#!/usr/bin/env bash
# Sets up browser-lite on an Ubuntu or Debian server, a VM or a container with Docker (repeatable,
# needs root there): Docker, Tailscale (the demo is reachable only inside the tailnet: `tailscale
# serve` gives HTTPS with the tailnet's certificate, the domain is the node's MagicDNS name),
# server.env with the domain and a generated relay token, the updater (update.sh, a systemd timer
# every two minutes: the server follows the image the Deploy workflow publishes, nothing logs in
# to it), SSH with keys only, fail2ban, a firewall with only SSH and Tailscale open, automatic
# security updates.
#
#   TAILSCALE_HOSTNAME=browser-lite [TAILSCALE_AUTHKEY_FILE=<file>] [TAILSCALE_PORT=41700] \
#     [GHCR_TOKEN_FILE=<file>] apps/demo/deploy/setup-server.sh root@<host>
#
# TAILSCALE_AUTHKEY_FILE: an auth key to join the tailnet; without it a node that is not in the
# tailnet yet stops with the login link of `tailscale up` (open it, then run this again).
# TAILSCALE_PORT: the UDP port of tailscaled (default 41641; some hosters' DDoS filters drop
# WireGuard on 41641). GHCR_TOKEN_FILE: "<user>:<token>" with a token that may only read packages,
# needed only while the image's package on ghcr.io is not public. The relay token stays on the
# server (/opt/browser-lite/server.env).
set -euo pipefail
here="$(dirname "$0")"

target="${1:?Usage: TAILSCALE_HOSTNAME=... [TAILSCALE_AUTHKEY_FILE=...] [TAILSCALE_PORT=...] [GHCR_TOKEN_FILE=...] apps/demo/deploy/setup-server.sh root@<host>}"
: "${TAILSCALE_HOSTNAME:?TAILSCALE_HOSTNAME missing}"
port="${TAILSCALE_PORT:-41641}"
[[ "$TAILSCALE_HOSTNAME" =~ ^[a-z0-9-]+$ ]] || { echo "invalid TAILSCALE_HOSTNAME" >&2; exit 2; }
[[ "$port" =~ ^[0-9]{4,5}$ ]] || { echo "invalid TAILSCALE_PORT" >&2; exit 2; }
secret=
if [ -n "${TAILSCALE_AUTHKEY_FILE:-}" ]; then
    secret="$(cat "$TAILSCALE_AUTHKEY_FILE")"
    [[ "$secret" =~ ^tskey-[A-Za-z0-9-]+$ ]] || { echo "TAILSCALE_AUTHKEY_FILE: one auth key" >&2; exit 2; }
fi
if [ -n "${GHCR_TOKEN_FILE:-}" ]; then
    [[ "$(cat "$GHCR_TOKEN_FILE")" =~ ^[A-Za-z0-9-]+:[A-Za-z0-9_]+$ ]] || { echo "GHCR_TOKEN_FILE: <user>:<token>" >&2; exit 2; }
    scp -q "$GHCR_TOKEN_FILE" "$target:/tmp/browser-lite-ghcr-token"
fi
# shellcheck source=versions.env
source "$here/../../../versions.env"

scp -q "$here/update.sh" "$target:/tmp/browser-lite-update"

# shellcheck disable=SC2087 # the values are meant to be expanded locally
ssh "$target" bash -s <<EOF
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
command -v docker >/dev/null || apt-get install -y -q docker.io
docker compose version >/dev/null 2>&1 || apt-get install -y -q docker-compose-v2
apt-get install -y -q curl ca-certificates jq fail2ban ufw unattended-upgrades

# Tailscale of versions.env from its apt repository (signing key checked against its SHA256)
. /etc/os-release
ring=/usr/share/keyrings/tailscale-archive-keyring.gpg
curl -fsSL -o "\$ring" "https://pkgs.tailscale.com/stable/\$ID/\$VERSION_CODENAME.noarmor.gpg"
echo '$TAILSCALE_KEYRING_SHA256  '"\$ring" | sha256sum -c --quiet
echo "deb [signed-by=\$ring] https://pkgs.tailscale.com/stable/\$ID \$VERSION_CODENAME main" > /etc/apt/sources.list.d/tailscale.list
apt-get update -q
apt-get install -y -q --allow-downgrades 'tailscale=$TAILSCALE_VERSION'
sed -i 's/^PORT=.*/PORT="$port"/' /etc/default/tailscaled
grep -qx 'PORT="$port"' /etc/default/tailscaled || echo 'PORT="$port"' >> /etc/default/tailscaled
systemctl enable -q tailscaled
systemctl restart tailscaled
# The auth key is needed only to join; a node already in the tailnet keeps its identity
if ! tailscale status >/dev/null 2>&1; then
    if [ -z '$secret' ]; then
        echo "Not in the tailnet yet: open the login link below, then run setup-server.sh again" >&2
        timeout 20 tailscale up --hostname='$TAILSCALE_HOSTNAME' --qr=false 2>&1 | grep -o 'https://login.tailscale.com/[^ ]*' >&2 || true
        exit 3
    fi
    (umask 077 && printf '%s' '$secret' > /root/browser-lite-tskey)
    tailscale up --auth-key=file:/root/browser-lite-tskey --hostname='$TAILSCALE_HOSTNAME'
    rm /root/browser-lite-tskey
fi
domain="\$(tailscale status --json | jq -r '.Self.DNSName | rtrimstr(".")')"
[[ "\$domain" =~ ^[a-z0-9.-]+\.ts\.net\$ ]] || { echo "no MagicDNS name" >&2; exit 1; }
# HTTPS on 443 of the tailnet address with the tailnet's certificate, never public (no Funnel)
tailscale serve --bg --yes --https=443 http://127.0.0.1:8080 >/dev/null

install -d -m 750 /opt/browser-lite
env=/opt/browser-lite/server.env
if [ ! -f "\$env" ]; then
    (umask 077 && printf 'DOMAIN=%s\nRELAY_TOKEN=%s\n' "\$domain" "\$(openssl rand -hex 24)" > "\$env")
fi
sed -i "s/^DOMAIN=.*/DOMAIN=\$domain/" "\$env"
chmod 600 "\$env"
echo 'DEMO_IMAGE=$DEMO_IMAGE' > /opt/browser-lite/update.env
if [ -f /tmp/browser-lite-ghcr-token ]; then
    install -m 600 /tmp/browser-lite-ghcr-token /opt/browser-lite/ghcr-token
    rm /tmp/browser-lite-ghcr-token
fi

# The updater: the server follows the image of the Deploy workflow
install -m 755 /tmp/browser-lite-update /usr/local/bin/browser-lite-update
rm /tmp/browser-lite-update
cat > /etc/systemd/system/browser-lite-update.service <<'UNIT'
[Unit]
Description=browser-lite: start the image the Deploy workflow published last
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/browser-lite-update
UNIT
cat > /etc/systemd/system/browser-lite-update.timer <<'UNIT'
[Unit]
Description=browser-lite: look for a new image every two minutes

[Timer]
OnBootSec=1min
OnUnitInactiveSec=2min

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable -q --now browser-lite-update.timer
# SSH: keys only, few tries (first value wins, so the file sorts first)
cat > /etc/ssh/sshd_config.d/00-browser-lite.conf <<'SSHD'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PermitEmptyPasswords no
MaxAuthTries 3
LoginGraceTime 30
X11Forwarding no
AllowAgentForwarding no
SSHD
sshd -t
systemctl reload ssh

cat > /etc/fail2ban/jail.d/browser-lite.conf <<'JAIL'
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
bantime.increment = true
JAIL
systemctl enable -q --now fail2ban
systemctl restart fail2ban

ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp >/dev/null
ufw allow in on tailscale0 >/dev/null
ufw allow '$port'/udp >/dev/null
ufw --force enable >/dev/null

echo 'APT::Periodic::Update-Package-Lists "1";' > /etc/apt/apt.conf.d/20auto-upgrades
echo 'APT::Periodic::Unattended-Upgrade "1";' >> /etc/apt/apt.conf.d/20auto-upgrades
systemctl enable -q --now unattended-upgrades
systemctl start browser-lite-update.service || true
echo "browser-lite: server ready for https://\$domain (journalctl -u browser-lite-update)"
EOF

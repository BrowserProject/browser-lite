#!/usr/bin/env bash
# Keeps the demo on the server at the image the Deploy workflow published last: the tag main of
# DEMO_IMAGE, which the workflow moves only after a green CI and its image tests. A systemd timer
# (setup-server.sh) runs it every two minutes. When the tag points to another image, it gets
# compose.yml of that image's commit (label org.opencontainers.image.revision) from the public
# repository, starts the image by digest and checks https://<domain>/healthz. If that fails, the
# image before comes back and the failed one is not tried again.
#
#   browser-lite-update        (as root on the server; log: journalctl -u browser-lite-update)
#
# Pulls anonymously; with /opt/browser-lite/ghcr-token ("<user>:<token>", a token that may only
# read packages) it logs in to ghcr.io first, for a package that is not public.
set -euo pipefail

repo=BrowserProject/browser-lite
dir=/opt/browser-lite
cd "$dir"
exec 9> update.lock
flock -n 9 || exit 0
# shellcheck source=/dev/null
source update.env
[[ "$DEMO_IMAGE" =~ ^ghcr\.io/[a-z0-9._/-]+$ ]] || { echo "update.env: invalid DEMO_IMAGE" >&2; exit 2; }

if [ -f ghcr-token ]; then
    trap 'docker logout ghcr.io >/dev/null 2>&1 || true' EXIT
    cut -d: -f2- ghcr-token | docker login ghcr.io -u "$(cut -d: -f1 ghcr-token)" --password-stdin >/dev/null
fi
# Without the registry (offline, no access) the image of the tag pulled last stays the target
docker pull -q "$DEMO_IMAGE:main" >/dev/null || echo "browser-lite: $DEMO_IMAGE:main not pulled, the local one stays" >&2
image="$(docker image inspect --format '{{index .RepoDigests 0}}' "$DEMO_IMAGE:main")"
[[ "$image" =~ ^ghcr\.io/[a-z0-9._/-]+@sha256:[0-9a-f]{64}$ ]] || { echo "no digest for $DEMO_IMAGE:main" >&2; exit 1; }

compose=(docker compose -p browser-lite --env-file server.env --env-file image.env)
current="$(sed -n 's/^IMAGE=//p' image.env 2>/dev/null || true)"
running="$("${compose[@]}" ps -q --status running 2>/dev/null || true)"
if [ "$image" = "$current" ] && [ -n "$running" ]; then
    exit 0
fi
if [ "$image" = "$(cat failed-image 2>/dev/null || true)" ]; then
    exit 0
fi

sha="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "$image has no commit label" >&2; exit 1; }
curl -fsSL --retry 3 -o compose.yml.new "https://raw.githubusercontent.com/$repo/$sha/apps/demo/deploy/compose.yml"

[ -f compose.yml ] && cp compose.yml compose.yml.previous
[ -f image.env ] && cp image.env image.env.previous
mv compose.yml.new compose.yml
printf 'IMAGE=%s\n' "$image" > image.env

domain="$(sed -n 's/^DOMAIN=//p' server.env)"
healthy() {
    "${compose[@]}" up -d --wait --wait-timeout 90 --remove-orphans &&
        curl -fsS --retry 10 --retry-all-errors --retry-delay 3 -o /dev/null "https://$domain/healthz"
}
if healthy; then
    rm -f failed-image
    echo "browser-lite: now at $sha ($image)"
    docker image prune -af >/dev/null
    exit 0
fi

echo "browser-lite: $sha does not start, back to the image before" >&2
printf '%s\n' "$image" > failed-image
if [ -f image.env.previous ]; then
    mv compose.yml.previous compose.yml
    mv image.env.previous image.env
    healthy || echo "browser-lite: the image before does not start either" >&2
fi
exit 1

# apps/demo/deploy/

The demo server: `browser-lite-server` ([packages/server](../../../packages/server/README.md)) with
the packaged demo (target `demo` of the `Dockerfile` in the repository root), reachable only inside
the owner's tailnet: `tailscale serve` on the server terminates HTTPS on its tailnet address with
the tailnet's certificate (no Funnel) and forwards to the container (`compose.yml`). There is no
public demo. The server follows the image the Deploy workflow publishes by itself (`update.sh`), so
it needs no address that GitHub reaches and no workflow holds a key of it. It runs in an LXC
container on the owner's Proxmox host; any Ubuntu or Debian VM or container with Docker does.
The browser profile lies in `/data` (named volume `profile`, kept across deploys). Relay and
profile need the relay token: `RELAY_TOKEN` in `/opt/browser-lite/server.env` on the server (never
in the repository). Open the demo once with `?token=<token>`; it stays in localStorage of that
browser. The profile (cookies, so sign-ins) lies unencrypted on the server
([docs/security.md](../../../docs/security.md)).

The container publishes its port on the loopback interface only: just `tailscale serve` reaches
it and puts the client address last in `X-Forwarded-For`, so `RELAY_TRUST_PROXY=1`. Against DNS
rebinding relay and `/profile/` answer only under the domain of `server.env` (`ALLOWED_HOSTS`, the
node's MagicDNS name), otherwise 403.

## On every push to main

1. *CI* builds and tests the engine and packages it (artifact `engine-dist`).
2. *Deploy* (`.github/workflows/deploy.yml`, only after a green CI):
   - packages the demo site from `engine-dist` (`tools/package-demo.sh`), with the engine of
     the image deployed so far: it stays for open tabs, and the new engine gets deltas against
     it, which Chrome loads instead of the whole files after the update (#244)
   - builds the images and tests them read-only (`tools/build-images.sh`: headers, Brotli,
     relay, profile, clean exit on SIGTERM)
   - pushes the demo image to `DEMO_IMAGE` of `versions.env` (tags `<commit>` and `main`; the
     package is private, the server reads it with a token that may only read packages)
3. On the server the timer `browser-lite-update` (`update.sh`, every two minutes) pulls the tag
   `main`. For a new image it gets `compose.yml` of the image's commit (label
   `org.opencontainers.image.revision`) from the repository, starts the image by digest and checks
   `https://<domain>/healthz`; if that fails, the image before comes back and the failed one is not
   tried again. Without the registry the image pulled last stays. Log:
   `journalctl -u browser-lite-update`.

When the CI is red, the last green state stays online. By hand: *Actions -> Deploy -> Run
workflow* with the ID of a green push run of the CI on main (without ID: the latest) moves the tag
`main` to that run's image; the workflow refuses other runs (red, pull request, another workflow).
On the server `systemctl start browser-lite-update` looks at once.

Build locally: `npm ci && npm run build && tools/package-demo.sh <engine-dir> build/demo`, then
`tools/build-images.sh build/demo local` (images `<DEMO_IMAGE>:local` and `<SERVER_IMAGE>:local`).

## Set up the server

An Ubuntu or Debian server, a VM or a container with Docker (an unprivileged LXC container needs
`nesting` and `keyctl` and the device `/dev/net/tun` for Tailscale), with root SSH:

```bash
TAILSCALE_HOSTNAME=browser-lite GHCR_TOKEN_FILE=<file> apps/demo/deploy/setup-server.sh root@<address>
```

Without `TAILSCALE_AUTHKEY_FILE` a node that is not in the tailnet yet stops with the login link of
`tailscale up`: open it, then run the script again. `setup-server.sh` is repeatable: Docker,
Tailscale of `versions.env` (joins the tailnet as `TAILSCALE_HOSTNAME`, `tailscale serve` on 443),
`/opt/browser-lite/server.env` with the node's MagicDNS name as domain and a generated relay token
(kept when it exists), the updater and its timer, SSH with keys only and at most 3 tries, fail2ban
on SSH, a firewall with only 22, all of `tailscale0` and the UDP port of tailscaled open, automatic
security updates. `TAILSCALE_PORT` (default 41641) moves tailscaled off 41641 for hosters whose
DDoS filter drops WireGuard there. `GHCR_TOKEN_FILE` holds `<user>:<token>`: a classic token with
only `read:packages` (ghcr.io takes no fine-grained token), kept as `/opt/browser-lite/ghcr-token`
(mode 600); the package cannot be public (a policy of the organization).

## Security

The repository is public. Therefore:
- Workflows from forks run only after approval (repository setting: all outside collaborators).
- All jobs run on GitHub-hosted runners.
- No workflow reaches the server and none holds a key of it: the server pulls the image of the
  tag `main`, which only the Deploy workflow of pushes to `main` moves, after a green CI. Its
  token may only read packages.
- The lint of the CI (`tools/check-style.sh`) checks the runners, that no job uses a `DEPLOY_`
  secret, and that all actions are pinned by commit.
- SSH takes keys only (fail2ban, at most 3 tries).
- The container runs read-only, without capabilities, as user `node`. It can write only to the
  volume `/data` (profile).

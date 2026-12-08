# Remote VPS Firecracker + Playwright Runner

Runs on **one KVM-enabled Linux VPS** (`/dev/kvm`):
- **Firecracker microVMs**: hard-capped at **2048 MiB (2 GB) RAM** and 2 vCPUs per run, booted from a pre-warmed ext4 image (`nextjs16-base.ext4`). Each VM gets its own TAP device with a dedicated firewall chain (see "Network isolation").
- **Pooled Playwright runner**: one shared Chromium process; up to `PLAYWRIGHT_MAX_CONCURRENCY` (default 3, max 4) verifications run at once, each in its own `BrowserContext`, so 2 GB VMs never run Chromium. Every route and API is checked in one pass and all problems are returned in `failures`.
- **Preview proxy**: a request whose `Host` is `<runId>.<PREVIEW_DOMAIN>` is streamed to that VM's app port (3000). Only known VMs are reachable, and preview traffic counts as activity for the idle reaper.
- **Idle reaper with pre-destroy code push**: calls `POST /api/runs/:runId/pre-destroy-backup` on the control plane to persist a `WorkspaceSnapshot` **before** destroying an idle VM.

## Setup

`scripts/setup-vps.sh` (run as root) installs a pinned, checksum-verified Bun and Firecracker (+ jailer), Playwright Chromium, enables IP forwarding and installs the base firewall rules, and persists both across reboots (`/etc/sysctl.d/99-next-amber.conf`, `netfilter-persistent`).

It does **not** provide the guest kernel or rootfs. The operator supplies:
- `FIRECRACKER_KERNEL` (default `/var/lib/next-amber/vmlinux.bin`): a Firecracker-compatible uncompressed kernel; verify its checksum yourself.
- `FIRECRACKER_ROOTFS` (default `/var/lib/next-amber/nextjs16-base.ext4`): ext4 image with the template (`templates/nextjs-supabase-base`, dependencies installed from its `package.json`) at `/workspace`, Bun, git, and `guest/guest-agent.ts` (with `hono`) started at boot on port `9090` with `ENSURE_VM_DNS=1`.

## Environment variables

```env
SANDBOX_VPS_SECRET=replace-with-strong-shared-secret   # bearer secret for /vms (same value on the API)
CONTROL_PLANE_URL=https://your-api.example.com
PREVIEW_DOMAIN=preview.example.com                     # previews: https://<runId>.preview.example.com
SANDBOX_IDLE_TTL_MS=900000
SANDBOX_SWEEP_INTERVAL_MS=60000

# Listener / TLS
VPS_AGENT_HOST=127.0.0.1        # bind address (default 0.0.0.0); use loopback behind a TLS proxy
VPS_AGENT_PORT=8443
VPS_TLS_CERT_FILE=              # PEM certificate; set together with VPS_TLS_KEY_FILE to serve HTTPS directly
VPS_TLS_KEY_FILE=               # PEM private key

# Firecracker
FIRECRACKER_BIN=/usr/local/bin/firecracker
FIRECRACKER_KERNEL=/var/lib/next-amber/vmlinux.bin
FIRECRACKER_ROOTFS=/var/lib/next-amber/nextjs16-base.ext4
FIRECRACKER_STATE_DIR=/var/lib/next-amber/vms
GUEST_AGENT_PORT=9090

# Optional jailer (disabled unless FIRECRACKER_JAILER_BIN is set; NOT yet verified on a real host)
FIRECRACKER_JAILER_BIN=/usr/local/bin/jailer
FIRECRACKER_JAILER_UID=10100
FIRECRACKER_JAILER_GID=10100
FIRECRACKER_JAILER_CHROOT_BASE=/srv/jailer

# Playwright
PLAYWRIGHT_MAX_CONCURRENCY=3
PLAYWRIGHT_SETTLE_MS=800
PLAYWRIGHT_DISABLE_CHROMIUM_SANDBOX=     # set to 1 only if the Chromium sandbox cannot run (logged warning)
```

### TLS

The shared secret and user env values travel between the API and this agent, so the link must be encrypted. Either:
- run the agent on loopback (`VPS_AGENT_HOST=127.0.0.1`) behind Caddy: `deploy/Caddyfile.example` terminates TLS for the agent host and the wildcard preview domain (`*.PREVIEW_DOMAIN`, DNS challenge) and forwards both to the agent; or
- set `VPS_TLS_CERT_FILE` and `VPS_TLS_KEY_FILE` so the agent serves HTTPS itself (previews then also need a wildcard certificate).

The agent logs a loud warning when it serves plain HTTP on a non-loopback address.

### Chromium sandbox

Chromium runs with its sandbox enabled and without `--single-process`. The sandbox does not start as root without user namespaces; if launching fails the error says so and the browser gate reports an infrastructure failure. Run the agent as a user that can start the sandbox, or set `PLAYWRIGHT_DISABLE_CHROMIUM_SANDBOX=1` to opt out explicitly.

## Guest agent auth

Every VM gets a random token at boot, passed on the kernel command line as `na_token=<hex>`. The guest agent reads it from `/proc/cmdline` (or `GUEST_AGENT_TOKEN` when run locally) and requires `Authorization: Bearer <token>` on every route except `GET /health`. A guest agent without a token refuses everything else. The token is never returned by any agent API.

## Network isolation

Per TAP device (`fc-tap-N`, guest `172.22.N.2/30`), the agent creates chains `NA-fc-tap-N-out` / `NA-fc-tap-N-in` and jumps to them from the top of `FORWARD`:
- guest egress to `169.254.0.0/16`, `10.0.0.0/8`, `172.16.0.0/12` (other VMs), `192.168.0.0/16` and `100.64.0.0/10` is dropped;
- only udp/tcp 53 and tcp 80, 443, 5432, 6543 are allowed out; everything else from the TAP is dropped; spoofed source addresses are dropped;
- inbound to the guest only established/related traffic.

Host protection (`INPUT`): traffic from `fc-tap+` to the host is dropped except established/related. Destroying a VM removes exactly its chains and TAP. On startup the agent removes leftovers of a previous process (VM dirs, `fc-tap-*` devices, their chains) and logs what it cleaned. Firecracker's stderr goes to `<state dir>/<vmId>/firecracker.log`.

## API

All `/vms` routes need `Authorization: Bearer $SANDBOX_VPS_SECRET`. Unknown VM ids return 404 `{ "error": "VM not found" }`.
- `POST /vms` `{ runId, memoryMib?, envVars? }` (`runId` must match `/^run-[a-z0-9-]{8,64}$/i`)
- `GET /vms/:id` → `{ vmId, runId, alive: true }` or 404
- `POST /vms/:id/exec` `{ argv, timeoutMs?, env? }` → `{ exitCode, stdout, stderr, durationMs, timedOut, truncated }` (the shell form `cmd` is rejected; commands run in their own process group, which is killed on timeout; output capped at ~256 KB per stream)
- `POST /vms/:id/files/{read,read-many,write,delete,list,grep}`, `/docs/list`, `/env` (merges unless `replace: true`), `/git/{checkpoint,diff,rollback}`, `GET /git/checkpoints`, `/server/{start,stop}`, `/verify-runtime`, `GET /snapshot`, `DELETE /vms/:id`

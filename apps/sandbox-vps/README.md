# Remote VPS Firecracker + Single-Instance Playwright Runner

Runs on **one KVM-enabled Linux VPS** (`/dev/kvm`):
- **Firecracker microVMs**: Hard-capped at **2048 MiB (2 GB) RAM** & 2 vCPUs per run, booted from a pre-warmed ext4 template image (`nextjs16-base.ext4`) with TAP network egress filtering.
- **1 Pooled Playwright Runner**: Single shared Chromium process (`SingleVpsPlaywrightRunner`) verifying microVM preview URLs sequentially using ephemeral `BrowserContext`s, avoiding browser memory overhead inside 2 GB VMs.
- **Idle Reaper w/ Pre-Destroy Code Push**: Calls `POST /api/runs/:runId/pre-destroy-backup` on the control plane to persist a `WorkspaceSnapshot` and push to connected GitHub **before** destroying any idle Firecracker VM.

## Environment Variables
```env
VPS_AGENT_PORT=8443
SANDBOX_VPS_SECRET=replace-with-strong-shared-secret
CONTROL_PLANE_URL=https://your-api.onrender.com
PREVIEW_DOMAIN=preview.yourdomain.com
SANDBOX_IDLE_TTL_MS=900000
FIRECRACKER_BIN=/usr/local/bin/firecracker
FIRECRACKER_KERNEL=/var/lib/next-amber/vmlinux.bin
FIRECRACKER_ROOTFS=/var/lib/next-amber/nextjs16-base.ext4
```

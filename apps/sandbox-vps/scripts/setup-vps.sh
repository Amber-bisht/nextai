#!/usr/bin/env bash
set -euo pipefail

# Setup script for ONE remote Ubuntu 24.04 KVM VPS hosting:
# - Firecracker microVMs (<= 2048 MiB RAM each)
# - Pre-warmed Next.js 16 + Prisma 7 ext4 rootfs image
# - 1 pooled Playwright/Chromium verifier instance

if [ ! -e /dev/kvm ]; then
  echo "ERROR: /dev/kvm not found. Enable KVM / nested virtualization on your VPS first." >&2
  exit 1
fi

ARCH=$(uname -m)
FC_VERSION="v1.10.1"
DATA_DIR="/var/lib/next-amber"
mkdir -p "$DATA_DIR/vms"

echo "[1/4] Installing OS prerequisites & Bun..."
apt-get update && apt-get install -y curl jq iptables iproute2 e2fsprogs squashfs-tools unzip
if ! command -v bun >/dev/null 2>&1; then
  curl -fsSL https://bun.sh/install | bash
fi

echo "[2/4] Downloading Firecracker $FC_VERSION ($ARCH) and kernel..."
curl -fsSL "https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}/firecracker-${FC_VERSION}-${ARCH}.tgz" -o /tmp/fc.tgz
tar -xzf /tmp/fc.tgz -C /tmp
mv "/tmp/release-${FC_VERSION}-${ARCH}/firecracker-${FC_VERSION}-${ARCH}" /usr/local/bin/firecracker
chmod +x /usr/local/bin/firecracker

echo "[3/4] Installing Playwright Chromium dependencies (1 shared VPS browser)..."
cd "$(dirname "$0")/.."
bun install
bunx playwright install chromium
bunx playwright install-deps chromium

echo "[4/4] Enabling IP forwarding & NAT for Firecracker TAP bridge..."
sysctl -w net.ipv4.ip_forward=1
OUT_IFACE=$(ip route get 1.1.1.1 | awk '{print $5; exit}')
iptables -t nat -C POSTROUTING -s 172.22.0.0/16 -o "$OUT_IFACE" -j MASQUERADE 2>/dev/null || \
  iptables -t nat -A POSTROUTING -s 172.22.0.0/16 -o "$OUT_IFACE" -j MASQUERADE

echo "Done. Build your ext4 rootfs from templates/nextjs-supabase-base + guest/guest-agent.ts at $DATA_DIR/nextjs16-base.ext4 (set ENSURE_VM_DNS=1 and pre-warm with zod@^4.6.7 + lucide-react) and start with: bun run start"

#!/usr/bin/env bash
set -euo pipefail

# Setup script for ONE remote Ubuntu 24.04 KVM VPS hosting:
# - Firecracker microVMs (<= 2048 MiB RAM each)
# - the next-amber VPS agent (Bun) and 1 pooled Playwright/Chromium verifier
#
# It does NOT download a guest kernel or build the guest rootfs. The operator supplies:
# - the kernel at $DATA_DIR/vmlinux.bin (FIRECRACKER_KERNEL), e.g. a Firecracker CI kernel
#   whose checksum you verified yourself;
# - the rootfs at $DATA_DIR/nextjs16-base.ext4 (FIRECRACKER_ROOTFS). See README.md.

if [ "$(id -u)" -ne 0 ]; then
  echo "ERROR: run as root (installs packages, firewall rules and binaries)." >&2
  exit 1
fi
if [ ! -e /dev/kvm ]; then
  echo "ERROR: /dev/kvm not found. Enable KVM / nested virtualization on your VPS first." >&2
  exit 1
fi

ARCH=$(uname -m)
case "$ARCH" in
  x86_64) BUN_ARCH="x64" ;;
  aarch64) BUN_ARCH="aarch64" ;;
  *) echo "ERROR: unsupported architecture $ARCH" >&2; exit 1 ;;
esac

FC_VERSION="v1.10.1"
BUN_VERSION="1.3.11"
DATA_DIR="/var/lib/next-amber"
VM_SUBNET="172.22.0.0/16"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$DATA_DIR/vms"
chmod 700 "$DATA_DIR" "$DATA_DIR/vms"

echo "[1/5] Installing OS prerequisites..."
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y curl jq iptables iproute2 e2fsprogs squashfs-tools unzip ca-certificates iptables-persistent

echo "[2/5] Installing Bun ${BUN_VERSION} (checksum-verified)..."
if ! command -v bun >/dev/null 2>&1 || [ "$(bun --version)" != "$BUN_VERSION" ]; then
  BUN_ZIP="bun-linux-${BUN_ARCH}.zip"
  BUN_BASE="https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}"
  curl -fsSL "${BUN_BASE}/${BUN_ZIP}" -o "$WORK/${BUN_ZIP}"
  curl -fsSL "${BUN_BASE}/SHASUMS256.txt" -o "$WORK/bun-SHASUMS256.txt"
  (cd "$WORK" && grep " ${BUN_ZIP}\$" bun-SHASUMS256.txt | sha256sum -c -)
  unzip -q -o "$WORK/${BUN_ZIP}" -d "$WORK"
  install -m 0755 "$WORK/bun-linux-${BUN_ARCH}/bun" /usr/local/bin/bun
fi

echo "[3/5] Installing Firecracker ${FC_VERSION} (${ARCH}, checksum-verified)..."
FC_TGZ="firecracker-${FC_VERSION}-${ARCH}.tgz"
FC_BASE="https://github.com/firecracker-microvm/firecracker/releases/download/${FC_VERSION}"
curl -fsSL "${FC_BASE}/${FC_TGZ}" -o "$WORK/${FC_TGZ}"
curl -fsSL "${FC_BASE}/${FC_TGZ}.sha256.txt" -o "$WORK/${FC_TGZ}.sha256.txt"
(cd "$WORK" && sha256sum -c "${FC_TGZ}.sha256.txt")
tar -xzf "$WORK/${FC_TGZ}" -C "$WORK"
install -m 0755 "$WORK/release-${FC_VERSION}-${ARCH}/firecracker-${FC_VERSION}-${ARCH}" /usr/local/bin/firecracker
install -m 0755 "$WORK/release-${FC_VERSION}-${ARCH}/jailer-${FC_VERSION}-${ARCH}" /usr/local/bin/jailer

echo "[4/5] Installing agent dependencies and Playwright Chromium (1 shared VPS browser)..."
cd "$(dirname "$0")/.."
bun install --frozen-lockfile
bunx playwright install chromium
bunx playwright install-deps chromium

echo "[5/5] IP forwarding, NAT and base firewall rules (persisted across reboots)..."
cat > /etc/sysctl.d/99-next-amber.conf <<'SYSCTL'
net.ipv4.ip_forward = 1
SYSCTL
sysctl --system >/dev/null

OUT_IFACE=$(ip route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')
ensure_rule() {
  # ensure_rule <table> <chain> <-A|-I> <rule...>
  local table="$1" chain="$2" verb="$3"
  shift 3
  if ! iptables -t "$table" -C "$chain" "$@" 2>/dev/null; then
    if [ "$verb" = "-I" ]; then
      iptables -t "$table" -I "$chain" 1 "$@"
    else
      iptables -t "$table" -A "$chain" "$@"
    fi
  fi
}

ensure_rule nat POSTROUTING -A -s "$VM_SUBNET" -o "$OUT_IFACE" -j MASQUERADE
# Guests never open connections to the host itself (the agent calls the guest, never the reverse).
# Inserted in reverse order so ESTABLISHED,RELATED ends up before DROP.
ensure_rule filter INPUT -I -i fc-tap+ -j DROP
ensure_rule filter INPUT -I -i fc-tap+ -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# Fallback: guest traffic not handled by a per-TAP chain is dropped. The agent inserts one
# chain per TAP at the top of FORWARD that blocks 169.254/16, 10/8, 172.16/12, 192.168/16,
# 100.64/10 and allows egress only on udp/tcp 53 and tcp 80, 443, 5432, 6543.
ensure_rule filter FORWARD -A -i fc-tap+ -j DROP
ensure_rule filter FORWARD -A -o fc-tap+ -j DROP

netfilter-persistent save

cat <<DONE
Done.
Next steps (operator):
  1. Put a Firecracker-compatible guest kernel at $DATA_DIR/vmlinux.bin (this script does not download one).
  2. Build the ext4 rootfs at $DATA_DIR/nextjs16-base.ext4 from templates/nextjs-supabase-base
     (dependencies pre-installed from its package.json) plus guest/guest-agent.ts started on :9090
     with ENSURE_VM_DNS=1. See README.md.
  3. Configure TLS (deploy/Caddyfile.example or VPS_TLS_CERT_FILE/VPS_TLS_KEY_FILE) and start: bun run start
DONE

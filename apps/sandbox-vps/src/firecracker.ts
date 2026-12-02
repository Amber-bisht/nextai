import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

/**
 * Hard ceiling per Firecracker microVM: max 2048 MiB (2 GB) RAM and 2 vCPUs.
 */
export const MAX_VM_MEMORY_MIB = 2048;
export const DEFAULT_VM_VCPUS = 2;

export interface FirecrackerVmInfo {
  vmId: string;
  runId: string;
  tapName: string;
  hostIp: string;
  guestIp: string;
  guestPort: number;
  appPort: number;
  memoryMib: number;
  vcpuCount: number;
  rootfsPath: string;
  socketPath: string;
  pid: number;
  bootedAt: number;
  lastActivityAt: number;
  destroying?: boolean;
}

export interface FirecrackerManagerConfig {
  firecrackerBin: string;
  kernelPath: string;
  baseRootfsPath: string;
  stateDir: string;
  bridgeName: string;
  guestAgentPort: number;
  maxMemoryMib: number;
}

function clampMemoryMib(requested?: number): number {
  const val = requested ?? MAX_VM_MEMORY_MIB;
  return Math.max(512, Math.min(MAX_VM_MEMORY_MIB, Math.floor(val)));
}

async function runHostCmd(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

async function fcApiPut(socketPath: string, path: string, body: unknown): Promise<void> {
  const res = await fetch(`http://localhost${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    // Bun supports Unix domain socket fetch via `unix` option
    unix: socketPath,
  } as RequestInit & { unix: string });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Firecracker API PUT ${path} failed (${res.status}): ${errText}`);
  }
}

export class FirecrackerManager {
  private readonly vms = new Map<string, FirecrackerVmInfo>();
  private subnetCursor = 1;

  constructor(private readonly cfg: FirecrackerManagerConfig) {
    mkdirSync(this.cfg.stateDir, { recursive: true });
  }

  listVms(): FirecrackerVmInfo[] {
    return Array.from(this.vms.values());
  }

  getVm(vmId: string): FirecrackerVmInfo | undefined {
    return this.vms.get(vmId);
  }

  touch(vmId: string): void {
    const vm = this.vms.get(vmId);
    if (vm) vm.lastActivityAt = Date.now();
  }

  private allocateSubnet(): { index: number; hostIp: string; guestIp: string; tapName: string } {
    for (let tries = 0; tries < 250; tries++) {
      const idx = ((this.subnetCursor + tries) % 240) + 1;
      const tapName = `fc-tap-${idx}`;
      const conflict = Array.from(this.vms.values()).some((v) => v.tapName === tapName);
      if (!conflict) {
        this.subnetCursor = (idx % 240) + 1;
        return {
          index: idx,
          tapName,
          hostIp: `172.22.${idx}.1`,
          guestIp: `172.22.${idx}.2`,
        };
      }
    }
    throw new Error("No available Firecracker TAP subnets.");
  }

  private async setupTapNetwork(tapName: string, hostIp: string, guestIp: string): Promise<void> {
    await runHostCmd(["ip", "tuntap", "add", "dev", tapName, "mode", "tap"]);
    await runHostCmd(["ip", "addr", "add", `${hostIp}/30`, "dev", tapName]);
    await runHostCmd(["ip", "link", "set", tapName, "up"]);

    // Strict egress isolation: allow established + DNS/HTTPS outbound via NAT,
    // block microVM access to cloud metadata (169.254.0.0/16) and private RFC1918 host ranges.
    await runHostCmd([
      "iptables",
      "-I",
      "FORWARD",
      "1",
      "-i",
      tapName,
      "-d",
      "169.254.0.0/16",
      "-j",
      "DROP",
    ]);
    await runHostCmd([
      "iptables",
      "-I",
      "FORWARD",
      "2",
      "-i",
      tapName,
      "-d",
      "10.0.0.0/8",
      "-j",
      "DROP",
    ]);
    await runHostCmd([
      "iptables",
      "-I",
      "FORWARD",
      "3",
      "-i",
      tapName,
      "-d",
      "192.168.0.0/16",
      "-j",
      "DROP",
    ]);
    await runHostCmd([
      "iptables",
      "-I",
      "FORWARD",
      "4",
      "-i",
      tapName,
      "-s",
      guestIp,
      "-j",
      "ACCEPT",
    ]);
  }

  private async teardownTapNetwork(tapName: string, guestIp: string): Promise<void> {
    await runHostCmd(["iptables", "-D", "FORWARD", "-i", tapName, "-d", "169.254.0.0/16", "-j", "DROP"]).catch(() => {});
    await runHostCmd(["iptables", "-D", "FORWARD", "-i", tapName, "-d", "10.0.0.0/8", "-j", "DROP"]).catch(() => {});
    await runHostCmd(["iptables", "-D", "FORWARD", "-i", tapName, "-d", "192.168.0.0/16", "-j", "DROP"]).catch(() => {});
    await runHostCmd(["iptables", "-D", "FORWARD", "-i", tapName, "-s", guestIp, "-j", "ACCEPT"]).catch(() => {});
    await runHostCmd(["ip", "link", "del", tapName]).catch(() => {});
  }

  async bootVm(params: {
    runId: string;
    memoryMib?: number;
    envVars?: Record<string, string>;
  }): Promise<FirecrackerVmInfo> {
    if (!existsSync("/dev/kvm")) {
      throw new Error("/dev/kvm not found: Firecracker requires a Linux KVM host.");
    }
    if (!existsSync(this.cfg.kernelPath) || !existsSync(this.cfg.baseRootfsPath)) {
      throw new Error("Firecracker kernel or pre-warmed base rootfs image missing. Run scripts/setup-vps.sh.");
    }

    const vmId = `vm-${params.runId}-${crypto.randomUUID().slice(0, 6)}`;
    const vmDir = join(this.cfg.stateDir, vmId);
    mkdirSync(vmDir, { recursive: true });

    const rootfsPath = join(vmDir, "rootfs.ext4");
    const socketPath = join(vmDir, "firecracker.sock");

    // Fast copy-on-write clone when filesystem supports reflink (Btrfs/XFS)
    const cpRes = await runHostCmd(["cp", "--reflink=auto", this.cfg.baseRootfsPath, rootfsPath]);
    if (cpRes.code !== 0) {
      throw new Error(`Failed to clone rootfs: ${cpRes.stderr}`);
    }

    const net = this.allocateSubnet();
    await this.setupTapNetwork(net.tapName, net.hostIp, net.guestIp);

    const memoryMib = clampMemoryMib(Math.min(params.memoryMib ?? this.cfg.maxMemoryMib, MAX_VM_MEMORY_MIB));
    const proc = Bun.spawn([this.cfg.firecrackerBin, "--api-sock", socketPath], {
      cwd: vmDir,
      stdout: "ignore",
      stderr: "pipe",
    });

    try {
      // Wait for socket creation
      for (let i = 0; i < 40; i++) {
        if (existsSync(socketPath)) break;
        await Bun.sleep(50);
      }
      if (!existsSync(socketPath)) {
        throw new Error("Firecracker API socket did not appear within 2s.");
      }

      const bootArgs = `console=ttyS0 reboot=k panic=1 pci=off ip=${net.guestIp}::${net.hostIp}:255.255.255.252::eth0:off`;
      await fcApiPut(socketPath, "/boot-source", {
        kernel_image_path: this.cfg.kernelPath,
        boot_args: bootArgs,
      });

      await fcApiPut(socketPath, "/drives/rootfs", {
        drive_id: "rootfs",
        path_on_host: rootfsPath,
        is_root_device: true,
        is_read_only: false,
      });

      await fcApiPut(socketPath, "/machine-config", {
        vcpu_count: DEFAULT_VM_VCPUS,
        mem_size_mib: memoryMib,
        smt: false,
      });

      await fcApiPut(socketPath, "/network-interfaces/eth0", {
        iface_id: "eth0",
        guest_mac: `AA:FC:00:00:00:${net.index.toString(16).padStart(2, "0")}`,
        host_dev_name: net.tapName,
      });

      await fcApiPut(socketPath, "/actions", {
        action_type: "InstanceStart",
      });

      // Wait for guest-agent inside microVM to become ready
      const guestUrl = `http://${net.guestIp}:${this.cfg.guestAgentPort}`;
      let guestReady = false;
      for (let i = 0; i < 60; i++) {
        const res = await fetch(`${guestUrl}/health`, {
          signal: AbortSignal.timeout(500),
        }).catch(() => null);
        if (res?.ok) {
          guestReady = true;
          break;
        }
        await Bun.sleep(150);
      }

      if (!guestReady) {
        throw new Error(`Guest agent inside Firecracker VM ${vmId} failed to respond.`);
      }

      const info: FirecrackerVmInfo = {
        vmId,
        runId: params.runId,
        tapName: net.tapName,
        hostIp: net.hostIp,
        guestIp: net.guestIp,
        guestPort: this.cfg.guestAgentPort,
        appPort: 3000,
        memoryMib,
        vcpuCount: DEFAULT_VM_VCPUS,
        rootfsPath,
        socketPath,
        pid: proc.pid,
        bootedAt: Date.now(),
        lastActivityAt: Date.now(),
      };
      this.vms.set(vmId, info);

      if (params.envVars && Object.keys(params.envVars).length > 0) {
        await this.callGuest(vmId, "/env", { envVars: params.envVars });
      }
      return info;
    } catch (err) {
      proc.kill("SIGKILL");
      await this.teardownTapNetwork(net.tapName, net.guestIp);
      rmSync(vmDir, { recursive: true, force: true });
      throw err;
    }
  }

  async callGuest<T = unknown>(
    vmId: string,
    path: string,
    body?: unknown,
    timeoutMs = 120_000,
  ): Promise<T> {
    const vm = this.vms.get(vmId);
    if (!vm) throw new Error(`Unknown Firecracker VM: ${vmId}`);
    vm.lastActivityAt = Date.now();

    const res = await fetch(`http://${vm.guestIp}:${vm.guestPort}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new Error(json.error ?? `Guest RPC ${path} failed (${res.status})`);
    }
    return json;
  }

  async destroyVm(vmId: string): Promise<void> {
    const vm = this.vms.get(vmId);
    if (!vm) return;
    vm.destroying = true;
    try {
      await fetch(`http://${vm.guestIp}:${vm.guestPort}/server/stop`, {
        method: "POST",
        signal: AbortSignal.timeout(1_500),
      }).catch(() => {});

      try {
        process.kill(vm.pid, "SIGTERM");
        await Bun.sleep(200);
        process.kill(vm.pid, "SIGKILL");
      } catch {
        // Process already exited
      }

      await this.teardownTapNetwork(vm.tapName, vm.guestIp);
      rmSync(join(this.cfg.stateDir, vmId), { recursive: true, force: true });
    } finally {
      this.vms.delete(vmId);
    }
  }
}

import { randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  buildForwardFallbackRuleSpecs,
  buildHostProtectionRuleSpecs,
  buildTapFirewallRules,
  TAP_CHAIN_RE,
  TAP_NAME_RE,
} from "./network-rules";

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

/**
 * Optional Firecracker jailer. DISABLED by default (FIRECRACKER_JAILER_BIN unset).
 * Written from the jailer documentation (chroot at <chrootBase>/<exec name>/<id>/root,
 * paths passed to the API are relative to that root) but NOT verified on a real host.
 */
export interface JailerConfig {
  jailerBin: string;
  uid: number;
  gid: number;
  chrootBaseDir: string;
}

export interface FirecrackerManagerConfig {
  firecrackerBin: string;
  kernelPath: string;
  baseRootfsPath: string;
  stateDir: string;
  bridgeName: string;
  guestAgentPort: number;
  maxMemoryMib: number;
  jailer?: JailerConfig;
}

export class GuestRpcError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "GuestRpcError";
  }
}

export function jailerConfigFromEnv(env: Record<string, string | undefined> = process.env): JailerConfig | undefined {
  const jailerBin = env.FIRECRACKER_JAILER_BIN?.trim();
  if (!jailerBin) return undefined;
  const uid = Number(env.FIRECRACKER_JAILER_UID);
  const gid = Number(env.FIRECRACKER_JAILER_GID);
  if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) {
    throw new Error("FIRECRACKER_JAILER_UID and FIRECRACKER_JAILER_GID must be positive integers (not root).");
  }
  return {
    jailerBin,
    uid,
    gid,
    chrootBaseDir: env.FIRECRACKER_JAILER_CHROOT_BASE?.trim() || "/srv/jailer",
  };
}

/** argv for `jailer`; the jail id must be alphanumeric/hyphen and at most 64 chars. */
export function buildJailerArgv(cfg: JailerConfig, firecrackerBin: string, jailId: string): string[] {
  if (!/^[a-zA-Z0-9-]{1,64}$/.test(jailId)) throw new Error(`Invalid jailer id: ${jailId}`);
  return [
    cfg.jailerBin,
    "--id",
    jailId,
    "--exec-file",
    firecrackerBin,
    "--uid",
    String(cfg.uid),
    "--gid",
    String(cfg.gid),
    "--chroot-base-dir",
    cfg.chrootBaseDir,
    "--",
    "--api-sock",
    "/run/firecracker.socket",
  ];
}

export function jailRootDir(cfg: JailerConfig, firecrackerBin: string, jailId: string): string {
  return join(cfg.chrootBaseDir, basename(firecrackerBin), jailId, "root");
}

function clampMemoryMib(requested?: number): number {
  const val = requested ?? MAX_VM_MEMORY_MIB;
  return Math.max(512, Math.min(MAX_VM_MEMORY_MIB, Math.floor(val)));
}

async function runHostCmd(cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } catch (err) {
    return { code: 127, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
}

async function runHostCmdOrThrow(cmd: string[]): Promise<void> {
  const res = await runHostCmd(cmd);
  if (res.code !== 0) {
    throw new Error(`Host command failed (${res.code}): ${cmd.join(" ")}: ${res.stderr.trim()}`);
  }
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

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function processLooksLikeFirecracker(pid: number): boolean {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
    return /firecracker|jailer/.test(cmdline);
  } catch {
    return false;
  }
}

interface VmMetaFile {
  vmId: string;
  runId: string;
  pid: number;
  tapName: string;
  jailRoot?: string;
}

export class FirecrackerManager {
  private readonly vms = new Map<string, FirecrackerVmInfo>();
  /** Per-VM guest agent tokens. Kept out of FirecrackerVmInfo so no API can serialize them. */
  private readonly guestTokens = new Map<string, string>();
  private readonly jailRoots = new Map<string, string>();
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

  /** True when the VM is known, not being destroyed and its Firecracker process exists. */
  isVmAlive(vmId: string): boolean {
    const vm = this.vms.get(vmId);
    return Boolean(vm && !vm.destroying && isProcessAlive(vm.pid));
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

  /** Idempotently installs the INPUT rules that stop guests from reaching the host itself. */
  async ensureHostFirewall(): Promise<void> {
    if (process.platform !== "linux") return;
    const specs = buildHostProtectionRuleSpecs();
    // Insert in reverse so the final order matches `specs` (accept established before drop).
    for (const spec of [...specs].reverse()) {
      const exists = await runHostCmd(["iptables", "-C", "INPUT", ...spec]);
      if (exists.code !== 0) {
        await runHostCmdOrThrow(["iptables", "-I", "INPUT", "1", ...spec]);
      }
    }
    for (const spec of buildForwardFallbackRuleSpecs()) {
      const exists = await runHostCmd(["iptables", "-C", "FORWARD", ...spec]);
      if (exists.code !== 0) {
        await runHostCmdOrThrow(["iptables", "-A", "FORWARD", ...spec]);
      }
    }
  }

  private async setupTapNetwork(tapName: string, hostIp: string, guestIp: string): Promise<void> {
    // Remove anything a crashed process may have left for this TAP name.
    await this.teardownTapNetwork(tapName, guestIp);
    await this.ensureHostFirewall();

    // A jailed (unprivileged) Firecracker can only open a TAP owned by its uid.
    const owner = this.cfg.jailer ? ["user", String(this.cfg.jailer.uid), "group", String(this.cfg.jailer.gid)] : [];
    await runHostCmdOrThrow(["ip", "tuntap", "add", "dev", tapName, "mode", "tap", ...owner]);
    await runHostCmdOrThrow(["ip", "addr", "add", `${hostIp}/30`, "dev", tapName]);
    // Fail closed: the link only comes up once every firewall rule is in place.
    for (const cmd of buildTapFirewallRules(tapName, guestIp).setup) {
      await runHostCmdOrThrow(cmd);
    }
    await runHostCmdOrThrow(["ip", "link", "set", tapName, "up"]);
  }

  private async teardownTapNetwork(tapName: string, guestIp: string): Promise<void> {
    for (const cmd of buildTapFirewallRules(tapName, guestIp).teardown) {
      await runHostCmd(cmd);
    }
    await runHostCmd(["ip", "link", "del", tapName]);
  }

  /**
   * Best-effort cleanup of state left by a previous agent process (H9): VM dirs under
   * the state dir, `fc-tap-*` devices and their firewall chains. Call before serving.
   */
  async reconcileLeftovers(): Promise<string[]> {
    const cleaned: string[] = [];
    if (this.vms.size > 0) return cleaned;

    if (existsSync(this.cfg.stateDir)) {
      for (const entry of readdirSync(this.cfg.stateDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(this.cfg.stateDir, entry.name);
        try {
          const metaPath = join(dir, "vm.json");
          if (existsSync(metaPath)) {
            const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<VmMetaFile>;
            if (typeof meta.pid === "number" && isProcessAlive(meta.pid) && processLooksLikeFirecracker(meta.pid)) {
              try {
                process.kill(meta.pid, "SIGKILL");
                cleaned.push(`killed stale firecracker pid ${meta.pid} (${entry.name})`);
              } catch {
                // already gone
              }
            }
            if (meta.jailRoot && meta.jailRoot.startsWith(this.cfg.jailer?.chrootBaseDir ?? "\0")) {
              rmSync(join(meta.jailRoot, ".."), { recursive: true, force: true });
            }
          }
          rmSync(dir, { recursive: true, force: true });
          cleaned.push(`removed stale VM dir ${entry.name}`);
        } catch (err) {
          console.error(`[reconcile] could not clean ${dir}:`, err instanceof Error ? err.message : err);
        }
      }
    }

    if (process.platform === "linux") {
      const tapNames = new Set<string>();
      const links = await runHostCmd(["ip", "-o", "link", "show"]);
      for (const m of links.stdout.matchAll(/^\d+:\s+(fc-tap-\d{1,3})[:@]/gm)) tapNames.add(m[1]!);
      const rules = await runHostCmd(["iptables", "-S"]);
      for (const line of rules.stdout.split("\n")) {
        const trimmed = line.trim();
        const m = /^-N\s+(\S+)/.exec(trimmed);
        const chain = m ? TAP_CHAIN_RE.exec(m[1]!) : null;
        if (chain) tapNames.add(chain[1]!);
        // Rules written by older agent versions directly into FORWARD (no per-TAP chain).
        if (/^-A FORWARD\b/.test(trimmed) && /\bfc-tap-\d{1,3}\b/.test(trimmed) && !/-j NA-fc-tap-/.test(trimmed)) {
          const del = await runHostCmd(["iptables", "-D", ...trimmed.slice(3).split(/\s+/)]);
          if (del.code === 0) cleaned.push(`removed legacy FORWARD rule: ${trimmed}`);
        }
      }
      for (const tapName of tapNames) {
        if (!TAP_NAME_RE.test(tapName)) continue;
        const idx = Number(tapName.slice("fc-tap-".length));
        await this.teardownTapNetwork(tapName, `172.22.${idx}.2`);
        cleaned.push(`removed stale ${tapName} and its firewall chains`);
      }
    }
    return cleaned;
  }

  private prepareJail(jailId: string): { jailRoot: string; kernelInJail: string; rootfsInJail: string } {
    const jailer = this.cfg.jailer!;
    const jailRoot = jailRootDir(jailer, this.cfg.firecrackerBin, jailId);
    mkdirSync(join(jailRoot, "run"), { recursive: true });
    const kernelDest = join(jailRoot, "vmlinux.bin");
    try {
      linkSync(this.cfg.kernelPath, kernelDest);
    } catch {
      copyFileSync(this.cfg.kernelPath, kernelDest);
    }
    return { jailRoot, kernelInJail: "/vmlinux.bin", rootfsInJail: "/rootfs.ext4" };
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
      throw new Error(
        "Firecracker kernel or pre-warmed base rootfs image missing. See apps/sandbox-vps/README.md (the operator supplies both).",
      );
    }

    const vmId = `vm-${params.runId}-${randomBytes(3).toString("hex")}`;
    const vmDir = join(this.cfg.stateDir, vmId);
    mkdirSync(vmDir, { recursive: true });
    const guestToken = randomBytes(32).toString("hex");

    const jailer = this.cfg.jailer;
    const jailId = jailer ? crypto.randomUUID() : "";
    let jailRoot: string | undefined;
    let kernelForApi = this.cfg.kernelPath;
    let rootfsPath = join(vmDir, "rootfs.ext4");
    let rootfsForApi = rootfsPath;
    let socketPath = join(vmDir, "firecracker.sock");
    if (jailer) {
      const jail = this.prepareJail(jailId);
      jailRoot = jail.jailRoot;
      this.jailRoots.set(vmId, jailRoot);
      rootfsPath = join(jailRoot, "rootfs.ext4");
      rootfsForApi = jail.rootfsInJail;
      kernelForApi = jail.kernelInJail;
      socketPath = join(jailRoot, "run", "firecracker.socket");
    }

    const net = this.allocateSubnet();
    let proc: ReturnType<typeof Bun.spawn> | null = null;
    let logFd: number | null = null;

    try {
      // Fast copy-on-write clone when filesystem supports reflink (Btrfs/XFS)
      const cpRes = await runHostCmd(["cp", "--reflink=auto", this.cfg.baseRootfsPath, rootfsPath]);
      if (cpRes.code !== 0) {
        throw new Error(`Failed to clone rootfs: ${cpRes.stderr}`);
      }
      if (jailer && jailRoot) {
        await runHostCmdOrThrow(["chown", "-R", `${jailer.uid}:${jailer.gid}`, jailRoot]);
      }

      await this.setupTapNetwork(net.tapName, net.hostIp, net.guestIp);

      const memoryMib = clampMemoryMib(Math.min(params.memoryMib ?? this.cfg.maxMemoryMib, MAX_VM_MEMORY_MIB));
      // stderr goes to a file so a chatty Firecracker can never block on a full pipe.
      logFd = openSync(join(vmDir, "firecracker.log"), "a", 0o600);
      const argv = jailer
        ? buildJailerArgv(jailer, this.cfg.firecrackerBin, jailId)
        : [this.cfg.firecrackerBin, "--api-sock", socketPath];
      proc = Bun.spawn(argv, { cwd: vmDir, stdin: "ignore", stdout: "ignore", stderr: logFd });
      closeSync(logFd);
      logFd = null;

      const meta: VmMetaFile = { vmId, runId: params.runId, pid: proc.pid, tapName: net.tapName, jailRoot };
      writeFileSync(join(vmDir, "vm.json"), JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });

      for (let i = 0; i < 40; i++) {
        if (existsSync(socketPath)) break;
        await Bun.sleep(50);
      }
      if (!existsSync(socketPath)) {
        throw new Error("Firecracker API socket did not appear within 2s.");
      }

      const bootArgs =
        `console=ttyS0 reboot=k panic=1 pci=off ` +
        `ip=${net.guestIp}::${net.hostIp}:255.255.255.252::eth0:off na_token=${guestToken}`;
      await fcApiPut(socketPath, "/boot-source", {
        kernel_image_path: kernelForApi,
        boot_args: bootArgs,
      });

      await fcApiPut(socketPath, "/drives/rootfs", {
        drive_id: "rootfs",
        path_on_host: rootfsForApi,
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

      // /health is the only unauthenticated guest route.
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
      this.guestTokens.set(vmId, guestToken);

      if (params.envVars && Object.keys(params.envVars).length > 0) {
        await this.callGuest(vmId, "/env", { envVars: params.envVars });
      }
      return info;
    } catch (err) {
      if (logFd !== null) closeSync(logFd);
      proc?.kill("SIGKILL");
      this.vms.delete(vmId);
      this.guestTokens.delete(vmId);
      this.jailRoots.delete(vmId);
      await this.teardownTapNetwork(net.tapName, net.guestIp);
      rmSync(vmDir, { recursive: true, force: true });
      if (jailRoot) rmSync(join(jailRoot, ".."), { recursive: true, force: true });
      throw err;
    }
  }

  private guestHeaders(vmId: string, withJson: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    const token = this.guestTokens.get(vmId);
    if (token) headers.Authorization = `Bearer ${token}`;
    if (withJson) headers["Content-Type"] = "application/json";
    return headers;
  }

  async callGuest<T = unknown>(
    vmId: string,
    path: string,
    body?: unknown,
    timeoutMs = 120_000,
  ): Promise<T> {
    const vm = this.vms.get(vmId);
    if (!vm) throw new GuestRpcError("VM not found", 404);
    vm.lastActivityAt = Date.now();

    let res: Response;
    try {
      res = await fetch(`http://${vm.guestIp}:${vm.guestPort}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: this.guestHeaders(vmId, body !== undefined),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new GuestRpcError(
        `Guest RPC ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    }

    const json = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new GuestRpcError(json.error ?? `Guest RPC ${path} failed (${res.status})`, res.status);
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
        headers: this.guestHeaders(vmId, true),
        body: "{}",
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
      const jailRoot = this.jailRoots.get(vmId);
      if (jailRoot) rmSync(join(jailRoot, ".."), { recursive: true, force: true });
    } finally {
      this.vms.delete(vmId);
      this.guestTokens.delete(vmId);
      this.jailRoots.delete(vmId);
    }
  }
}

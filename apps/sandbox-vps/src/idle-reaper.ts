import type { FirecrackerManager, FirecrackerVmInfo } from "./firecracker";

export interface IdleReaperOptions {
  idleTtlMs: number;
  sweepIntervalMs: number;
  controlPlaneCallbackUrl?: string;
  sharedSecret: string;
}

/**
 * Monitors running Firecracker microVMs on the VPS.
 * When a VM exceeds `idleTtlMs`, notifies the control plane to capture a durable
 * WorkspaceSnapshot and push code to GitHub BEFORE destroying the microVM.
 */
export class VpsIdleReaper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;

  constructor(
    private readonly manager: FirecrackerManager,
    private readonly opts: IdleReaperOptions,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, this.opts.sweepIntervalMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async sweepOnce(now = Date.now()): Promise<string[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    const destroyed: string[] = [];

    try {
      for (const vm of this.manager.listVms()) {
        if (vm.destroying) continue;
        if (now - vm.lastActivityAt < this.opts.idleTtlMs) continue;

        const okToDestroy = await this.flushCodeBeforeDestroy(vm);
        if (okToDestroy) {
          await this.manager.destroyVm(vm.vmId);
          destroyed.push(vm.vmId);
        }
      }
    } finally {
      this.sweeping = false;
    }
    return destroyed;
  }

  private async flushCodeBeforeDestroy(vm: FirecrackerVmInfo): Promise<boolean> {
    try {
      const bundle = await this.manager.callGuest<{
        files: Array<{ path: string; encoding: "utf-8" | "base64"; content: string }>;
        commitHash?: string;
      }>(vm.vmId, "/snapshot", undefined, 25_000);

      if (this.opts.controlPlaneCallbackUrl) {
        const res = await fetch(
          `${this.opts.controlPlaneCallbackUrl.replace(/\/$/, "")}/api/runs/${vm.runId}/pre-destroy-backup`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Sandbox-Secret": this.opts.sharedSecret,
            },
            body: JSON.stringify({
              vmId: vm.vmId,
              commitHash: bundle.commitHash,
              files: bundle.files,
            }),
            signal: AbortSignal.timeout(30_000),
          },
        );
        if (!res.ok) {
          console.error(
            `[idle-reaper] Refusing to destroy ${vm.vmId}: pre-destroy backup returned HTTP ${res.status}`,
          );
          return false;
        }
      }

      return true;
    } catch (err) {
      console.error(
        `[idle-reaper] Failed pre-destroy flush for ${vm.vmId}:`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }
}

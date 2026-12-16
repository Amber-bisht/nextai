import { describe, expect, test } from "bun:test";
import type { FirecrackerManager, FirecrackerVmInfo } from "../../../sandbox-vps/src/firecracker";
import { VpsIdleReaper } from "../../../sandbox-vps/src/idle-reaper";
import { MultiModelRouter, type ChatMessage, type RouterCompletionResult } from "../harness/router";
import { HarnessRunner } from "../harness/state-machine";
import { verifySandbox } from "../harness/verifier";
import { LocalSandboxProvider } from "../infra/sandbox";

describe("Idle VM Pre-Destroy Backup & Harness Reliability", () => {
  test("VpsIdleReaper persists backup/GitHub push strictly BEFORE destroying idle VM", async () => {
    const callOrder: string[] = [];
    const oldFetch = globalThis.fetch;

    const fakeVm: FirecrackerVmInfo = {
      vmId: "vm-run-123-abc",
      runId: "run-123",
      tapName: "fc-tap-1",
      hostIp: "172.22.1.1",
      guestIp: "172.22.1.2",
      guestPort: 9090,
      appPort: 3000,
      memoryMib: 2048,
      vcpuCount: 2,
      rootfsPath: "/tmp/rootfs.ext4",
      socketPath: "/tmp/fc.sock",
      pid: 999999,
      bootedAt: Date.now() - 2_000_000,
      lastActivityAt: Date.now() - 1_000_000,
    };

    const fakeManager = {
      listVms: () => [fakeVm],
      callGuest: async (_vmId: string, path: string) => {
        callOrder.push(`guest:${path}`);
        return {
          commitHash: "abc1234",
          files: [{ path: "src/app/page.tsx", encoding: "utf-8", content: "export default () => null;" }],
        };
      },
      destroyVm: async (vmId: string) => {
        callOrder.push(`destroy:${vmId}`);
      },
    } as unknown as FirecrackerManager;

    globalThis.fetch = (async (url: string | URL | Request) => {
      callOrder.push(`callback:${String(url)}`);
      return new Response(JSON.stringify({ ok: true, pushedToGithub: true }), { status: 200 });
    }) as unknown as typeof fetch;

    try {
      const reaper = new VpsIdleReaper(fakeManager, {
        idleTtlMs: 60_000,
        sweepIntervalMs: 60_000,
        controlPlaneCallbackUrl: "http://control-plane.internal",
        sharedSecret: "test-secret",
      });

      const destroyed = await reaper.sweepOnce(Date.now());
      expect(destroyed).toEqual(["vm-run-123-abc"]);
      expect(callOrder).toEqual([
        "guest:/snapshot",
        "callback:http://control-plane.internal/api/runs/run-123/pre-destroy-backup",
        "destroy:vm-run-123-abc",
      ]);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });

  test("VpsIdleReaper refuses to destroy idle VM if pre-destroy code push/backup fails", async () => {
    let destroyedCalled = false;
    const oldFetch = globalThis.fetch;

    const fakeVm: FirecrackerVmInfo = {
      vmId: "vm-run-safe",
      runId: "run-safe",
      tapName: "fc-tap-2",
      hostIp: "172.22.2.1",
      guestIp: "172.22.2.2",
      guestPort: 9090,
      appPort: 3000,
      memoryMib: 2048,
      vcpuCount: 2,
      rootfsPath: "/tmp/rootfs.ext4",
      socketPath: "/tmp/fc.sock",
      pid: 999998,
      bootedAt: Date.now() - 2_000_000,
      lastActivityAt: Date.now() - 1_000_000,
    };

    const fakeManager = {
      listVms: () => [fakeVm],
      callGuest: async () => ({
        commitHash: "abc1234",
        files: [{ path: "src/app/page.tsx", encoding: "utf-8", content: "export default () => null;" }],
      }),
      destroyVm: async () => {
        destroyedCalled = true;
      },
    } as unknown as FirecrackerManager;

    globalThis.fetch = (async () => new Response("Internal Error", { status: 500 })) as unknown as typeof fetch;

    try {
      const reaper = new VpsIdleReaper(fakeManager, {
        idleTtlMs: 60_000,
        sweepIntervalMs: 60_000,
        controlPlaneCallbackUrl: "http://control-plane.internal",
        sharedSecret: "test-secret",
      });

      const destroyed = await reaper.sweepOnce(Date.now());
      expect(destroyed).toEqual([]);
      expect(destroyedCalled).toBe(false);
    } finally {
      globalThis.fetch = oldFetch;
    }
  });

  test("Gate 2 rejects HTTP 404 routes instead of passing Next.js 404 HTML", async () => {
    const provider = new LocalSandboxProvider();
    const sandbox = await provider.boot("gate2-404");
    try {
      await sandbox.writeFile(
        "src/app/page.tsx",
        `import Link from "next/link";
export default function Home() {
  return (
    <main className="p-8">
      <h1>Gate 2 Home</h1>
      <p>Checking broken internal link detection at runtime.</p>
      <Link href="/does-not-exist">Missing</Link>
    </main>
  );
}
`,
      );
      const res = await verifySandbox(sandbox, ["/"]);
      expect(res.passed).toBe(false);
      expect(res.failedGate).toBe("GATE_2_RUNTIME");
      expect(res.logs).toContain("404");
    } finally {
      await sandbox.destroy();
    }
  }, 30_000);

  test("Coder exiting without modifying any files is rejected instead of shipping blank template", async () => {
    class EmptyCoderRouter extends MultiModelRouter {
      override async generateJSON<T>(): Promise<{
        data: T;
        provider: "gemini-cli";
        model: string;
        totalTokens: number;
      }> {
        return {
          data: {
            appName: "empty-test",
            summary: "Test",
            routes: ["/"],
            apiRoutes: ["/api/health"],
            dbTables: [],
            packages: [],
          } as T,
          provider: "gemini-cli",
          model: "mock",
          totalTokens: 10,
        };
      }

      override async chatCompletion(_params: {
        role: "planner" | "coder" | "triage" | "fixer";
        messages: ChatMessage[];
      }): Promise<RouterCompletionResult> {
        return {
          provider: "gemini-cli",
          model: "mock",
          message: { role: "assistant", content: "I did nothing." },
        };
      }
    }

    const runner = new HarnessRunner(new EmptyCoderRouter(), new LocalSandboxProvider(), {
      maxRepairRetries: 0,
    });
    const { state, sandbox, server } = await runner.run({
      runId: "empty-coder",
      prompt: "Build an app",
      keepServerAlive: false,
    });

    await server?.stop().catch(() => {});
    await sandbox?.destroy().catch(() => {});

    expect(state.phase).toBe("FAILED");
    expect(state.error).toContain("without creating or modifying any files");
  }, 30_000);
});

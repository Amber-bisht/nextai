import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { FirecrackerManager, MAX_VM_MEMORY_MIB } from "./firecracker";
import { VpsIdleReaper } from "./idle-reaper";
import { SingleVpsPlaywrightRunner } from "./playwright-runner";

const app = new Hono();

const sharedSecret = process.env.SANDBOX_VPS_SECRET ?? "";
const previewDomain = process.env.PREVIEW_DOMAIN ?? "preview.localhost";

const manager = new FirecrackerManager({
  firecrackerBin: process.env.FIRECRACKER_BIN ?? "/usr/local/bin/firecracker",
  kernelPath: process.env.FIRECRACKER_KERNEL ?? "/var/lib/next-amber/vmlinux.bin",
  baseRootfsPath: process.env.FIRECRACKER_ROOTFS ?? "/var/lib/next-amber/nextjs16-base.ext4",
  stateDir: process.env.FIRECRACKER_STATE_DIR ?? "/var/lib/next-amber/vms",
  bridgeName: process.env.FIRECRACKER_BRIDGE ?? "fc-br0",
  guestAgentPort: Number(process.env.GUEST_AGENT_PORT ?? 9090),
  maxMemoryMib: MAX_VM_MEMORY_MIB,
});

const playwrightRunner = new SingleVpsPlaywrightRunner();
const reaper = new VpsIdleReaper(manager, {
  idleTtlMs: Number(process.env.SANDBOX_IDLE_TTL_MS ?? 15 * 60_000),
  sweepIntervalMs: Number(process.env.SANDBOX_SWEEP_INTERVAL_MS ?? 60_000),
  controlPlaneCallbackUrl: process.env.CONTROL_PLANE_URL,
  sharedSecret,
});
reaper.start();

function isAuthorized(authHeader?: string): boolean {
  if (!sharedSecret || !authHeader?.startsWith("Bearer ")) return false;
  const token = authHeader.slice(7);
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(sharedSecret, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

app.use("/vms/*", async (c, next) => {
  if (!isAuthorized(c.req.header("Authorization"))) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  await next();
});

app.get("/health", async (c) => {
  return c.json({
    ok: true,
    service: "next-amber-sandbox-vps",
    maxMemoryMib: MAX_VM_MEMORY_MIB,
    activeVms: manager.listVms().length,
    playwrightReady: await playwrightRunner.isHealthy(),
  });
});

app.post("/vms", async (c) => {
  const body = (await c.req.json()) as {
    runId: string;
    memoryMib?: number;
    envVars?: Record<string, string>;
  };
  const vm = await manager.bootVm(body);
  return c.json({
    vmId: vm.vmId,
    guestIp: vm.guestIp,
    memoryMib: vm.memoryMib,
    previewUrl: `https://${vm.runId}.${previewDomain}`,
  });
});

app.post("/vms/:id/exec", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/exec", body, 125_000);
  return c.json(out);
});

app.post("/vms/:id/files/read", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/files/read", body);
  return c.json(out);
});

app.post("/vms/:id/files/write", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/files/write", body);
  return c.json(out);
});

app.post("/vms/:id/files/delete", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/files/delete", body);
  return c.json(out);
});

app.post("/vms/:id/files/list", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/files/list", body);
  return c.json(out);
});

app.post("/vms/:id/files/grep", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/files/grep", body);
  return c.json(out);
});

app.post("/vms/:id/docs/list", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/docs/list", body);
  return c.json(out);
});

app.post("/vms/:id/env", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/env", body);
  return c.json(out);
});

app.post("/vms/:id/git/checkpoint", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/git/checkpoint", body);
  return c.json(out);
});

app.get("/vms/:id/git/checkpoints", async (c) => {
  const out = await manager.callGuest(c.req.param("id"), "/git/checkpoints");
  return c.json(out);
});

app.post("/vms/:id/git/diff", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/git/diff", body);
  return c.json(out);
});

app.post("/vms/:id/git/rollback", async (c) => {
  const body = await c.req.json();
  const out = await manager.callGuest(c.req.param("id"), "/git/rollback", body);
  return c.json(out);
});

app.post("/vms/:id/server/start", async (c) => {
  const vmId = c.req.param("id");
  const vm = manager.getVm(vmId);
  if (!vm) return c.json({ error: "VM not found" }, 404);
  await manager.callGuest(vmId, "/server/start", { port: vm.appPort }, 30_000);
  return c.json({
    port: vm.appPort,
    previewUrl: `https://${vm.runId}.${previewDomain}`,
    internalUrl: `http://${vm.guestIp}:${vm.appPort}`,
  });
});

app.post("/vms/:id/server/stop", async (c) => {
  await manager.callGuest(c.req.param("id"), "/server/stop", {});
  return c.json({ ok: true });
});

app.post("/vms/:id/verify-runtime", async (c) => {
  const vmId = c.req.param("id");
  const vm = manager.getVm(vmId);
  if (!vm) return c.json({ error: "VM not found" }, 404);
  const body = (await c.req.json()) as { routes?: string[]; apiRoutes?: string[] };

  await manager.callGuest(vmId, "/server/start", { port: vm.appPort }, 30_000);
  try {
    const result = await playwrightRunner.verify({
      baseUrl: `http://${vm.guestIp}:${vm.appPort}`,
      routes: body.routes ?? ["/"],
      apiRoutes: body.apiRoutes,
    });
    return c.json(result);
  } finally {
    await manager.callGuest(vmId, "/server/stop", {}).catch(() => {});
  }
});

app.get("/vms/:id/snapshot", async (c) => {
  const out = await manager.callGuest(c.req.param("id"), "/snapshot");
  return c.json(out);
});

app.delete("/vms/:id", async (c) => {
  await manager.destroyVm(c.req.param("id"));
  return c.json({ ok: true });
});

process.on("SIGTERM", async () => {
  reaper.stop();
  await playwrightRunner.close();
  for (const vm of manager.listVms()) {
    await manager.destroyVm(vm.vmId).catch(() => {});
  }
  process.exit(0);
});

const port = Number(process.env.VPS_AGENT_PORT ?? 8443);
console.log(`[sandbox-vps] listening on :${port} (max Firecracker RAM=${MAX_VM_MEMORY_MIB} MiB)`);

export default {
  port,
  fetch: app.fetch,
};

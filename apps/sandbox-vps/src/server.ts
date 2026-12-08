import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { FirecrackerManager, GuestRpcError, jailerConfigFromEnv, MAX_VM_MEMORY_MIB } from "./firecracker";
import { VpsIdleReaper } from "./idle-reaper";
import { SingleVpsPlaywrightRunner } from "./playwright-runner";
import { isValidRunId, proxyPreviewRequest, resolvePreviewRoute, RUN_ID_RE } from "./preview-proxy";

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
  jailer: jailerConfigFromEnv(),
});

const playwrightRunner = new SingleVpsPlaywrightRunner();
const reaper = new VpsIdleReaper(manager, {
  idleTtlMs: Number(process.env.SANDBOX_IDLE_TTL_MS ?? 15 * 60_000),
  sweepIntervalMs: Number(process.env.SANDBOX_SWEEP_INTERVAL_MS ?? 60_000),
  controlPlaneCallbackUrl: process.env.CONTROL_PLANE_URL,
  sharedSecret,
});

function isAuthorized(authHeader?: string): boolean {
  if (!sharedSecret || !authHeader?.startsWith("Bearer ")) return false;
  const token = authHeader.slice(7);
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(sharedSecret, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

async function readBody<T = Record<string, unknown>>(req: { json: () => Promise<unknown> }): Promise<T> {
  try {
    const body = await req.json();
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("not an object");
    return body as T;
  } catch {
    throw new HttpError("Request body must be a JSON object", 400);
  }
}

app.onError((err, c) => {
  let status = 500;
  if (err instanceof HttpError) status = err.status;
  else if (err instanceof GuestRpcError) status = err.status >= 400 && err.status < 600 ? err.status : 502;
  if (status >= 500) console.error(`[sandbox-vps] ${c.req.method} ${c.req.path}:`, err.message);
  return c.json({ error: err.message }, status as 500);
});

// S13: `<runId>.<PREVIEW_DOMAIN>` is streamed to that VM's app port. No bearer secret:
// the run id is unguessable and only a known VM's app port can ever be reached.
app.use("*", async (c, next) => {
  const route = resolvePreviewRoute(c.req.header("host"), previewDomain, manager.listVms());
  if (route.kind === "not-preview") return next();
  if (route.kind === "unknown-run") {
    return c.text("Preview not found or no longer running.", 404);
  }
  manager.touch(route.vmId);
  return proxyPreviewRequest(c.req.raw, route.target);
});

app.use("/vms/*", async (c, next) => {
  if (!isAuthorized(c.req.header("Authorization"))) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  await next();
});
app.use("/vms", async (c, next) => {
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

const EnvVarsSchema = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(8192));

const BootBodySchema = z.object({
  runId: z.string().regex(RUN_ID_RE, "runId must match /^run-[a-z0-9-]{8,64}$/i"),
  memoryMib: z.number().int().positive().optional(),
  envVars: EnvVarsSchema.optional(),
});

function formatZodError(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
}

app.post("/vms", async (c) => {
  const parsed = BootBodySchema.safeParse(await readBody(c.req));
  if (!parsed.success || !isValidRunId(parsed.data.runId)) {
    return c.json({ error: parsed.success ? "Invalid runId" : formatZodError(parsed.error) }, 400);
  }
  const vm = await manager.bootVm(parsed.data);
  return c.json({
    vmId: vm.vmId,
    guestIp: vm.guestIp,
    memoryMib: vm.memoryMib,
    previewUrl: `https://${vm.runId}.${previewDomain}`,
  });
});

app.get("/vms/:id", (c) => {
  const vmId = c.req.param("id");
  const vm = manager.getVm(vmId);
  if (!vm || !manager.isVmAlive(vmId)) {
    if (vm && !vm.destroying) {
      // Firecracker process is gone: release its TAP and state in the background.
      void manager.destroyVm(vmId).catch(() => {});
    }
    return c.json({ error: "VM not found" }, 404);
  }
  return c.json({ vmId: vm.vmId, runId: vm.runId, alive: true });
});

const ExecBodySchema = z.object({
  argv: z.array(z.string()).min(1),
  timeoutMs: z.number().int().positive().max(15 * 60_000).optional(),
  env: EnvVarsSchema.optional(),
});

app.post("/vms/:id/exec", async (c) => {
  const raw = await readBody(c.req);
  if ("cmd" in raw) {
    return c.json({ error: "The shell form `cmd` is not supported; send `argv` (string[])." }, 400);
  }
  const parsed = ExecBodySchema.safeParse(raw);
  if (!parsed.success) return c.json({ error: formatZodError(parsed.error) }, 400);
  const timeoutMs = parsed.data.timeoutMs ?? 60_000;
  const out = await manager.callGuest(c.req.param("id"), "/exec", parsed.data, timeoutMs + 10_000);
  return c.json(out);
});

/** Routes that forward a JSON body unchanged to the same guest path. */
const PASSTHROUGH_POST = [
  "/files/read",
  "/files/read-many",
  "/files/write",
  "/files/delete",
  "/files/list",
  "/files/grep",
  "/docs/list",
  "/env",
  "/git/checkpoint",
  "/git/diff",
  "/git/rollback",
];
for (const path of PASSTHROUGH_POST) {
  app.post(`/vms/:id${path}`, async (c) => {
    const body = await readBody(c.req);
    const out = await manager.callGuest(c.req.param("id"), path, body);
    return c.json(out);
  });
}

app.get("/vms/:id/git/checkpoints", async (c) => {
  const out = await manager.callGuest(c.req.param("id"), "/git/checkpoints");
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
  const body = await readBody<{ routes?: unknown; apiRoutes?: unknown }>(c.req);
  const asStrings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);

  await manager.callGuest(vmId, "/server/start", { port: vm.appPort }, 30_000);
  try {
    const result = await playwrightRunner.verify({
      baseUrl: `http://${vm.guestIp}:${vm.appPort}`,
      routes: asStrings(body.routes) ?? ["/"],
      apiRoutes: asStrings(body.apiRoutes),
    });
    manager.touch(vmId);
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

function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost" || host.startsWith("127.");
}

const port = Number(process.env.VPS_AGENT_PORT ?? 8443);
const hostname = process.env.VPS_AGENT_HOST?.trim() || "0.0.0.0";
const certFile = process.env.VPS_TLS_CERT_FILE?.trim();
const keyFile = process.env.VPS_TLS_KEY_FILE?.trim();
if (Boolean(certFile) !== Boolean(keyFile)) {
  throw new Error("Set both VPS_TLS_CERT_FILE and VPS_TLS_KEY_FILE, or neither.");
}
if (!sharedSecret) {
  console.warn("[sandbox-vps] WARNING: SANDBOX_VPS_SECRET is empty; every /vms request will be rejected.");
}
if (!certFile && !isLoopbackHost(hostname)) {
  console.warn(
    "\n[sandbox-vps] ============================================================\n" +
      `[sandbox-vps] WARNING: serving PLAIN HTTP on ${hostname}:${port}.\n` +
      "[sandbox-vps] The shared secret and user env values cross this link in clear text.\n" +
      "[sandbox-vps] Set VPS_TLS_CERT_FILE/VPS_TLS_KEY_FILE, or bind VPS_AGENT_HOST=127.0.0.1\n" +
      "[sandbox-vps] behind a TLS proxy (see deploy/Caddyfile.example).\n" +
      "[sandbox-vps] ============================================================\n",
  );
}

try {
  await manager.ensureHostFirewall();
} catch (err) {
  console.error("[sandbox-vps] could not install host firewall rules:", err instanceof Error ? err.message : err);
}
try {
  const cleaned = await manager.reconcileLeftovers();
  for (const line of cleaned) console.log(`[sandbox-vps] reconcile: ${line}`);
  if (cleaned.length === 0) console.log("[sandbox-vps] reconcile: nothing left over from a previous process");
} catch (err) {
  console.error("[sandbox-vps] reconcile failed:", err instanceof Error ? err.message : err);
}
reaper.start();

Bun.serve({
  port,
  hostname,
  // Exec/build calls can take minutes; per-call timeouts bound them.
  idleTimeout: 0,
  ...(certFile && keyFile ? { tls: { cert: Bun.file(certFile), key: Bun.file(keyFile) } } : {}),
  fetch: app.fetch,
});
console.log(
  `[sandbox-vps] listening on ${certFile ? "https" : "http"}://${hostname}:${port} ` +
    `(max Firecracker RAM=${MAX_VM_MEMORY_MIB} MiB, previews on *.${previewDomain})`,
);

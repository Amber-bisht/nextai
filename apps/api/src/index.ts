import { createApp } from "./app";
import { assertSessionSecretConfigured } from "./infra/crypto";
import { closePrisma } from "./infra/db";
import { flushTelemetry, logStructured, runEventBus } from "./infra/observability";
import { flushPendingRunStates } from "./infra/runs-store";
import { shutdownAllActiveSandboxes, startRunMaintenance } from "./routes/runs";

// Fail fast on a missing or placeholder SESSION_SECRET.
assertSessionSecretConfigured();

const { app } = createApp();

// Run heartbeats, stale-run reconcile (now and every minute) and the idle sandbox reaper.
// Run state lives in this process: deploy the API as a single replica.
const stopMaintenance = startRunMaintenance();

let shuttingDown = false;
async function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  logStructured("info", "api.shutdown");
  stopMaintenance();
  runEventBus.close();
  await shutdownAllActiveSandboxes().catch(() => {});
  await flushTelemetry().catch(() => {});
  await flushPendingRunStates().catch(() => {});
  await closePrisma().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => void gracefulShutdown());
process.on("SIGTERM", () => void gracefulShutdown());

const port = Number(process.env.PORT ?? 4000);
logStructured("info", "api.listening", {
  port,
  sandboxProvider: process.env.SANDBOX_PROVIDER ?? "local",
  redisFanout: Boolean(process.env.REDIS_URL),
});

export default {
  port,
  fetch: app.fetch,
  // Bun's own cap; the per-route limit is enforced by the bodyLimit middleware in app.ts.
  maxRequestBodySize: 128 * 1024 * 1024,
};

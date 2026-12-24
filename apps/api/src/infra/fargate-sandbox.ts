import { randomBytes } from "node:crypto";
import { DescribeNetworkInterfacesCommand, EC2Client } from "@aws-sdk/client-ec2";
import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  RunTaskCommand,
  StopTaskCommand,
  type Task,
} from "@aws-sdk/client-ecs";
import { sanitizeEnvVars } from "../harness/guardrails";
import {
  DEFAULT_RPC_TIMEOUT_MS,
  RemoteSandboxInstance,
  SandboxRpcError,
  type SandboxInstance,
  type SandboxProvider,
} from "./sandbox";

export interface FargateSandboxConfig {
  region: string;
  cluster: string;
  taskDefinition: string;
  containerName: string;
  subnets: string[];
  securityGroupId: string;
  capacityProvider: "FARGATE_SPOT" | "FARGATE";
  guestPort: number;
  appPort: number;
  idleTtlMs: number;
  bootTimeoutMs: number;
  previewDomain?: string;
}

interface EcsClientLike {
  send(command: unknown): Promise<unknown>;
}

interface Ec2ClientLike {
  send(command: unknown): Promise<unknown>;
}

interface ActiveFargateTask {
  runId: string;
  taskArn: string;
  publicIp: string;
  token: string;
  previewUrl: string;
}

function readConfigFromEnv(env: Record<string, string | undefined> = process.env): FargateSandboxConfig {
  const region = env.AWS_REGION?.trim() || "ap-southeast-2";
  const cluster = env.ECS_CLUSTER?.trim() || "nextai-sandbox-cluster";
  const taskDefinition = env.ECS_TASK_DEFINITION?.trim() || "nextai-sandbox";
  const containerName = env.ECS_CONTAINER_NAME?.trim() || "sandbox";
  const subnets = (env.ECS_SUBNET_IDS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const securityGroupId = env.ECS_SECURITY_GROUP_ID?.trim() || "";
  const cap = (env.ECS_CAPACITY_PROVIDER ?? "FARGATE_SPOT").trim().toUpperCase();
  return {
    region,
    cluster,
    taskDefinition,
    containerName,
    subnets,
    securityGroupId,
    capacityProvider: cap === "FARGATE" ? "FARGATE" : "FARGATE_SPOT",
    guestPort: Number(env.GUEST_AGENT_PORT ?? 9090),
    appPort: Number(env.APP_PORT ?? 3000),
    idleTtlMs: Math.max(60_000, Number(env.SANDBOX_IDLE_TTL_MS ?? 15 * 60_000)),
    bootTimeoutMs: Math.max(15_000, Number(env.FARGATE_BOOT_TIMEOUT_MS ?? 120_000)),
    previewDomain: env.FARGATE_PREVIEW_DOMAIN?.trim() || undefined,
  };
}

function extractEniId(task: Task): string | undefined {
  for (const att of task.attachments ?? []) {
    if (att.type !== "ElasticNetworkInterface") continue;
    const match = att.details?.find((d) => d.name === "networkInterfaceId");
    if (match?.value) return match.value;
  }
  return undefined;
}

function isCapacityFailure(failures: Array<{ reason?: string }> | undefined): boolean {
  if (!failures || failures.length === 0) return false;
  return failures.some((f) =>
    /capacity|insufficient|unavailable|spot|no container/i.test(f.reason ?? ""),
  );
}

/**
 * Zero-idle AWS ECS Fargate sandbox provider:
 * - Launches one ephemeral Fargate task per run (defaulting to FARGATE_SPOT with FARGATE fallback)
 * - Uses public subnets (`assignPublicIp: ENABLED`) + locked Security Group (no NAT Gateway, no ALB)
 * - Reuses `guest-agent.ts` + in-container Playwright Gate 2 runner via `RemoteSandboxInstance`
 */
export class FargateSandboxProvider implements SandboxProvider {
  readonly name = "fargate" as const;
  private readonly cfg: FargateSandboxConfig;
  private readonly ecs: EcsClientLike;
  private readonly ec2: Ec2ClientLike;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly tasksByArn = new Map<string, ActiveFargateTask>();
  private static readonly tasksByRunId = new Map<string, ActiveFargateTask>();

  constructor(opts?: {
    config?: Partial<FargateSandboxConfig>;
    ecsClient?: EcsClientLike;
    ec2Client?: Ec2ClientLike;
    fetchFn?: typeof fetch;
    sleepFn?: (ms: number) => Promise<void>;
  }) {
    this.cfg = { ...readConfigFromEnv(), ...(opts?.config ?? {}) };
    this.ecs = opts?.ecsClient ?? new ECSClient({ region: this.cfg.region });
    this.ec2 = opts?.ec2Client ?? new EC2Client({ region: this.cfg.region });
    this.fetchFn = opts?.fetchFn ?? globalThis.fetch;
    this.sleepFn = opts?.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private assertConfigured(): void {
    if (this.cfg.subnets.length === 0 || !this.cfg.securityGroupId) {
      throw new Error(
        "ECS_SUBNET_IDS and ECS_SECURITY_GROUP_ID are required when SANDBOX_PROVIDER=fargate",
      );
    }
  }

  private makeRpc(task: ActiveFargateTask) {
    const baseUrl = `http://${task.publicIp}:${this.cfg.guestPort}`;
    return async <T>(
      path: string,
      method: "GET" | "POST" | "DELETE",
      body?: unknown,
      signal?: AbortSignal,
      timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    ): Promise<T> => {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
      const res = await this.fetchFn(`${baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${task.token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: combinedSignal,
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        const errMsg = typeof json.error === "string" ? json.error : "";
        throw new SandboxRpcError(
          errMsg || `Fargate sandbox RPC ${path} failed (${res.status})`,
          res.status,
        );
      }
      return json as T;
    };
  }

  private buildInstance(task: ActiveFargateTask): SandboxInstance {
    return new RemoteSandboxInstance(task.taskArn, task.previewUrl, this.makeRpc(task), {
      provider: "fargate",
      workDir: `fargate:${task.taskArn}`,
      routePrefix: "",
      destroyFn: async () => {
        await this.stopTask(task.taskArn);
      },
    });
  }

  private async runTaskWithProvider(
    capacityProvider: "FARGATE_SPOT" | "FARGATE",
    runId: string,
    token: string,
  ): Promise<{ taskArn?: string; failures?: Array<{ reason?: string }> }> {
    const out = (await this.ecs.send(
      new RunTaskCommand({
        cluster: this.cfg.cluster,
        taskDefinition: this.cfg.taskDefinition,
        count: 1,
        capacityProviderStrategy: [{ capacityProvider, weight: 1 }],
        networkConfiguration: {
          awsvpcConfiguration: {
            subnets: this.cfg.subnets,
            securityGroups: [this.cfg.securityGroupId],
            assignPublicIp: "ENABLED",
          },
        },
        overrides: {
          containerOverrides: [
            {
              name: this.cfg.containerName,
              environment: [
                { name: "RUN_ID", value: runId },
                { name: "GUEST_AGENT_TOKEN", value: token },
                { name: "IDLE_TTL_MS", value: String(this.cfg.idleTtlMs) },
                { name: "GUEST_AGENT_PORT", value: String(this.cfg.guestPort) },
                { name: "APP_PORT", value: String(this.cfg.appPort) },
              ],
            },
          ],
        },
      }),
    )) as { tasks?: Task[]; failures?: Array<{ reason?: string }> };

    return { taskArn: out.tasks?.[0]?.taskArn, failures: out.failures };
  }

  private async waitForRunningTask(taskArn: string): Promise<string> {
    const deadline = Date.now() + this.cfg.bootTimeoutMs;
    while (Date.now() < deadline) {
      const desc = (await this.ecs.send(
        new DescribeTasksCommand({ cluster: this.cfg.cluster, tasks: [taskArn] }),
      )) as { tasks?: Task[] };
      const task = desc.tasks?.[0];
      if (!task) throw new Error(`Fargate task ${taskArn} disappeared before becoming RUNNING.`);
      if (task.lastStatus === "STOPPED") {
        throw new Error(
          `Fargate task stopped during boot: ${task.stoppedReason ?? task.stopCode ?? "unknown reason"}`,
        );
      }
      if (task.lastStatus === "RUNNING") {
        const eniId = extractEniId(task);
        if (eniId) {
          const eniRes = (await this.ec2.send(
            new DescribeNetworkInterfacesCommand({ NetworkInterfaceIds: [eniId] }),
          )) as { NetworkInterfaces?: Array<{ Association?: { PublicIp?: string } }> };
          const ip = eniRes.NetworkInterfaces?.[0]?.Association?.PublicIp;
          if (ip) return ip;
        }
      }
      await this.sleepFn(2_000);
    }
    throw new Error(`Timed out waiting for Fargate task ${taskArn} to reach RUNNING with a public IP.`);
  }

  private async waitForHealth(publicIp: string): Promise<void> {
    const deadline = Date.now() + Math.min(45_000, this.cfg.bootTimeoutMs);
    while (Date.now() < deadline) {
      const res = await this.fetchFn(`http://${publicIp}:${this.cfg.guestPort}/health`, {
        signal: AbortSignal.timeout(3_000),
      }).catch(() => null);
      if (res?.ok) return;
      await this.sleepFn(1_000);
    }
    throw new Error(`Fargate sandbox agent at ${publicIp}:${this.cfg.guestPort} did not pass /health.`);
  }

  private async stopTask(taskArn: string): Promise<void> {
    const existing = this.tasksByArn.get(taskArn);
    if (existing) {
      FargateSandboxProvider.tasksByRunId.delete(existing.runId);
    }
    this.tasksByArn.delete(taskArn);
    await this.ecs
      .send(
        new StopTaskCommand({
          cluster: this.cfg.cluster,
          task: taskArn,
          reason: "nextai sandbox destroyed",
        }),
      )
      .catch(() => {});
  }

  async boot(runId: string, envVars: Record<string, string> = {}): Promise<SandboxInstance> {
    this.assertConfigured();
    const token = randomBytes(32).toString("hex");
    let launch = await this.runTaskWithProvider(this.cfg.capacityProvider, runId, token);
    if (!launch.taskArn && this.cfg.capacityProvider === "FARGATE_SPOT" && isCapacityFailure(launch.failures)) {
      launch = await this.runTaskWithProvider("FARGATE", runId, token);
    }
    if (!launch.taskArn) {
      const reasons = (launch.failures ?? []).map((f) => f.reason).filter(Boolean).join("; ");
      throw new Error(`Failed to launch Fargate sandbox task: ${reasons || "no task returned"}`);
    }

    const taskArn = launch.taskArn;
    try {
      const publicIp = await this.waitForRunningTask(taskArn);
      await this.waitForHealth(publicIp);
      const previewUrl = this.cfg.previewDomain
        ? `https://${runId}.${this.cfg.previewDomain}`
        : `http://${publicIp}:${this.cfg.appPort}`;
      const record: ActiveFargateTask = { runId, taskArn, publicIp, token, previewUrl };
      this.tasksByArn.set(taskArn, record);
      FargateSandboxProvider.tasksByRunId.set(runId, record);
      const instance = this.buildInstance(record);
      const clean = sanitizeEnvVars(envVars);
      if (Object.keys(clean).length > 0) {
        await instance.writeEnvFiles(clean);
      }
      return instance;
    } catch (err) {
      await this.stopTask(taskArn);
      throw err;
    }
  }

  /** Rehydrates only if the bearer token for the running task is still cached in this API process. */
  rehydrate(_runId: string, workDir: string): SandboxInstance | null {
    if (!workDir.startsWith("fargate:")) return null;
    const taskArn = workDir.slice("fargate:".length);
    const task = this.tasksByArn.get(taskArn);
    return task ? this.buildInstance(task) : null;
  }

  async isAlive(instance: SandboxInstance): Promise<boolean> {
    if (instance.provider !== "fargate") return false;
    try {
      const desc = (await this.ecs.send(
        new DescribeTasksCommand({ cluster: this.cfg.cluster, tasks: [instance.id] }),
      )) as { tasks?: Task[] };
      return desc.tasks?.[0]?.lastStatus === "RUNNING";
    } catch {
      return false;
    }
  }

  static async getPreviewTarget(runId: string): Promise<string | null> {
    const appPort = Number(process.env.APP_PORT ?? 3000);
    const cached = FargateSandboxProvider.tasksByRunId.get(runId);
    if (cached) {
      return `http://${cached.publicIp}:${appPort}`;
    }

    // Fallback after API restart/deploy: discover running task from ECS by RUN_ID env override.
    try {
      const cfg = readConfigFromEnv();
      const ecs = new ECSClient({ region: cfg.region });
      const list = await ecs.send(new ListTasksCommand({ cluster: cfg.cluster, desiredStatus: "RUNNING" }));
      const arns = list.taskArns ?? [];
      if (arns.length === 0) return null;

      const desc = await ecs.send(new DescribeTasksCommand({ cluster: cfg.cluster, tasks: arns }));
      for (const task of desc.tasks ?? []) {
        const envList = task.overrides?.containerOverrides?.[0]?.environment ?? [];
        const taskRunId = envList.find((e) => e.name === "RUN_ID")?.value;
        if (taskRunId !== runId || !task.taskArn) continue;
        const eniId = extractEniId(task);
        if (!eniId) continue;
        const ec2 = new EC2Client({ region: cfg.region });
        const eniRes = await ec2.send(new DescribeNetworkInterfacesCommand({ NetworkInterfaceIds: [eniId] }));
        const publicIp = eniRes.NetworkInterfaces?.[0]?.Association?.PublicIp;
        if (!publicIp) continue;
        const previewUrl = cfg.previewDomain ? `https://${runId}.${cfg.previewDomain}` : `http://${publicIp}:${appPort}`;
        FargateSandboxProvider.tasksByRunId.set(runId, {
          runId,
          taskArn: task.taskArn,
          publicIp,
          token: "",
          previewUrl,
        });
        return `http://${publicIp}:${appPort}`;
      }
    } catch {
      return null;
    }
    return null;
  }
}

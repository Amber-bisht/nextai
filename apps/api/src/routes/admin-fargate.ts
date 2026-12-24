import { Hono } from "hono";
import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  StopTaskCommand,
} from "@aws-sdk/client-ecs";
import { getSession, isAdminEmail } from "../infra/session";

export const adminFargateRoute = new Hono();

function getEcsConfig() {
  return {
    region: process.env.AWS_REGION?.trim() || "ap-southeast-2",
    cluster: process.env.ECS_CLUSTER?.trim() || "nextai-sandbox-cluster",
  };
}

function getTaskIdFromArn(arn: string): string {
  const parts = arn.split("/");
  return parts[parts.length - 1] || arn;
}

adminFargateRoute.use("*", async (c, next) => {
  const session = await getSession(c);
  if (!session.googleUser) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  if (!isAdminEmail(session.googleUser.email)) {
    return c.json({ error: "Forbidden: admin access required" }, 403);
  }
  return next();
});

adminFargateRoute.get("/fargate-tasks", async (c) => {
  const { region, cluster } = getEcsConfig();
  const ecs = new ECSClient({ region });

  const [runningRes, stoppedRes] = await Promise.all([
    ecs.send(new ListTasksCommand({ cluster, desiredStatus: "RUNNING" })),
    ecs.send(new ListTasksCommand({ cluster, desiredStatus: "STOPPED", maxResults: 10 })),
  ]);

  const arns = Array.from(
    new Set([...(runningRes.taskArns ?? []), ...(stoppedRes.taskArns ?? [])]),
  ).slice(0, 50);

  if (arns.length === 0) {
    return c.json({ cluster, region, tasks: [] });
  }

  const desc = await ecs.send(new DescribeTasksCommand({ cluster, tasks: arns }));
  const tasks = (desc.tasks ?? []).map((t) => {
    const envList = t.overrides?.containerOverrides?.[0]?.environment ?? [];
    const runId = envList.find((e) => e.name === "RUN_ID")?.value ?? null;
    return {
      taskArn: t.taskArn ?? "",
      taskId: t.taskArn ? getTaskIdFromArn(t.taskArn) : "",
      runId,
      lastStatus: t.lastStatus ?? "UNKNOWN",
      desiredStatus: t.desiredStatus ?? "UNKNOWN",
      capacityProviderName: t.capacityProviderName ?? null,
      cpu: t.cpu ?? null,
      memory: t.memory ?? null,
      createdAt: t.createdAt ? t.createdAt.toISOString() : null,
      startedAt: t.startedAt ? t.startedAt.toISOString() : null,
      stoppedAt: t.stoppedAt ? t.stoppedAt.toISOString() : null,
      stoppedReason: t.stoppedReason ?? null,
    };
  });

  // Running/pending tasks first, newest first
  tasks.sort((a, b) => {
    const aActive = a.lastStatus !== "STOPPED" ? 0 : 1;
    const bActive = b.lastStatus !== "STOPPED" ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    return (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
  });

  return c.json({ cluster, region, tasks });
});

adminFargateRoute.post("/fargate-tasks/:taskId/stop", async (c) => {
  const taskId = c.req.param("taskId").trim();
  if (!/^[a-zA-Z0-9-]+$/.test(taskId)) {
    return c.json({ error: "Invalid task ID" }, 400);
  }
  const { region, cluster } = getEcsConfig();
  const ecs = new ECSClient({ region });
  await ecs.send(
    new StopTaskCommand({
      cluster,
      task: taskId,
      reason: "Stopped manually from admin /ec2 console",
    }),
  );
  return c.json({ ok: true, taskId });
});

adminFargateRoute.post("/fargate-tasks/stop-all", async (c) => {
  const { region, cluster } = getEcsConfig();
  const ecs = new ECSClient({ region });
  const list = await ecs.send(new ListTasksCommand({ cluster, desiredStatus: "RUNNING" }));
  const arns = list.taskArns ?? [];
  await Promise.all(
    arns.map((task) =>
      ecs.send(
        new StopTaskCommand({
          cluster,
          task,
          reason: "Emergency stop-all from admin /ec2 console",
        }),
      ),
    ),
  );
  return c.json({ ok: true, stoppedCount: arns.length });
});

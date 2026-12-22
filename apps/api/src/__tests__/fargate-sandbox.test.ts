import { describe, expect, test } from "bun:test";
import { FargateSandboxProvider } from "../infra/fargate-sandbox";
import { createSandboxProvider } from "../infra/sandbox";

describe("FargateSandboxProvider", () => {
  test("falls back from FARGATE_SPOT to FARGATE, resolves public IP, pushes env, and routes RPC without /vms prefix", async () => {
    const ecsCommands: Array<{ name: string; input: Record<string, unknown> }> = [];
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    let runTaskAttempt = 0;

    const fakeEcs = {
      async send(cmd: unknown) {
        const c = cmd as { constructor: { name: string }; input: Record<string, unknown> };
        ecsCommands.push({ name: c.constructor.name, input: c.input });
        if (c.constructor.name === "RunTaskCommand") {
          runTaskAttempt += 1;
          if (runTaskAttempt === 1) {
            return { tasks: [], failures: [{ reason: "CAPACITY_UNAVAILABLE" }] };
          }
          return { tasks: [{ taskArn: "arn:aws:ecs:ap-southeast-2:123:task/c/t1" }], failures: [] };
        }
        if (c.constructor.name === "DescribeTasksCommand") {
          return {
            tasks: [
              {
                taskArn: "arn:aws:ecs:ap-southeast-2:123:task/c/t1",
                lastStatus: "RUNNING",
                attachments: [
                  {
                    type: "ElasticNetworkInterface",
                    details: [{ name: "networkInterfaceId", value: "eni-123" }],
                  },
                ],
              },
            ],
          };
        }
        return {};
      },
    };

    const fakeEc2 = {
      async send() {
        return { NetworkInterfaces: [{ Association: { PublicIp: "203.0.113.10" } }] };
      },
    };

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      fetchCalls.push({ url, init });
      if (url.endsWith("/health")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (url.endsWith("/env")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      if (url.endsWith("/verify-runtime")) {
        return new Response(
          JSON.stringify({ passed: true, logs: "ok", durationMs: 50, checkedRoutes: ["/"] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    }) as unknown as typeof fetch;

    const provider = new FargateSandboxProvider({
      config: {
        region: "ap-southeast-2",
        cluster: "nextai-sandbox-cluster",
        taskDefinition: "nextai-sandbox",
        containerName: "sandbox",
        subnets: ["subnet-1"],
        securityGroupId: "sg-1",
        capacityProvider: "FARGATE_SPOT",
      },
      ecsClient: fakeEcs,
      ec2Client: fakeEc2,
      fetchFn: fakeFetch,
      sleepFn: async () => {},
    });

    const instance = await provider.boot("run-test-1", { FOO: "bar" });
    expect(instance.provider).toBe("fargate");
    expect(instance.workDir).toBe("fargate:arn:aws:ecs:ap-southeast-2:123:task/c/t1");
    expect(runTaskAttempt).toBe(2);

    const runStrategies = ecsCommands
      .filter((c) => c.name === "RunTaskCommand")
      .map((c) => (c.input.capacityProviderStrategy as Array<{ capacityProvider: string }>)[0]!.capacityProvider);
    expect(runStrategies).toEqual(["FARGATE_SPOT", "FARGATE"]);

    const envCall = fetchCalls.find((c) => c.url === "http://203.0.113.10:9090/env");
    expect(envCall).toBeDefined();
    expect(new Headers(envCall?.init?.headers).get("authorization")).toMatch(/^Bearer [a-f0-9]{64}$/);
    expect(JSON.parse(String(envCall?.init?.body))).toEqual({ envVars: { FOO: "bar" }, replace: false });

    const verifyRes = await instance.verifyRuntime!(["/"]);
    expect(verifyRes.passed).toBe(true);
    expect(fetchCalls.some((c) => c.url === "http://203.0.113.10:9090/verify-runtime")).toBe(true);
    expect(fetchCalls.some((c) => c.url.includes("/vms/"))).toBe(false);

    expect(await provider.isAlive!(instance)).toBe(true);
    expect(provider.rehydrate!("run-test-1", instance.workDir)?.id).toBe(instance.id);
    expect(provider.rehydrate!("run-test-1", "fargate:unknown-arn")).toBeNull();

    await instance.destroy();
    expect(ecsCommands.some((c) => c.name === "StopTaskCommand")).toBe(true);
    expect(provider.rehydrate!("run-test-1", instance.workDir)).toBeNull();
  });

  test("isAlive returns false when task is STOPPED", async () => {
    const provider = new FargateSandboxProvider({
      config: { subnets: ["subnet-1"], securityGroupId: "sg-1" },
      ecsClient: { async send() { return { tasks: [{ lastStatus: "STOPPED" }] }; } },
      ec2Client: { async send() { return {}; } },
      sleepFn: async () => {},
    });
    const fakeInstance = { id: "task-stopped", provider: "fargate" as const } as unknown as import("../infra/sandbox").SandboxInstance;
    expect(await provider.isAlive!(fakeInstance)).toBe(false);
  });

  test("createSandboxProvider selects fargate when SANDBOX_PROVIDER=fargate", () => {
    const prev = process.env.SANDBOX_PROVIDER;
    process.env.SANDBOX_PROVIDER = "fargate";
    try {
      const provider = createSandboxProvider();
      expect(provider.name).toBe("fargate");
    } finally {
      if (prev === undefined) delete process.env.SANDBOX_PROVIDER;
      else process.env.SANDBOX_PROVIDER = prev;
    }
  });
});

import { describe, expect, test } from "bun:test";
import { buildCodebaseContext, extractPromptKeywords } from "../harness/codebase-context";
import { MultiModelRouter, type ChatMessage, type RouterCompletionResult } from "../harness/router";
import { HarnessRunner } from "../harness/state-machine";
import { verifySandbox } from "../harness/verifier";
import { LocalSandboxProvider } from "../infra/sandbox";

describe("Mid-Chat Iterate Context & Layout Drift Protection", () => {
  test("extractPromptKeywords and buildCodebaseContext surface schema, module index, and keyword excerpts without leaking .env", async () => {
    const provider = new LocalSandboxProvider();
    const sandbox = await provider.boot("ctx-digest-test", {
      STRIPE_SECRET_KEY: "sk_live_never_leak_into_context",
    });

    try {
      await sandbox.writeFile(
        "prisma/schema.prisma",
        `generator client {
  provider = "prisma-client"
  output   = "../src/generated/prisma"
}

datasource db {
  provider = "postgresql"
}

model Product {
  id    String @id @default(cuid())
  name  String
  price Int
}
`,
      );

      await sandbox.writeFile(
        "src/app/api/products/route.ts",
        `import { NextResponse } from "next/server";
import { getPrisma } from "@/lib/prisma";

export async function GET() {
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ products: [{ id: "1", name: "Starter", price: 100 }] });
  }
  const products = await getPrisma().product.findMany();
  return NextResponse.json({ products });
}
`,
      );

      await sandbox.writeFile(
        "src/app/page.tsx",
        `"use client";
import { useEffect, useState } from "react";

export default function HomePage() {
  const [items, setItems] = useState<Array<{ id: string; name: string; price: number }>>([]);
  useEffect(() => {
    fetch("/api/products").then((r) => r.json()).then((d) => setItems(d.products ?? []));
  }, []);
  return <main>{items.map((p) => <div key={p.id}>{p.name}: {p.price}</div>)}</main>;
}
`,
      );

      const keywords = extractPromptKeywords(
        "Update pricing logic: if price in db is 100, via api add 10 percent cutoff discount",
      );
      expect(keywords).toContain("pricing");
      expect(keywords).toContain("price");
      expect(keywords).toContain("discount");

      const ctx = await buildCodebaseContext(
        sandbox,
        "Update pricing logic: if price in db is 100, add 10 percent cutoff discount",
      );
      expect(ctx).toContain("<prisma_schema>");
      expect(ctx).toContain("price Int");
      expect(ctx).toContain("<module_index>");
      expect(ctx).toContain("src/app/api/products/route.ts [server] | exports: GET | prisma: product");
      expect(ctx).toContain("src/app/page.tsx [client] | exports: HomePage | calls: /api/products");
      expect(ctx).toContain("<relevant_code_excerpts");
      expect(ctx).toContain("price: 100");
      expect(ctx).not.toContain("sk_live_never_leak_into_context");
    } finally {
      await sandbox.destroy();
    }
  }, 30_000);

  test("verifySandbox Gate 0.5 catches misplaced root app/ files", async () => {
    const provider = new LocalSandboxProvider();
    const sandbox = await provider.boot("gate0-root-app");
    try {
      await sandbox.writeFile(
        "app/pricing/page.tsx",
        "export default function Pricing() { return <div>100</div>; }\n",
      );
      const res = await verifySandbox(sandbox, ["/"]);
      expect(res.passed).toBe(false);
      expect(res.failedGate).toBe("GATE_0_GUARD");
      expect(res.logs).toContain("no-root-app-dir");
    } finally {
      await sandbox.destroy();
    }
  }, 30_000);

  test("Blocked writeFile calls do not satisfy requireFileMutation", async () => {
    class BlockedWriteRouter extends MultiModelRouter {
      private step = 0;

      override async generateJSON<T>(): Promise<{
        data: T;
        provider: "gemini-cli";
        model: string;
        totalTokens: number;
      }> {
        return {
          data: {
            appName: "blocked-write-test",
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

      override async chatCompletion(): Promise<RouterCompletionResult> {
        this.step += 1;
        if (this.step === 1) {
          return {
            provider: "gemini-cli",
            model: "mock",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "bad_1",
                  type: "function",
                  function: {
                    name: "writeFile",
                    arguments: JSON.stringify({
                      path: "app/page.tsx",
                      content: "export default function P() { return null; }\n",
                    }),
                  },
                },
              ],
            },
          };
        }
        return {
          provider: "gemini-cli",
          model: "mock",
          message: { role: "assistant", content: "Done." },
        };
      }
    }

    const runner = new HarnessRunner(new BlockedWriteRouter(), new LocalSandboxProvider(), {
      maxRepairRetries: 0,
    });
    const { state, sandbox, server } = await runner.run({
      runId: "blocked-write-mutated-check",
      prompt: "Build a clean app",
      keepServerAlive: false,
    });

    await server?.stop().catch(() => {});
    await sandbox?.destroy().catch(() => {});

    expect(state.phase).toBe("FAILED");
    expect(state.error).toContain("without creating or modifying any files");
  }, 30_000);

  test("iterate() and replan() inject <codebase_context> into planner & coder for existing pricing route edits", async () => {
    class IteratePricingRouter extends MultiModelRouter {
      public plannerUserPrompts: string[] = [];
      public coderUserPrompts: string[] = [];
      private callIdx = 0;

      override async generateJSON<T>(params: {
        role: "planner" | "coder" | "triage" | "fixer";
        messages: ChatMessage[];
      }): Promise<{
        data: T;
        provider: "gemini-cli";
        model: string;
        totalTokens: number;
      }> {
        this.plannerUserPrompts.push(params.messages[1]?.content ?? "");
        return {
          data: {
            appName: "pricing-store",
            summary: "Store with 10% cutoff discount pricing option via /api/products",
            routes: ["/"],
            apiRoutes: ["/api/health", "/api/products"],
            dbTables: [],
            prismaSchema: "",
            storageBuckets: [],
            sqlMigration: "",
            packages: [],
            implementationPlan: ["Modify src/app/api/products/route.ts and src/app/page.tsx"],
          } as T,
          provider: "gemini-cli",
          model: "mock-planner",
          totalTokens: 20,
        };
      }

      override async chatCompletion(params: {
        role: "planner" | "coder" | "triage" | "fixer";
        messages: ChatMessage[];
      }): Promise<RouterCompletionResult> {
        this.callIdx += 1;
        if (this.callIdx === 1) {
          return {
            provider: "gemini-cli",
            model: "mock-coder",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "init_api",
                  type: "function",
                  function: {
                    name: "writeFile",
                    arguments: JSON.stringify({
                      path: "src/app/api/products/route.ts",
                      content: `import { NextResponse } from "next/server";
export async function GET() {
  return NextResponse.json({ products: [{ id: "1", name: "Pro Plan", price: 100 }] });
}
`,
                    }),
                  },
                },
                {
                  id: "init_page",
                  type: "function",
                  function: {
                    name: "writeFile",
                    arguments: JSON.stringify({
                      path: "src/app/page.tsx",
                      content:
                        'export default function HomePage() { return <main className="p-8"><h1>Pricing Store</h1><p>Base product price 100 verified rendering content for Gate 2.</p></main>; }\n',
                    }),
                  },
                },
              ],
            },
          };
        }
        if (this.callIdx === 2) {
          return {
            provider: "gemini-cli",
            model: "mock-coder",
            message: { role: "assistant", content: "Initial build complete." },
          };
        }
        if (this.callIdx === 3) {
          this.coderUserPrompts.push(params.messages[1]?.content ?? "");
          return {
            provider: "gemini-cli",
            model: "mock-coder",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "patch_api",
                  type: "function",
                  function: {
                    name: "applyPatch",
                    arguments: JSON.stringify({
                      path: "src/app/api/products/route.ts",
                      search: 'return NextResponse.json({ products: [{ id: "1", name: "Pro Plan", price: 100 }] });',
                      replace:
                        'const basePrice = 100;\n  return NextResponse.json({ products: [{ id: "1", name: "Pro Plan", price: basePrice, originalPrice: Math.round(basePrice * 1.1) }] });',
                    }),
                  },
                },
              ],
            },
          };
        }
        return {
          provider: "gemini-cli",
          model: "mock-coder",
          message: { role: "assistant", content: "Updated pricing API." },
        };
      }
    }

    const router = new IteratePricingRouter();
    const runner = new HarnessRunner(router, new LocalSandboxProvider(), { maxRepairRetries: 0 });
    const first = await runner.run({
      runId: `iter-pricing-${Date.now()}`,
      prompt: "Build a store with /api/products returning price 100",
      keepServerAlive: false,
    });

    try {
      expect(first.state.phase).toBe("READY");
      expect(first.sandbox).toBeTruthy();

      const followUp = await runner.iterate({
        state: { ...first.state, requirePlanApproval: true },
        sandbox: first.sandbox!,
        followUpPrompt: "Update pricing logic: keep price 100 and add 10 percent cutoff price 110 via api",
        intent: "feature",
        interactiveMode: false,
        keepServerAlive: false,
      });

      expect(followUp.state.phase).toBe("AWAITING_PLAN_APPROVAL");
      const pausedState = followUp.state;
      // Iterate planner prompt must see existing code & price excerpt
      expect(router.plannerUserPrompts[1]).toContain("<codebase_context>");
      expect(router.plannerUserPrompts[1]).toContain("src/app/api/products/route.ts");
      expect(router.plannerUserPrompts[1]).toContain("price: 100");

      const revised = await runner.replan({
        state: pausedState,
        feedback: "Keep existing /api/products endpoint and add originalPrice field",
        sandbox: first.sandbox!,
      });
      expect(revised.phase).toBe("AWAITING_PLAN_APPROVAL");
      expect(router.plannerUserPrompts[2]).toContain("<codebase_context>");
      expect(router.plannerUserPrompts[2]).toContain("src/app/api/products/route.ts");

      const applied = await runner.iterate({
        state: revised,
        sandbox: first.sandbox!,
        followUpPrompt: "Update pricing logic: keep price 100 and add 10 percent cutoff price 110 via api",
        planApproved: true,
        interactiveMode: false,
        keepServerAlive: false,
      });

      expect(applied.state.phase).toBe("READY");
      expect(router.coderUserPrompts[0]).toContain("<codebase_context>");
      expect(router.coderUserPrompts[0]).toContain("src/app/api/products/route.ts");
      const updatedRoute = await first.sandbox!.readFile("src/app/api/products/route.ts");
      expect(updatedRoute).toContain("originalPrice: Math.round(basePrice * 1.1)");
      // C3: the turn summary comes from the coder's closing message plus the diff.
      const lastTurn = applied.state.conversationTurns!.at(-1)!;
      expect(lastTurn.summary).toContain("Updated pricing API.");
      expect(lastTurn.summary).toContain("src/app/api/products/route.ts");
      // H6: the follow-up plan was merged into the existing spec.
      expect(applied.state.appSpec!.apiRoutes).toContain("/api/products");
    } finally {
      await first.server?.stop().catch(() => {});
      await first.sandbox?.destroy().catch(() => {});
    }
  }, 60_000);
});

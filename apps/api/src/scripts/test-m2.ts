import { MultiModelRouter, type ChatMessage, type ProviderId, type RouterCompletionResult } from "../harness/router";
import { HarnessRunner } from "../harness/state-machine";
import { LocalSandboxProvider } from "../infra/sandbox";
import { executeCodingTool } from "../harness/tools";

class MockRouter extends MultiModelRouter {
  private coderStep = 0;
  private fixerStep = 0;

  override async generateJSON<T>(params: {
    role: "planner" | "coder" | "triage" | "fixer";
    messages: ChatMessage[];
  }): Promise<{ data: T; provider: ProviderId; model: string; totalTokens: number }> {
    if (params.role === "planner") {
      return {
        data: {
          appName: "todo-smoke",
          summary: "Simple todo landing page",
          routes: ["/", "/about"],
          apiRoutes: ["/api/health"],
          dbTables: [],
          packages: [],
        } as T,
        provider: "gemini-cli",
        model: "mock-planner",
        totalTokens: 100,
      };
    }

    // triage role
    return {
      data: {
        rootCauseSummary: "src/app/about/page.tsx uses legacy next/router instead of next/navigation.",
        targetFiles: ["src/app/about/page.tsx"],
        minimalFixHint: "Replace 'next/router' with 'next/navigation'.",
      } as T,
      provider: "gemini-cli",
      model: "mock-triage",
      totalTokens: 50,
    };
  }

  override async chatCompletion(params: {
    role: "planner" | "coder" | "triage" | "fixer";
  }): Promise<RouterCompletionResult> {
    if (params.role === "coder") {
      this.coderStep++;
      if (this.coderStep === 1) {
        return {
          provider: "gemini-cli",
          model: "mock-coder",
          usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: {
                  name: "writeFile",
                  arguments: JSON.stringify({
                    path: "src/app/about/page.tsx",
                    content: `'use client';\nimport { useRouter } from 'next/router';\nexport default function AboutPage() {\n  const router = useRouter();\n  return <main className="p-8" onClick={() => router.push('/')}>About</main>;\n}\n`,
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
        message: { role: "assistant", content: "Done." },
      };
    }

    // fixer role
    this.fixerStep++;
    if (this.fixerStep === 1) {
      return {
        provider: "gemini-cli",
        model: "mock-fixer",
        usage: { promptTokens: 40, completionTokens: 40, totalTokens: 80 },
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "fix_1",
              type: "function",
              function: {
                name: "applyPatch",
                arguments: JSON.stringify({
                  path: "src/app/about/page.tsx",
                  search: "from 'next/router'",
                  replace: "from 'next/navigation'",
                }),
              },
            },
          ],
        },
      };
    }

    return {
      provider: "gemini-cli",
      model: "mock-fixer",
      message: { role: "assistant", content: "Fixed." },
    };
  }
}

async function main() {
  const provider = new LocalSandboxProvider();
  const runner = new HarnessRunner(new MockRouter(), provider, { maxRepairRetries: 2 });

  console.log("1. Testing HarnessRunner self-healing loop (deliberate legacy import -> repair -> pass)...");
  const { state, sandbox, server } = await runner.run({
    runId: "m2-smoke",
    prompt: "Build a simple app with an /about page",
    keepServerAlive: false,
    onEvent: (evt) => {
      console.log(`   [${evt.phase}] ${evt.message}`);
    },
  });

  try {
    if (state.phase !== "READY") {
      throw new Error(`Expected READY, got ${state.phase}: ${state.error}`);
    }
    if (state.attempts.length !== 1) {
      throw new Error(`Expected 1 compacted repair attempt, got ${state.attempts.length}`);
    }
    if (state.checkpoints.length < 3) {
      throw new Error(`Expected >=3 git checkpoints, got ${state.checkpoints.length}`);
    }

    // Verify tool-level guardrails
    if (sandbox) {
      const blockedPath = await executeCodingTool(
        sandbox,
        "writeFile",
        JSON.stringify({ path: "../../etc/passwd", content: "hack" }),
      );
      if (!blockedPath.startsWith("Error: Guardrail:")) {
        throw new Error(`Expected path traversal block, got: ${blockedPath}`);
      }

      const blockedPkg = await executeCodingTool(
        sandbox,
        "installPackage",
        JSON.stringify({ packageName: "next@12.0.0" }),
      );
      if (!blockedPkg.startsWith("Error: Guardrail:")) {
        throw new Error(`Expected pinned package block, got: ${blockedPkg}`);
      }
      console.log("2. ACI tool guardrails blocked path traversal and next@12 downgrade.");
    }

    console.log("3. Milestone 2 verification PASSED.");
  } finally {
    await server?.stop().catch(() => {});
    await sandbox?.destroy().catch(() => {});
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

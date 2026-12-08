import { describe, expect, test } from "bun:test";
import type { ChatMessage } from "../harness/router";
import { HarnessRunner } from "../harness/state-machine";
import { LocalSandboxProvider } from "../infra/sandbox";
import { reply, StubRouter, toolCall } from "./harness-fakes";

const BROKEN_PAGE = `const count: number = "three";

export default function Home() {
  return (
    <main className="p-8">
      <h1>Count {count}</h1>
      <p>Real repair content rendered for the runtime gate check.</p>
    </main>
  );
}
`;

describe("harness with a real local sandbox", () => {
  test("X3: a real TypeScript error fails Gate 1 (tsc) and one repair fixes it", async () => {
    const prevDb = process.env.DATABASE_URL;
    const prevSilent = process.env.SILENT_STRUCTURED_LOGS;
    delete process.env.DATABASE_URL;
    process.env.SILENT_STRUCTURED_LOGS = "1";

    const fixerPrompts: string[] = [];
    let coderCalls = 0;
    let fixerCalls = 0;
    const router = new StubRouter({
      chat: (params) => {
        if (params.role === "coder") {
          coderCalls++;
          return coderCalls === 1
            ? reply(null, [toolCall("writeFile", { path: "src/app/page.tsx", content: BROKEN_PAGE })])
            : reply("Wrote the counter page.");
        }
        fixerCalls++;
        if (fixerCalls === 1) {
          fixerPrompts.push(
            params.messages
              .filter((m: ChatMessage) => m.role === "user")
              .map((m) => m.content ?? "")
              .join("\n"),
          );
          return reply(null, [
            toolCall("applyPatch", {
              path: "src/app/page.tsx",
              edits: [{ search: 'const count: number = "three";', replace: "const count: number = 3;" }],
            }),
          ]);
        }
        return reply("Changed count to a number.");
      },
    });

    const runner = new HarnessRunner(router, new LocalSandboxProvider(), { maxRepairRetries: 2 });
    const { state, sandbox, server } = await runner.run({
      runId: `run-x3-${crypto.randomUUID()}`,
      prompt: "Build a counter page",
      keepServerAlive: false,
    });
    try {
      expect(state.error).toBeUndefined();
      expect(state.phase).toBe("READY");
      expect(state.attempts.length).toBe(1);
      expect(state.attempts[0]!.failedGate).toBe("GATE_1_STATIC");
      expect(state.attempts[0]!.errorLines.join("\n")).toContain("TS2322");
      expect(fixerPrompts[0]).toContain("TS2322");
      expect(fixerPrompts[0]).toContain('<file path="src/app/page.tsx">');
      expect(await sandbox!.readFile("src/app/page.tsx")).toContain("const count: number = 3;");
    } finally {
      await server?.stop().catch(() => {});
      await sandbox?.destroy().catch(() => {});
      if (prevDb !== undefined) process.env.DATABASE_URL = prevDb;
      if (prevSilent === undefined) delete process.env.SILENT_STRUCTURED_LOGS;
      else process.env.SILENT_STRUCTURED_LOGS = prevSilent;
    }
  }, 240_000);
});

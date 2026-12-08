import { LocalSandboxProvider } from "../infra/sandbox";
import { verifySandbox } from "../harness/verifier";

async function main() {
  const provider = new LocalSandboxProvider();
  console.log("1. Booting LocalSandbox from pre-warmed template...");
  const sandbox = await provider.boot("m1-smoke");

  try {
    console.log(`   Sandbox ready at: ${sandbox.workDir}`);

    // Test Guardrail: verify legacy next/router is blocked by Gate 0.5
    await sandbox.writeFile(
      "src/app/bad-test.tsx",
      `'use client';\nimport { useRouter } from 'next/router';\nexport default function Bad() { return null; }\n`,
    );
    const guardFail = await verifySandbox(sandbox, ["/"]);
    if (guardFail.passed || guardFail.failedGate !== "GATE_0_GUARD") {
      throw new Error(`Expected GATE_0_GUARD failure, got: ${JSON.stringify(guardFail)}`);
    }
    console.log("2. Gate 0.5 (Anti-Legacy Guard) caught 'next/router' as expected.");

    // Rollback to chk-0
    const logRes = await sandbox.execArgv(["git", "rev-parse", "HEAD"]);
    await sandbox.gitRollback(logRes.stdout.trim());
    console.log("3. Rolled back to clean checkpoint.");

    // Run full Gate 0.5 -> Gate 1 -> Gate 2
    console.log("4. Running full Two-Gate Verifier (tsc + next build + runtime smoke test)...");
    const result = await verifySandbox(sandbox, ["/"]);
    console.log(`   Result: passed=${result.passed}, duration=${result.durationMs}ms`);
    console.log(`   Logs: ${result.logs}`);

    if (!result.passed) {
      process.exitCode = 1;
    }
  } finally {
    await sandbox.destroy();
    console.log("5. Sandbox destroyed cleanly.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

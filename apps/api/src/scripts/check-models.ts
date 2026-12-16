import { isGeminiCliEnabled, resolveGeminiCliBinary } from "../harness/gemini-cli";
import { getRoleTargets, type AgentRole } from "../harness/router";

async function listAgyModels(bin: string): Promise<string[]> {
  try {
    const proc = Bun.spawn([bin, "models"], {
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
    });
    const stdout = await new Response(proc.stdout).text();
    const exitCode = await proc.exited;
    if (exitCode !== 0) return [];
    return stdout
      .split(/\r?\n/)
      .map((l) => l.replace(/\r/g, "").trim())
      .filter((l) => l && !l.startsWith("Fetching available models"));
  } catch {
    return [];
  }
}

async function main() {
  const bin = resolveGeminiCliBinary();
  const enabled = isGeminiCliEnabled();

  console.log("=== GEMINI CLI (agy) STATUS ===");
  console.log(`Binary: ${bin ?? "NOT FOUND"}`);
  console.log(`Enabled: ${enabled}`);

  if (bin) {
    const models = await listAgyModels(bin);
    console.log(`\nAvailable agy models (${models.length}):`);
    for (const m of models) console.log(`  - ${m}`);
  }

  console.log("\n=== ACTIVE ROLE CHAINS ===");
  const roles: AgentRole[] = ["planner", "coder", "triage", "fixer"];
  for (const role of roles) {
    const chain = getRoleTargets(role)
      .map((t) => `${t.provider}:${t.model}`)
      .join(" -> ");
    console.log(`  ${role.padEnd(8)} ${chain}`);
  }
}

main().catch((err) => {
  console.error("check-models fatal:", err);
  process.exit(1);
});

import { describe, expect, test } from "bun:test";
import { getRoleTargets, type AgentRole } from "../harness/router";

describe("check-models gemini-cli chain inspection", () => {
  test("every role resolves exclusively to gemini-cli", () => {
    const roles: AgentRole[] = ["planner", "coder", "triage", "fixer"];
    for (const role of roles) {
      const targets = getRoleTargets(role);
      expect(targets.length).toBeGreaterThan(0);
      expect(targets.every((t) => t.provider === "gemini-cli")).toBe(true);
    }
  });
});

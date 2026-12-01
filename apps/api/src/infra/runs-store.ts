import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RunState } from "../harness/state-machine";

const runsDir = resolve(import.meta.dir, "../../../../.data/runs");

function runFilePath(runId: string): string {
  const safeId = runId.replace(/[^A-Za-z0-9_-]/g, "");
  return join(runsDir, `${safeId}.json`);
}

export function savePersistedRunState(state: RunState): void {
  mkdirSync(runsDir, { recursive: true });
  writeFileSync(runFilePath(state.id), JSON.stringify(state, null, 2), "utf8");
}

export function loadPersistedRunState(runId: string): RunState | undefined {
  const path = runFilePath(runId);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RunState;
  } catch {
    return undefined;
  }
}

export function deletePersistedRunState(runId: string): void {
  const path = runFilePath(runId);
  if (existsSync(path)) {
    rmSync(path, { force: true });
  }
}

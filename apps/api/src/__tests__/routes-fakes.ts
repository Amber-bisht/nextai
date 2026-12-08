import { Hono } from "hono";
import type {
  ExecResult,
  RunningServer,
  SandboxInstance,
  SandboxProvider,
} from "../infra/sandbox";
import { saveSession, type SessionData } from "../infra/session";

/** In-memory sandbox for route tests: files in a Map, every call recorded. */
export class FakeSandbox implements SandboxInstance {
  readonly provider = "local" as const;
  lastActivityAt = Date.now();
  readonly files = new Map<string, string>();
  readonly envWrites: Array<Record<string, string>> = [];
  readonly execCalls: string[][] = [];
  alive = true;
  destroyed = false;
  failWrites = false;
  serverStops = 0;

  constructor(
    readonly id: string,
    readonly workDir = `/fake/${id}`,
    initialFiles: Record<string, string> = {},
  ) {
    for (const [k, v] of Object.entries(initialFiles)) this.files.set(k, v);
  }

  touch(): void {
    this.lastActivityAt = Date.now();
  }
  async execArgv(argv: string[]): Promise<ExecResult> {
    this.execCalls.push(argv);
    return { exitCode: 0, stdout: "", stderr: "", durationMs: 1, timedOut: false };
  }
  async readFile(relPath: string): Promise<string> {
    const v = this.files.get(relPath);
    if (v === undefined) throw new Error(`missing ${relPath}`);
    return v;
  }
  async readFiles(relPaths: string[]) {
    return relPaths.map((path) => ({ path, content: this.files.get(path) ?? null }));
  }
  async readFileBuffer(relPath: string): Promise<Buffer> {
    return Buffer.from(await this.readFile(relPath), "utf8");
  }
  async writeFile(relPath: string, content: string): Promise<void> {
    if (this.failWrites) throw new Error("write failed");
    this.files.set(relPath, content);
  }
  async writeFileBuffer(relPath: string, data: Buffer): Promise<void> {
    if (this.failWrites) throw new Error("write failed");
    this.files.set(relPath, data.toString("utf8"));
  }
  async deleteFile(relPath: string): Promise<void> {
    this.files.delete(relPath);
  }
  async writeEnvFiles(envVars: Record<string, string>): Promise<void> {
    this.envWrites.push({ ...envVars });
  }
  async listFiles(): Promise<string[]> {
    return Array.from(this.files.keys()).sort();
  }
  async listDocs(): Promise<string[]> {
    return [];
  }
  async grep() {
    return [];
  }
  async gitCheckpoint(): Promise<string> {
    return "abcdef1";
  }
  async gitCheckpoints() {
    return [];
  }
  async gitDiff() {
    return { fromHash: "", toHash: "", files: [], rawPatch: "" };
  }
  async gitRollback(): Promise<void> {}
  async startServer(): Promise<RunningServer> {
    return {
      port: 3999,
      previewUrl: `http://127.0.0.1:3999`,
      stop: async () => {
        this.serverStops += 1;
      },
    };
  }
  async destroy(): Promise<void> {
    this.destroyed = true;
    this.alive = false;
  }
}

export class FakeSandboxProvider implements SandboxProvider {
  readonly name = "local" as const;
  readonly booted: FakeSandbox[] = [];
  failNextBootWrites = false;

  async boot(runId: string, envVars?: Record<string, string>): Promise<SandboxInstance> {
    const sb = new FakeSandbox(runId);
    if (envVars && Object.keys(envVars).length > 0) sb.envWrites.push({ ...envVars });
    if (this.failNextBootWrites) {
      sb.failWrites = true;
      this.failNextBootWrites = false;
    }
    this.booted.push(sb);
    return sb;
  }
  rehydrate(): SandboxInstance | null {
    return null;
  }
  async isAlive(instance: SandboxInstance): Promise<boolean> {
    return instance instanceof FakeSandbox ? instance.alive : false;
  }
}

/** Mints session cookies for any email through the real `saveSession`. */
export async function loginCookie(email: string, extra: Partial<SessionData> = {}): Promise<string> {
  const app = new Hono();
  app.get("/login", async (c) => {
    await saveSession(c, { ...extra, googleUser: { id: email, email, name: email.split("@")[0]! } });
    return c.json({ ok: true });
  });
  const res = await app.request("/login");
  return res.headers.get("set-cookie")!.split(";")[0]!;
}

export function jsonRequest(
  method: string,
  cookie: string | undefined,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): RequestInit {
  return {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
      ...extraHeaders,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

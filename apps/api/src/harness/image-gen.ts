import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveGeminiCliBinary } from "./gemini-cli";

export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp";

export interface GeneratedImageResult {
  buffer: Buffer;
  ext: "png" | "jpg" | "webp";
  mimeType: ImageMimeType;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface GenerateImageParams {
  prompt: string;
  aspectRatio?: "1:1" | "16:9" | "4:3" | "3:2" | "9:16";
  timeoutMs?: number;
  signal?: AbortSignal;
}

export type ImageGeneratorRunner = (params: GenerateImageParams) => Promise<GeneratedImageResult>;

let customImageGeneratorForTests: ImageGeneratorRunner | null = null;

export function setImageGeneratorForTests(runner: ImageGeneratorRunner | null): void {
  customImageGeneratorForTests = runner;
}

const DEFAULT_IMAGE_GEN_TIMEOUT_MS = Number(process.env.IMAGE_GEN_TIMEOUT_MS ?? 90_000) || 90_000;
const MAX_GENERATED_IMAGE_BYTES = 5_000_000;

export function detectImageFormat(buf: Buffer): { ext: "png" | "jpg" | "webp"; mimeType: ImageMimeType } | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: "png", mimeType: "image/png" };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mimeType: "image/jpeg" };
  }
  // WEBP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { ext: "webp", mimeType: "image/webp" };
  }
  return null;
}

export function mimeTypeForAssetPath(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".ico")) return "image/x-icon";
  return "application/octet-stream";
}

function resolveAllowedImagePath(candidate: string, allowedRoots: string[]): string | null {
  const cleaned = candidate.replace(/^file:\/\//i, "").trim();
  if (!cleaned || !path.isAbsolute(cleaned)) return null;
  const resolved = path.resolve(cleaned);
  if (!allowedRoots.some((root) => resolved === root || resolved.startsWith(`${root}${path.sep}`))) {
    return null;
  }
  if (!existsSync(resolved)) return null;
  try {
    const st = statSync(resolved);
    if (!st.isFile() || st.size === 0 || st.size > MAX_GENERATED_IMAGE_BYTES) return null;
  } catch {
    return null;
  }
  return resolved;
}

function extractImagePathCandidates(text: string): string[] {
  const matches: string[] = [];
  const re = /(?:file:\/\/)?(\/[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) matches.push(m[1]);
  }
  return matches;
}

/**
 * Generates an image via Antigravity CLI (`agy`) built-in Nano Banana `image-generator`
 * subagent and returns raw PNG/JPEG/WEBP bytes without touching the project workspace.
 */
export async function generateImageBuffer(params: GenerateImageParams): Promise<GeneratedImageResult> {
  if (params.signal?.aborted) {
    throw new Error("Run cancelled by user.");
  }
  if (customImageGeneratorForTests) {
    return customImageGeneratorForTests(params);
  }

  const bin = resolveGeminiCliBinary();
  if (!bin) {
    throw new Error("Antigravity CLI (agy) is not installed; cannot run Nano Banana image generation.");
  }

  const imgCwd = path.join(os.tmpdir(), "nextai-agy-img-cwd");
  mkdirSync(imgCwd, { recursive: true });

  const brainRoot = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
  const allowedRoots = [path.resolve(imgCwd), path.resolve(brainRoot)];

  const timeoutMs = Math.max(15_000, params.timeoutMs ?? DEFAULT_IMAGE_GEN_TIMEOUT_MS);
  const printTimeoutSecs = Math.max(15, Math.ceil(timeoutMs / 1000));
  const aspectHint = params.aspectRatio ? ` Target aspect ratio: ${params.aspectRatio}.` : "";
  const cliPrompt =
    `Use your image-generator subagent (Nano Banana) to generate one crisp, high-quality raster image matching this brief:${aspectHint}\n` +
    `${params.prompt.trim()}\n` +
    `Do not ask questions and do not create extra files in the current directory. Reply with the exact saved image file path.`;

  const args = [
    "--output-format",
    "stream-json",
    "--dangerously-skip-permissions",
    "--mode",
    "auto",
    "--print-timeout",
    `${printTimeoutSecs}s`,
    `-p=${cliPrompt}`,
  ];

  const proc = Bun.spawn([bin, ...args], {
    cwd: imgCwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      TERM: process.env.TERM && process.env.TERM !== "dumb" ? process.env.TERM : "xterm-256color",
      NO_COLOR: "1",
    },
  });

  let timedOut = false;
  let aborted = false;
  const killProc = () => {
    try {
      proc.kill();
    } catch {
      // ignore
    }
  };
  const onAbort = () => {
    aborted = true;
    killProc();
  };
  params.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    killProc();
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (aborted) throw new Error("Run cancelled by user.");
    if (timedOut) throw new Error(`Nano Banana image generation timed out after ${timeoutMs}ms.`);
    if (exitCode !== 0) {
      throw new Error(`agy image-generator exited with ${exitCode}: ${(stderr || stdout).slice(0, 400)}`);
    }

    const candidates: string[] = [];
    let conversationId = "";
    let resultResponse = "";
    let promptTokens = 0;
    let completionTokens = 0;
    let totalTokens = 0;

    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith("{")) continue;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof evt.conversation_id === "string" && !conversationId) {
        conversationId = evt.conversation_id;
      }
      if (evt.event === "step_update" && evt.step_update && typeof evt.step_update === "object") {
        const step = evt.step_update as Record<string, unknown>;
        const toolInfo = step.tool_info as { parameters?: { Path?: unknown; path?: unknown } } | undefined;
        const p = toolInfo?.parameters?.Path ?? toolInfo?.parameters?.path;
        if (typeof p === "string") candidates.push(p);
      } else if (evt.event === "result" && evt.result && typeof evt.result === "object") {
        const resObj = evt.result as Record<string, unknown>;
        if (resObj.status === "ERROR") {
          const msg = String(resObj.error ?? resObj.response ?? "agy returned ERROR");
          throw new Error(`Nano Banana image generation failed: ${msg.slice(0, 400)}`);
        }
        if (typeof resObj.response === "string") {
          resultResponse = resObj.response;
          candidates.push(...extractImagePathCandidates(resObj.response));
        }
        const usage = resObj.usage as Record<string, unknown> | undefined;
        if (usage && typeof usage === "object") {
          promptTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0;
          completionTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? 0) || 0;
          totalTokens = Number(usage.total_tokens ?? 0) || promptTokens + completionTokens;
        }
      }
    }

    const scopedRoots = conversationId
      ? [path.resolve(path.join(brainRoot, conversationId)), ...allowedRoots]
      : allowedRoots;

    for (let i = candidates.length - 1; i >= 0; i--) {
      const resolved = resolveAllowedImagePath(candidates[i]!, scopedRoots);
      if (!resolved) continue;
      const buf = readFileSync(resolved);
      const format = detectImageFormat(buf);
      if (!format) continue;
      return {
        buffer: buf,
        ext: format.ext,
        mimeType: format.mimeType,
        ...(promptTokens > 0 ? { promptTokens } : {}),
        ...(completionTokens > 0 ? { completionTokens } : {}),
        ...(totalTokens > 0 ? { totalTokens } : {}),
      };
    }

    throw new Error(
      `Nano Banana completed without returning a valid image file path (reply: ${resultResponse.slice(0, 240) || "empty"}).`,
    );
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onAbort);
  }
}

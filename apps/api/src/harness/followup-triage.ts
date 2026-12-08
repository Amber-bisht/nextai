import { z } from "zod";
import type { ChatMessage, MultiModelRouter } from "./router";
import type { RunState } from "./run-types";
import type { RunTelemetry } from "./telemetry";

export type FollowUpIntent = "ask" | "edit" | "feature";

export const FollowUpTriageSchema = z.object({
  intent: z.enum(["ask", "edit", "feature"]),
  destructive: z.boolean().default(false),
  reason: z.string().default(""),
});

export interface FollowUpTriageResult {
  intent: FollowUpIntent;
  /** Only set when the model answered (the caller decides whether to trust it). */
  destructive?: boolean;
  reason: string;
  source: "model" | "fallback";
}

const TRIAGE_DEADLINE_MS = 20_000;
const TRIAGE_ATTEMPT_TIMEOUT_MS = 15_000;

const TRIAGE_SYSTEM_PROMPT = `You classify one follow-up message sent to an AI app builder about an existing Next.js app. Output JSON {"intent": "ask" | "edit" | "feature", "destructive": boolean, "reason": "one short sentence"}.
- "ask": a question about the existing app or its code; the user wants an answer, not a change.
- "edit": a small, focused change to existing files (copy, styling, layout tweak, a bug fix in one or a few files) that needs no new page or API route, no database schema change, no SQL and no new npm package.
- "feature": anything else (new pages or API routes, data model or schema changes, integrations, auth, multi-file features). When unsure between "edit" and "feature", choose "feature".
- "destructive": true only when the user really wants stored data or infrastructure destroyed: wipe or delete existing data, drop or truncate tables/columns, delete the database, project or repository. An app feature that lets end users delete their own records (a delete button, "admins can delete posts", "clear the form") is NOT destructive.`;

/**
 * MD1 / MD4: one triage-model call that labels a follow-up as ask / edit / feature and
 * judges destructive intent. Falls back to "feature" when the call fails, times out,
 * there is no router key, or the reply does not match the schema.
 */
export async function classifyFollowUp(params: {
  router: MultiModelRouter;
  telemetry: RunTelemetry;
  state: RunState;
  prompt: string;
  memoryBlock: string;
  parentSpanId?: string;
  signal?: AbortSignal;
  hardDeadlineMs?: number;
}): Promise<FollowUpTriageResult> {
  const spec = params.state.appSpec;
  const messages: ChatMessage[] = [
    { role: "system", content: TRIAGE_SYSTEM_PROMPT },
    {
      role: "user",
      content: `Follow-up message: <user_prompt>\n${params.prompt}\n</user_prompt>\n${
        spec
          ? `Existing app: ${spec.appName} — ${spec.summary}\nRoutes: ${spec.routes.join(", ")}\nAPI routes: ${spec.apiRoutes.join(", ")}\nDB tables: ${spec.dbTables.join(", ") || "none"}\n`
          : ""
      }${params.memoryBlock}`,
    },
  ];
  const deadline = Math.min(Date.now() + TRIAGE_DEADLINE_MS, params.hardDeadlineMs ?? Number.POSITIVE_INFINITY);
  try {
    const res = await params.telemetry.generateJson({
      router: params.router,
      state: params.state,
      role: "triage",
      kind: "LLM_TRIAGE",
      phase: "PREFLIGHT",
      spanName: "iterate:intent",
      parentSpanId: params.parentSpanId,
      schema: FollowUpTriageSchema,
      messages,
      deadlineMs: deadline,
      timeoutMs: TRIAGE_ATTEMPT_TIMEOUT_MS,
      maxTokens: 300,
      signal: params.signal,
    });
    const parsed = FollowUpTriageSchema.safeParse(res.data);
    if (!parsed.success) {
      return { intent: "feature", reason: "triage reply did not match the schema", source: "fallback" };
    }
    return {
      intent: parsed.data.intent,
      destructive: parsed.data.destructive,
      reason: parsed.data.reason,
      source: "model",
    };
  } catch (err) {
    if (params.signal?.aborted) throw err;
    if (err instanceof Error && err.name === "CreditCapExceededError") throw err;
    return {
      intent: "feature",
      reason: `triage unavailable (${err instanceof Error ? err.message.split("\n")[0]!.slice(0, 120) : "error"})`,
      source: "fallback",
    };
  }
}

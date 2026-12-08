import { NextResponse } from "next/server";
import type { z } from "zod";

export type ParseBodyResult<T> =
  | { ok: true; data: T }
  | { ok: false; response: NextResponse };

// Parses a Route Handler's JSON body with a zod schema.
// On failure it returns a ready 400 response: `if (!parsed.ok) return parsed.response;`
export async function parseBody<S extends z.ZodType>(
  schema: S,
  request: Request,
): Promise<ParseBodyResult<z.infer<S>>> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return {
      ok: false,
      response: NextResponse.json({ error: "Request body must be valid JSON" }, { status: 400 }),
    };
  }

  const result = schema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.map(String).join("."),
      message: issue.message,
    }));
    const error = issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join("; ");
    return {
      ok: false,
      response: NextResponse.json({ error, issues }, { status: 400 }),
    };
  }

  return { ok: true, data: result.data };
}

import type { Context } from "hono";
import type { ZodError } from "zod";
import { assertWithinCreditCap, CreditCapExceededError } from "../infra/credits";

/** Turns a zod error into one readable sentence, e.g. `prompt: String must contain at least 3 character(s)`. */
export function formatZodError(error: ZodError): string {
  const parts: string[] = [];
  for (const issue of error.issues.slice(0, 5)) {
    const path = issue.path.map(String).join(".");
    parts.push(path ? `${path}: ${issue.message}` : issue.message);
  }
  const extra = error.issues.length > 5 ? ` (and ${error.issues.length - 5} more)` : "";
  return parts.length > 0 ? `${parts.join("; ")}${extra}` : "Invalid request body";
}

/** 400 `{ error: string, details }` for a failed `safeParse`. */
export function zodErrorResponse(c: Context, error: ZodError) {
  return c.json({ error: formatZodError(error), details: error.flatten() }, 400);
}

/** Returns a 429 response when the owner's daily credit cap is reached, otherwise undefined. */
export async function creditCapResponse(c: Context, ownerEmail: string) {
  try {
    await assertWithinCreditCap(ownerEmail);
    return undefined;
  } catch (err) {
    if (err instanceof CreditCapExceededError) {
      return c.json(
        { error: err.message, code: "CREDIT_CAP_REACHED", used: err.used, cap: err.cap },
        429,
      );
    }
    // The cap is best effort: an unexpected lookup error must not block the user.
    return undefined;
  }
}

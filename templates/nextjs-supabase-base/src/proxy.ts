import type { NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/proxy";

export async function proxy(request: NextRequest) {
  return updateSession(request);

  // Route guard example (off by default). Replace the line above with this to send
  // signed-out visitors of /dashboard to /login (add `NextResponse` to the import).
  // This is an optimistic cookie check; still call `supabase.auth.getUser()` in the
  // page or Route Handler before reading or writing user data.
  //
  // const response = await updateSession(request);
  // const isProtected = request.nextUrl.pathname.startsWith("/dashboard");
  // const hasSession = request.cookies
  //   .getAll()
  //   .some((c) => c.name.startsWith("sb-") && c.name.includes("-auth-token"));
  // if (isProtected && !hasSession) {
  //   const loginUrl = new URL("/login", request.url);
  //   loginUrl.searchParams.set("next", request.nextUrl.pathname);
  //   return NextResponse.redirect(loginUrl);
  // }
  // return response;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};

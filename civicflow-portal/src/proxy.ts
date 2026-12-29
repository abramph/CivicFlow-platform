import { randomBytes } from "crypto";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { sessionSecret } from "@/lib/session-secret";
import { requireRateLimit } from "@/lib/rate-limit";
import { computeLegacyRedirectTarget, parseLegacyHosts } from "@/lib/legacy-redirect";
import { isPublicPage } from "@/lib/public-paths";
import { applySecurityHeaders, contentSecurityPolicy } from "@/lib/security-headers";

/**
 * Runs before every page and API request.
 *
 * This file must stay in src/, beside app/. It sat in the project root as
 * middleware.ts until December 2026, where Next.js silently ignores it, so
 * none of it ran. `proxy.test.ts` checks the place, and the release smoke
 * test checks that the live site sends the policy set here.
 *
 * It is a first layer, not the only one: every page and API route still
 * checks identity and permission itself.
 */

// Pages depend on who is signed in, so browsers and anything in between must
// not keep copies.
function withNoStore(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
  return response;
}

// Paths the phone app's link host (MOBILE_APP_WEB_HOST) shows from /m/*,
// apart from the staff portal's own /dues, /events and so on.
const MEMBER_WEB_FALLBACK_PATHS = new Set(["/report-payment", "/dues", "/announcements", "/events", "/payment-history"]);

// Behind DigitalOcean's edge, req.nextUrl.hostname is the container's
// internal address, not the one the browser asked for (seen in production,
// July 2026). The Host header carries the real one.
export function requestHost(req: NextRequest): string {
  return req.headers.get("host") ?? req.nextUrl.hostname;
}

// One way out for every request, so no response can miss its headers.
export async function proxy(req: NextRequest) {
  const policy = contentSecurityPolicy({
    nonce: randomBytes(16).toString("base64"),
    development: process.env.NODE_ENV === "development",
    https: (req.headers.get("x-forwarded-proto") ?? req.nextUrl.protocol.replace(":", "")) === "https",
  });
  return applySecurityHeaders(await handle(req, policy), policy);
}

/** Lets the request through to the app, passing on what pages need to know. Values a client sent under these names are overwritten. */
function passOn(req: NextRequest, policy: string): NextResponse {
  const headers = new Headers(req.headers);
  headers.set("content-security-policy", policy); // Next.js reads its nonce here
  headers.set("x-pathname", req.nextUrl.pathname);
  return withNoStore(NextResponse.next({ request: { headers } }));
}

async function handle(req: NextRequest, policy: string): Promise<Response> {
  // Requests on an old host go to the current one, path and query kept. Off
  // until LEGACY_APP_HOSTS is set. See legacy-redirect.ts for exemptions.
  const legacyTarget = computeLegacyRedirectTarget({
    url: `https://${requestHost(req)}${req.nextUrl.pathname}${req.nextUrl.search}`,
    legacyHosts: parseLegacyHosts(process.env.LEGACY_APP_HOSTS),
    canonicalBase: process.env.CANONICAL_APP_URL || process.env.NEXTAUTH_URL,
  });
  if (legacyTarget) return withNoStore(NextResponse.redirect(legacyTarget, 308));

  const pathname = req.nextUrl.pathname;

  const memberWebHost = process.env.MOBILE_APP_WEB_HOST;
  if (memberWebHost && requestHost(req) === memberWebHost && MEMBER_WEB_FALLBACK_PATHS.has(pathname)) {
    const headers = new Headers(req.headers);
    headers.set("content-security-policy", policy);
    headers.set("x-pathname", `/m${pathname}`);
    return NextResponse.rewrite(new URL(`/m${pathname}`, req.url), { request: { headers } });
  }

  if (pathname === "/login") {
    const limited = await requireRateLimit({ scope: "auth:login", request: req, limit: 40, windowMs: 60_000 });
    if (limited) return limited;
  } else if (pathname.startsWith("/api/auth/")) {
    // Stricter limits for sign-up, reset and codes are in those handlers.
    // This one is wide because every open page asks /api/auth/session, and a
    // whole office can share one address.
    const limited = await requireRateLimit({ scope: "auth:api", request: req, limit: 300, windowMs: 60_000 });
    if (limited) return limited;
  }

  // A browser guessing what might be opened next gets nothing from the API:
  // some addresses hand out files and record that they did. What a page being
  // prepared asks for itself (cors, same-origin) is answered, or the page
  // would be empty when it is shown.
  if (
    pathname.startsWith("/api/") &&
    /prefetch|prerender/i.test(`${req.headers.get("sec-purpose")} ${req.headers.get("purpose")}`) &&
    !/^(cors|same-origin)$/.test(req.headers.get("sec-fetch-mode") ?? "")
  ) {
    return withNoStore(new NextResponse(null, { status: 503 }));
  }

  // API routes answer for themselves, with 401 or 403 rather than a redirect
  // a program can't follow. api-route-guards.test.ts holds each one to it.
  if (pathname.startsWith("/api/") || pathname.startsWith("/.well-known/")) return passOn(req, policy);

  // getToken() can throw on a malformed Authorization header
  // (GHSA-xmf8-cvqr-rfgj). That is the same as not being signed in.
  let token: Awaited<ReturnType<typeof getToken>> = null;
  try {
    token = await getToken({ req, secret: sessionSecret() });
  } catch {
    token = null;
  }

  // Only the attendance link survives the detour through sign-in. A general
  // "go anywhere afterwards" would be an open redirect.
  const isAttendanceCheckIn = pathname === "/attendance/check-in";
  const publicPage = isPublicPage(pathname);

  // Password accepted, code not yet given: nothing private until it is.
  if (token?.mfaPending && !publicPage) {
    const mfaUrl = new URL("/login/mfa", req.url);
    if (isAttendanceCheckIn) mfaUrl.searchParams.set("redirectTo", pathname + req.nextUrl.search);
    return withNoStore(NextResponse.redirect(mfaUrl));
  }

  // A cookie that names nobody (revoked sessions still carry a name; the page
  // itself turns those away) is the same as none.
  if (!token?.userId && !token?.mfaPending && !publicPage) {
    const loginUrl = new URL("/login", req.url);
    if (isAttendanceCheckIn) loginUrl.searchParams.set("redirectTo", pathname + req.nextUrl.search);
    return withNoStore(NextResponse.redirect(loginUrl));
  }

  return passOn(req, policy);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.png|apple-icon.png|.*\\.(?:svg|png)$).*)"],
};

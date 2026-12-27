import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionSecret } from "@/lib/session-secret";
import { proxy } from "@/proxy";

/**
 * The layer in front of every page. Until December 2026 it was in a folder
 * where Next.js ignores it, and nothing noticed: these tests check that it is
 * where it must be, and what it does for every page there is.
 */

const SECRET = "proxy-test-secret";
const root = process.cwd();

beforeAll(() => {
  process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = "1";
});
beforeEach(() => {
  vi.stubEnv("NEXTAUTH_SECRET", SECRET);
  vi.stubEnv("NEXTAUTH_URL", "https://app.test");
  vi.stubEnv("APP_ENVIRONMENT", "production");
  vi.stubEnv("LEGACY_APP_HOSTS", "");
});
afterEach(() => vi.unstubAllEnvs());

async function visit(path: string, options: { token?: Record<string, unknown>; headers?: Record<string, string> } = {}) {
  const headers = new Headers({ host: "app.test", "x-forwarded-proto": "https", ...options.headers });
  if (options.token) headers.set("cookie", `__Secure-next-auth.session-token=${await encode({ token: options.token, secret: sessionSecret()! })}`);
  return proxy(new NextRequest(`https://app.test${path}`, { headers }));
}
const goesTo = (response: Response) => {
  const location = response.headers.get("location");
  return location ? new URL(location).pathname : null;
};

/** Every page in the app, with something in place of each [parameter]. */
function pages(directory = join(root, "src/app"), path = ""): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isFile()) return entry.name === "page.tsx" ? [path || "/"] : [];
    if (entry.name === "api" || entry.name.startsWith("_") || entry.name === "__tests__") return [];
    const segment = entry.name.startsWith("(") ? "" : `/${entry.name.replace(/^\[+(\.\.\.)?(.*?)\]+$/, "sample")}`;
    return pages(join(directory, entry.name), path + segment);
  });
}

// Opening a page to the world means changing this list as well as
// src/lib/public-paths.ts. Pages under /m/ decide for themselves.
const PUBLIC_PAGES = [
  "/",
  "/accept-invite",
  "/accept-pta-invite",
  "/buy",
  "/delete-account",
  "/delete-account/confirm",
  "/f/sample",
  "/forgot-password",
  "/give/sample",
  "/give/sample/success",
  "/giving/checkout-complete",
  "/login",
  "/login/mfa",
  "/pay/sample",
  "/pay/sample/success",
  "/pricing",
  "/privacy",
  "/reset-password",
  "/signup",
  "/sms-opt-in",
  "/subscription-required",
  "/terms",
  "/verify-email",
];

describe("the request layer is actually in use", () => {
  it("sits beside app/, where Next.js looks for it, and nowhere else", () => {
    expect(existsSync(join(root, "src/proxy.ts"))).toBe(true);
    for (const ignored of ["proxy.ts", "middleware.ts", "src/middleware.ts"]) expect(existsSync(join(root, ignored)), ignored).toBe(false);
  });
});

describe("signed-out visitors", () => {
  it("are sent to sign in from every page that isn't deliberately public", async () => {
    const all = pages();
    expect(all.length).toBeGreaterThan(200);
    const open: string[] = [];
    for (const page of all) {
      const response = await visit(page, { headers: { "cf-connecting-ip": `203.0.113.${open.length}` } });
      if (goesTo(response) !== "/login") open.push(page);
    }
    expect(open.filter((page) => !page.startsWith("/m/") && page !== "/m").sort()).toEqual(PUBLIC_PAGES);
  });

  it.each(["/Members", "/members/", "//members", "/members%2F", "/give", "/pay", "/loginx", "/privacy/../members"])("cannot slip past with %s", async (path) => {
    expect(goesTo(await visit(path))).toBe("/login");
  });

  it("are not signed in by a cookie signed with another key, an expired one, or a broken header", async () => {
    const forged = await encode({ token: { userId: "u1" }, secret: "another-secret" });
    const old = await encode({ token: { userId: "u1" }, secret: sessionSecret()!, maxAge: -60 });
    for (const value of [forged, old, "garbage"]) {
      expect(goesTo(await visit("/members", { headers: { cookie: `__Secure-next-auth.session-token=${value}` } }))).toBe("/login");
    }
    expect(goesTo(await visit("/members", { headers: { authorization: "Bearer %E0%A4%A" } }))).toBe("/login");
  });

  it("keep only the attendance link through sign-in, so it can't be used to send people elsewhere", async () => {
    const kept = await visit("/attendance/check-in?code=abc");
    expect(new URL(kept.headers.get("location")!).searchParams.get("redirectTo")).toBe("/attendance/check-in?code=abc");
    const dropped = await visit("/members?redirectTo=https://evil.example");
    expect(dropped.headers.get("location")).toBe("https://app.test/login");
  });
});

describe("people who have given a password but not yet a code", () => {
  it("reach nothing private", async () => {
    const token = { mfaPending: true, mfaUserId: "u1", mfaTokenId: "t1" };
    for (const page of ["/dashboard", "/members", "/admin/platform", "/settings/security"]) expect(goesTo(await visit(page, { token }))).toBe("/login/mfa");
    expect(goesTo(await visit("/login/mfa", { token }))).toBeNull();
  });
});

describe("every response", () => {
  it("carries the protections, with a script number that is never reused", async () => {
    const numbers = new Set<string>();
    for (const [path, token] of [["/", undefined], ["/members", { userId: "u1" }], ["/members", undefined], ["/api/members", undefined]] as const) {
      const response = await visit(path, { token });
      const policy = response.headers.get("content-security-policy") ?? "";
      numbers.add(/'nonce-([^']+)'/.exec(policy)?.[1] ?? "");
      expect(policy).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]{24}' 'strict-dynamic';/);
      expect(policy).toContain("frame-ancestors 'none'");
      expect(response.headers.get("strict-transport-security")).toContain("max-age=31536000");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    expect(numbers.size).toBe(4);
  });

  it("gives a browser that loads ahead nothing from the API, so no file is made and no export recorded", async () => {
    for (const headers of [{ "sec-purpose": "prefetch" }, { "sec-purpose": "prefetch;prerender" }, { purpose: "prefetch" }] as Record<string, string>[]) {
      const response = await visit("/api/reports/export", { token: { userId: "u1" }, headers });
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
    expect((await visit("/api/reports/export", { token: { userId: "u1" } })).status).toBe(200);
    // A page the browser prepares in advance still gets its own data.
    expect((await visit("/api/members", { token: { userId: "u1" }, headers: { "sec-purpose": "prefetch;prerender", "sec-fetch-mode": "cors" } })).status).toBe(200);
  });

  it("ignores a script number the visitor tries to choose", async () => {
    const response = await visit("/members", { token: { userId: "u1" }, headers: { "content-security-policy": "script-src 'nonce-chosen'", "x-pathname": "/elsewhere" } });
    expect(response.headers.get("x-middleware-request-content-security-policy")).not.toContain("chosen");
    expect(response.headers.get("x-middleware-request-x-pathname")).toBe("/members");
  });
});

import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What must hold when the request layer (src/proxy.ts) starts running in
 * production: sign-in limits, sign-in still required, the second step
 * still required, headers everywhere, and nothing that already works for
 * the public, the phone app or Stripe stops working.
 */

const storeEval = vi.fn();
vi.mock("@upstash/redis", () => ({
  Redis: class {
    eval = storeEval;
  },
}));

import { sessionSecret } from "@/lib/session-secret";
import { proxy } from "@/proxy";
import { resetRateLimitStoreForTests } from "@/lib/rate-limit";

const SECRET = "proxy-release-secret";
let address = 0;
const nextAddress = () => `192.0.2.${(address = (address + 1) % 250)}`;

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_SECRET", SECRET);
  vi.stubEnv("NEXTAUTH_URL", "https://app.test");
  vi.stubEnv("LEGACY_APP_HOSTS", "");
  vi.stubEnv("MOBILE_APP_WEB_HOST", "");
  vi.stubEnv("CIVICFLOW_USE_MEMORY_RATE_LIMITER", "1");
  vi.stubEnv("RATE_LIMIT_REDIS_URL", "");
  vi.stubEnv("RATE_LIMIT_REDIS_TOKEN", "");
  resetRateLimitStoreForTests();
});
afterEach(() => vi.unstubAllEnvs());

interface Visit {
  method?: string;
  body?: string;
  token?: Record<string, unknown>;
  cookieName?: string;
  headers?: Record<string, string>;
  host?: string;
  ip?: string;
}

async function request(path: string, options: Visit = {}): Promise<NextRequest> {
  const host = options.host ?? "app.test";
  const headers = new Headers({ host, "x-forwarded-proto": "https", "cf-connecting-ip": options.ip ?? nextAddress(), ...options.headers });
  if (options.token) {
    headers.set("cookie", `${options.cookieName ?? "__Secure-next-auth.session-token"}=${await encode({ token: options.token, secret: sessionSecret()! })}`);
  }
  return new NextRequest(`https://${host}${path}`, { method: options.method ?? "GET", body: options.body, headers });
}
const visit = async (path: string, options: Visit = {}) => proxy(await request(path, options));

const location = (res: Response) => {
  const value = res.headers.get("location");
  return value ? new URL(value).pathname : null;
};
const passedOn = (res: Response) => res.status === 200 && res.headers.get("x-middleware-next") === "1" && !res.headers.get("location");

const SIGNED_IN = { userId: "u1", userEmail: "u1@example.org", organizationId: "o1", role: "admin", mfaPending: false };
const PASSWORD_ONLY = { mfaPending: true, mfaUserId: "u1", mfaTokenId: "t1" };

function expectProtections(res: Response) {
  const policy = res.headers.get("content-security-policy") ?? "";
  expect(policy).toContain("default-src 'self'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).toContain("object-src 'none'");
  expect(policy).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
  expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  expect(res.headers.get("permissions-policy")).toBe("camera=(), microphone=(), geolocation=()");
}

describe("sign-in is rate limited", () => {
  it("the sign-in page: 40 a minute from one address, then 429 with a wait time", async () => {
    const ip = nextAddress();
    for (let i = 0; i < 40; i += 1) expect((await visit("/login", { ip })).status).toBe(200);
    const refused = await visit("/login", { ip });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({ ok: false });
    expectProtections(refused);
    // Another address is not affected.
    expect((await visit("/login")).status).toBe(200);
  });

  it("the sign-in endpoints: 300 a minute from one address, then 429", async () => {
    const ip = nextAddress();
    for (let i = 0; i < 300; i += 1) {
      expect((await visit("/api/auth/callback/saas-credentials", { ip, method: "POST", body: "x=1" })).status).toBe(200);
    }
    const refused = await visit("/api/auth/callback/saas-credentials", { ip, method: "POST", body: "x=1" });
    expect(refused.status).toBe(429);
    expectProtections(refused);
  });

  it("when the shared store fails, the limit still holds (memory fallback), it does not open", async () => {
    vi.stubEnv("CIVICFLOW_USE_MEMORY_RATE_LIMITER", "");
    vi.stubEnv("RATE_LIMIT_REDIS_URL", "https://store.example.invalid");
    vi.stubEnv("RATE_LIMIT_REDIS_TOKEN", "fixture");
    resetRateLimitStoreForTests();
    storeEval.mockRejectedValue(new Error("unreachable"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const ip = nextAddress();
    for (let i = 0; i < 40; i += 1) expect((await visit("/login", { ip })).status).toBe(200);
    expect((await visit("/login", { ip })).status).toBe(429);
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});

describe("sign-in is still required", () => {
  it.each(["/dashboard", "/members", "/settings/billing", "/admin/organizations", "/select-organization", "/attendance/check-in"])(
    "%s sends a signed-out visitor to sign in",
    async (path) => {
      const res = await visit(path);
      expect(res.status).toBe(307);
      expect(location(res)).toBe("/login");
      expect(res.headers.get("cache-control")).toContain("no-store");
      expectProtections(res);
    }
  );

  it("a signed-in person reaches those pages", async () => {
    for (const path of ["/dashboard", "/members", "/settings/billing"]) expect(passedOn(await visit(path, { token: SIGNED_IN }))).toBe(true);
  });

  it("API routes are left to answer for themselves (401/403 as JSON), never sent to an HTML page", async () => {
    for (const path of ["/api/members", "/api/dues/payments", "/api/admin/organizations"]) {
      const res = await visit(path);
      expect(passedOn(res)).toBe(true);
      expectProtections(res);
    }
  });
});

describe("the second sign-in step is still required", () => {
  it("a password-only session is sent to the code page from every private page", async () => {
    for (const path of ["/dashboard", "/members", "/settings/security", "/admin/platform", "/select-organization"]) {
      const res = await visit(path, { token: PASSWORD_ONLY });
      expect(location(res), path).toBe("/login/mfa");
      expectProtections(res);
    }
  });

  it("the code page and the sign-in endpoints stay reachable for it", async () => {
    expect(passedOn(await visit("/login/mfa", { token: PASSWORD_ONLY }))).toBe(true);
    expect(passedOn(await visit("/api/auth/mfa/challenge", { token: PASSWORD_ONLY, method: "POST", body: "{}" }))).toBe(true);
  });

  it("a password-only session carries no user id, so API routes refuse it", async () => {
    vi.doMock("@/lib/prisma", () => ({ prisma: { mfaChallengeToken: { findUnique: vi.fn().mockResolvedValue(null) } } }));
    const { authOptions } = await import("@/lib/authOptions");
    const jwt = await authOptions.callbacks!.jwt!({
      token: { userId: "old", organizationId: "o1" },
      user: { id: "mfa-pending", mfaPending: true, mfaUserId: "u1", mfaTokenId: "t1" } as never,
    } as never);
    expect(jwt.userId).toBeUndefined();
    const session = await authOptions.callbacks!.session!({ session: { expires: "" }, token: jwt } as never);
    expect((session as { userId?: string }).userId).toBeUndefined();
    expect((session as { mfaPending?: boolean }).mfaPending).toBe(true);
    vi.doUnmock("@/lib/prisma");
  });
});

describe("security headers on pages and API responses", () => {
  it.each([
    ["a public page", "/pricing", {}],
    ["a signed-in page", "/dashboard", { token: SIGNED_IN }],
    ["an API response", "/api/members", {}],
    ["a sign-in API response", "/api/auth/session", {}],
    ["the phone app API", "/api/mobile/organizations", { headers: { authorization: "Bearer abc" } }],
    ["a webhook", "/api/webhooks/stripe", { method: "POST", body: "{}" }],
  ] as const)("%s", async (_name, path, options) => {
    expectProtections(await visit(path, options as Visit));
  });
});

describe("public pages and registration stay reachable signed out", () => {
  it.each([
    "/login",
    "/signup",
    "/pricing",
    "/buy",
    "/verify-email?token=abc",
    "/forgot-password",
    "/reset-password?token=abc",
    "/accept-invite?token=abc",
    "/accept-pta-invite?token=abc",
    "/give/some-org",
    "/give/some-org/success",
    "/pay/some-link",
    "/pay/some-link/success",
    "/f/some-form",
    "/giving/checkout-complete",
    "/delete-account",
    "/privacy",
    "/terms",
    "/sms-opt-in",
    "/m/dues",
  ])("page %s", async (path) => {
    expect(passedOn(await visit(path))).toBe(true);
  });

  it.each([
    ["POST", "/api/auth/signup"],
    ["POST", "/api/auth/forgot-password"],
    ["POST", "/api/auth/reset-password"],
    ["POST", "/api/auth/verify-email"],
    ["POST", "/api/auth/resend-verification"],
    ["POST", "/api/auth/accept-invite"],
    ["POST", "/api/auth/accept-pta-household-invite"],
    ["POST", "/api/public/give"],
    ["POST", "/api/public/member-intake/abc/submit"],
    ["POST", "/api/pay/some-link/checkout"],
    ["POST", "/api/store/checkout"],
    ["POST", "/api/account/delete-request"],
    ["GET", "/api/member-portal/session"],
    ["GET", "/api/health"],
  ])("%s %s", async (method, path) => {
    expect(passedOn(await visit(path, { method, body: method === "POST" ? "{}" : undefined }))).toBe(true);
  });
});

describe("the phone app's API", () => {
  it("bearer-token requests pass with the token untouched and no redirect, even with a broken token", async () => {
    for (const authorization of ["Bearer good-looking-token", "Bearer %E0%A4%A", "Basic Zm9vOmJhcg=="]) {
      const res = await visit("/api/mobile/organizations", { headers: { authorization } });
      expect(passedOn(res)).toBe(true);
      expect(res.headers.get("x-middleware-request-authorization")).toBe(authorization);
    }
  });

  it("is not limited by the request layer (the sign-in route has its own limits)", async () => {
    const ip = nextAddress();
    for (let i = 0; i < 400; i += 1) expect(passedOn(await visit("/api/mobile/auth/login", { ip, method: "POST", body: "{}" }))).toBe(true);
  });
});

describe("Stripe webhooks", () => {
  const body = JSON.stringify({ id: "evt_fixture", type: "checkout.session.completed" });

  it.each(["/api/webhooks/stripe", "/api/webhooks/stripe-connect"])("%s: no sign-in, body and signature untouched", async (path) => {
    const req = await request(path, { method: "POST", body, headers: { "stripe-signature": "t=1,v1=abc", "content-type": "application/json" } });
    const res = await proxy(req);
    expect(passedOn(res)).toBe(true);
    expect(req.bodyUsed).toBe(false);
    expect(await req.text()).toBe(body);
    expect(res.headers.get("x-middleware-request-stripe-signature")).toBe("t=1,v1=abc");
    expect(res.headers.get("x-middleware-request-content-type")).toBe("application/json");
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("retries are never rate limited by the request layer", async () => {
    const ip = nextAddress();
    for (let i = 0; i < 500; i += 1) {
      expect(passedOn(await visit("/api/webhooks/stripe", { ip, method: "POST", body, headers: { "stripe-signature": "t=1,v1=abc" } }))).toBe(true);
    }
  });
});

describe("existing signed-in people keep their access", () => {
  it("the production cookie name (__Secure-next-auth.session-token) still signs people in", async () => {
    expect(passedOn(await visit("/dashboard", { token: SIGNED_IN, cookieName: "__Secure-next-auth.session-token" }))).toBe(true);
  });

  it("the plain cookie name still works where the site runs over http (local development)", async () => {
    vi.stubEnv("NEXTAUTH_URL", "http://localhost:3000");
    expect(passedOn(await visit("/dashboard", { token: SIGNED_IN, cookieName: "next-auth.session-token" }))).toBe(true);
  });
});

describe("the old host (LEGACY_APP_HOSTS)", () => {
  beforeEach(() => {
    vi.stubEnv("LEGACY_APP_HOSTS", "old.test");
    vi.stubEnv("NEXTAUTH_URL", "https://app.test");
  });

  it("pages move to the current host, path and query kept", async () => {
    const res = await visit("/members?x=1", { host: "old.test" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("https://app.test/members?x=1");
    expectProtections(res);
  });

  it.each(["/api/webhooks/stripe", "/api/webhooks/stripe-connect", "/api/mobile/organizations", "/api/cron/reminders", "/.well-known/assetlinks.json"])(
    "%s is answered on the old host, not moved",
    async (path) => {
      expect(passedOn(await visit(path, { host: "old.test", method: path.includes("webhooks") ? "POST" : "GET", body: path.includes("webhooks") ? "{}" : undefined }))).toBe(true);
    }
  );
});

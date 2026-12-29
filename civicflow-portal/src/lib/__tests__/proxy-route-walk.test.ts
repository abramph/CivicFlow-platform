import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isPublicPage } from "@/lib/public-paths";
import { config, proxy } from "@/proxy";

/**
 * Walks every route in src/app and holds each one to a class, so a new
 * route can't fall through unnoticed. Ported from the Windows branch's
 * public-routes coverage test and adapted to src/proxy.ts, which
 *   - sends a signed-out visitor to sign in from every page not listed in
 *     src/lib/public-paths.ts (proxy.test.ts checks every page), and
 *   - lets every API request through, because API routes answer for
 *     themselves with 401/403 (never a redirect to an HTML page).
 * So every API route must either check identity itself, or be on one of
 * the deliberate lists below.
 */

const APP_DIR = path.join(process.cwd(), "src", "app");

interface RouteFile {
  file: string;
  url: string;
  kind: "page" | "api";
  hasOwnCheck: boolean;
}

/** A call that establishes who the caller is, or verifies a signature or a secret. */
const OWN_CHECK =
  /\b(?:auditedExport|getServerSession|getToken|requireAuth|requireOrganization|requirePermission|requireRole|requireAnyPermission|require(?!RateLimit\b)[A-Z]\w*|get\w*(?:Gate|WebSession)\w*|authorize[A-Z]\w*|validateCronSecret|verifyTwilioWebhookRequest|constructEvent\w*)\s*\(/;

function toUrl(file: string): string {
  const rel = path.relative(APP_DIR, file).split(path.sep).slice(0, -1);
  const segments = rel.filter((s) => !(s.startsWith("(") && s.endsWith(")")));
  return "/" + segments.map((s) => (s.startsWith("[") ? "sample" : s)).join("/");
}

function hasLayoutCheck(file: string): boolean {
  let dir = path.dirname(file);
  while (dir.startsWith(APP_DIR)) {
    const layout = path.join(dir, "layout.tsx");
    if (fs.existsSync(layout) && OWN_CHECK.test(fs.readFileSync(layout, "utf8"))) return true;
    dir = path.dirname(dir);
  }
  return false;
}

function collect(dir: string, out: RouteFile[] = []): RouteFile[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__") collect(full, out);
    } else if (entry.name === "page.tsx" || entry.name === "route.ts") {
      const source = fs.readFileSync(full, "utf8");
      out.push({
        file: path.relative(process.cwd(), full).split(path.sep).join("/"),
        url: toUrl(full),
        kind: entry.name === "route.ts" ? "api" : "page",
        hasOwnCheck: OWN_CHECK.test(source) || (entry.name === "page.tsx" && hasLayoutCheck(full)),
      });
    }
  }
  return out;
}

const routes = collect(APP_DIR);

/**
 * Callers that prove who they are some other way: a provider's signature,
 * the job runner's secret, the phone app's bearer token, or nothing to
 * protect (the app-link files Apple and Google fetch).
 */
const SELF_AUTHENTICATING_PREFIXES = ["/api/webhooks/", "/api/cron/", "/api/mobile/", "/.well-known/"];

/** API routes open to signed-out callers on purpose. Adding one is a reviewed change. */
const PUBLIC_API_ROUTES = [
  "/api/health",
  "/api/store/checkout",
  "/api/account/delete-request",
  "/api/account/delete-confirm",
  "/api/member-portal/session",
];
const PUBLIC_API_PREFIXES = ["/api/auth/", "/api/public/", "/api/pay/"];

/**
 * API routes whose check is made by a helper the pattern above does not
 * recognise by name. The test checks the helper is still called.
 */
const INDIRECT_API_CHECKS: Record<string, string> = {
  // listMyResidentPropertyIds() -> requireMemberWebSession()
  "/api/hoa/violations/my": "listMyResidentPropertyIds(",
};

function apiClass(url: string): "self-authenticating" | "public" | "must-check" {
  const withSlash = `${url}/`;
  if (SELF_AUTHENTICATING_PREFIXES.some((p) => withSlash.startsWith(p))) return "self-authenticating";
  if (PUBLIC_API_ROUTES.includes(url) || PUBLIC_API_PREFIXES.some((p) => withSlash.startsWith(p))) return "public";
  return "must-check";
}

const hasIndirectCheck = (route: RouteFile) => {
  const helper = INDIRECT_API_CHECKS[route.url];
  return Boolean(helper) && fs.readFileSync(path.join(process.cwd(), route.file), "utf8").includes(helper);
};

describe("every route in the app has a class", () => {
  it("found the application's routes (the walk did not silently match nothing)", () => {
    expect(routes.filter((r) => r.kind === "api").length).toBeGreaterThan(300);
    expect(routes.filter((r) => r.kind === "page").length).toBeGreaterThan(200);
    expect(routes.some((r) => r.url === "/api/webhooks/stripe")).toBe(true);
    expect(routes.some((r) => r.url === "/api/webhooks/stripe-connect")).toBe(true);
  });

  it("every API route checks identity itself, or is deliberately public or self-authenticating", () => {
    const unexplained = routes
      .filter((r) => r.kind === "api" && apiClass(r.url) === "must-check" && !r.hasOwnCheck && !hasIndirectCheck(r))
      .map((r) => r.file);
    // A new failure here: add the route's own check, or (if it is meant to be
    // open) add it to the public list above after review.
    expect(unexplained).toEqual([]);
  });

  it("the public and self-authenticating API lists name routes that exist", () => {
    for (const url of PUBLIC_API_ROUTES) expect(routes.some((r) => r.kind === "api" && r.url === url), url).toBe(true);
    for (const prefix of [...PUBLIC_API_PREFIXES, ...SELF_AUTHENTICATING_PREFIXES.filter((p) => p.startsWith("/api/"))]) {
      expect(routes.some((r) => r.kind === "api" && `${r.url}/`.startsWith(prefix)), prefix).toBe(true);
    }
  });

  it("every page is either public by the list in public-paths.ts or sent to sign in", () => {
    // proxy.test.ts runs every page through the proxy; this pins the split.
    const publicPages = routes.filter((r) => r.kind === "page" && isPublicPage(r.url)).map((r) => r.url);
    const privatePages = routes.filter((r) => r.kind === "page" && !isPublicPage(r.url));
    expect(publicPages.length + privatePages.length).toBe(routes.filter((r) => r.kind === "page").length);
    expect(privatePages.map((r) => r.url)).toContain("/settings/security");
    expect(privatePages.map((r) => r.url)).toContain("/attendance/check-in");
  });
});

describe("path tricks never make a private page public", () => {
  it.each([
    "/m/../members",
    "/m//members",
    "/give/..%2Fmembers",
    "/pay/%2e%2e/dashboard",
    "/m/..%5Cmembers",
    "/f/./members",
    "/privacy//",
    "/loginx",
    "/privacy/internal",
    "/giving",
    "/payments",
    "/membership",
  ])("%s", (url) => {
    expect(isPublicPage(url)).toBe(false);
  });

  it("a single trailing slash is the same page", () => {
    expect(isPublicPage("/delete-account/")).toBe(true);
    expect(isPublicPage("/members/")).toBe(false);
  });
});

describe("the proxy runs for every route but build files and images", () => {
  const matcher = new RegExp(`^${config.matcher[0]}$`);
  it.each(["/", "/members", "/api/members", "/api/webhooks/stripe", "/api/mobile/organizations", "/.well-known/assetlinks.json", "/login"])(
    "runs for %s",
    (url) => expect(matcher.test(url)).toBe(true)
  );
  it.each(["/_next/static/chunks/a.js", "/_next/image", "/favicon.ico", "/icon.png", "/apple-icon.png", "/logo-unestra.png", "/next.svg"])(
    "skips %s",
    (url) => expect(matcher.test(url)).toBe(false)
  );
});

describe("API routes are answered by the route, never redirected to an HTML page", () => {
  beforeAll(() => {
    process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = "1";
  });
  beforeEach(() => {
    vi.stubEnv("NEXTAUTH_SECRET", "walk-secret");
    vi.stubEnv("LEGACY_APP_HOSTS", "");
  });

  it("for every API route in the app, signed out", async () => {
    const redirected: string[] = [];
    let n = 0;
    for (const route of routes.filter((r) => r.kind === "api")) {
      n += 1;
      const res = await proxy(
        new NextRequest(`https://app.test${route.url}`, { headers: { host: "app.test", "cf-connecting-ip": `198.51.100.${n % 250}` } })
      );
      if (res.headers.get("location") || res.headers.get("x-middleware-next") !== "1") redirected.push(route.url);
    }
    expect(redirected).toEqual([]);
  });
});

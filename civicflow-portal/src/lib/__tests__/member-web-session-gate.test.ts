import { beforeEach, describe, expect, it, vi } from "vitest";

/** The member web pages (/m/*) close when an organization's subscription
 *  access is suspended or ended, and every /m page that reads the member
 *  session goes through the gated helper. */
const state = vi.hoisted(() => ({ allowed: true }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ userId: "user_1" }) }));
vi.mock("@/lib/authOptions", () => ({ authOptions: {} }));
vi.mock("@/lib/org-context", () => ({
  ACTIVE_ORG_COOKIE: "active-org",
  getUserOrgMemberships: async () => [{ organizationId: "org_1", organizationName: "Example", organizationLogoUrl: null, role: "MEMBER", memberId: "mem_1" }],
}));
vi.mock("@/lib/subscription-gate", () => ({
  assertOrganizationAccess: async () => undefined,
  resolveOrganizationAccess: async () => (state.allowed ? { allowed: true } : { allowed: false, reason: "SUBSCRIPTION_PAST_DUE" }),
}));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`redirect:${to}`); } }));

describe("member web pages and subscription access", () => {
  beforeEach(() => { state.allowed = true; });

  it("returns the session while access is allowed (trial, active or grace)", async () => {
    const { getGatedMemberWebSession } = await import("@/lib/member-web-session");
    await expect(getGatedMemberWebSession("org_1")).resolves.toMatchObject({ organizationId: "org_1", memberId: "mem_1" });
  });

  it("sends the member to the generic unavailable page when access is suspended, without saying why", async () => {
    state.allowed = false;
    const { getGatedMemberWebSession } = await import("@/lib/member-web-session");
    await expect(getGatedMemberWebSession("org_1")).rejects.toThrow("redirect:/m/unavailable");
  });

  it("no /m page reads the member session without the gate", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = join(process.cwd(), "src/app/m");
    const pages: string[] = [];
    const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else if (f === "page.tsx") pages.push(p); } };
    walk(root);
    const ungated = pages.filter((p) => /\bgetMemberWebSession\(/.test(readFileSync(p, "utf8")));
    expect(ungated).toEqual([]);
    expect(readFileSync(join(root, "all-organizations/page.tsx"), "utf8")).toMatch(/resolveOrganizationAccess/);
  });
});

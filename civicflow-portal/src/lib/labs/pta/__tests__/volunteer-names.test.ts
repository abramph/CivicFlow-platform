import { beforeEach, expect, it, vi } from "vitest";

const viewer = { userId: "parent-1", permissions: [] as string[] };
vi.mock("@/lib/auth-guards", async (original) => ({
  ...(await original<typeof import("@/lib/auth-guards")>()),
  requireOrganization: async () => ({ organizationId: "org-1", session: { userId: viewer.userId }, can: (permission: string) => viewer.permissions.includes(permission) }),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    organization: { findUnique: async () => ({ primaryVertical: "PTA", status: "active" }) },
    ptaVolunteerOpportunity: {
      findMany: async () => [
        { id: "o1", title: "Bake Sale", slots: [{ id: "s1", capacity: 3, signups: [
          { id: "a", householdAdult: { id: "adult-1", name: "Own Name", userId: "parent-1" } },
          { id: "b", householdAdult: { id: "adult-2", name: "Other Parent", userId: "parent-2" } },
        ] }] },
      ],
    },
  },
}));

import { GET } from "@/app/api/labs/pta/volunteers/opportunities/route";

beforeEach(() => {
  viewer.permissions = [];
});

it("a parent looking for a shift sees how many signed up, not who", async () => {
  const text = await (await GET()).text();
  expect(text).not.toContain("Other Parent");
  expect(JSON.parse(text).data[0].slots[0]).toMatchObject({ claimedCount: 2, signups: [{ id: "a" }] });
});

it("an officer who manages volunteers sees everybody", async () => {
  viewer.permissions = ["pta:volunteers:manage"];
  expect(await (await GET()).text()).toContain("Other Parent");
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const consumeMemberInvite = vi.fn();
const inviteRefusals = vi.fn().mockResolvedValue(new Map());
// Nobody has left unless a test says so; member-standing has its own database test.
vi.mock("@/lib/member-standing", async (original) => ({
  ...(await original<typeof import("@/lib/member-standing")>()),
  closedOrganizationsFor: async () => ({ ended: new Set(), staleHouseholdLink: new Set() }),
  findEndedPeople: async () => new Set(),
  inviteRefusals: (...args: unknown[]) => inviteRefusals(...args),
}));

vi.mock("@/lib/member-invites", () => ({
  consumeMemberInvite: (...args: unknown[]) => consumeMemberInvite(...args),
}));

const findFirstOrgMember = vi.fn();
const findUniqueUser = vi.fn();
const createUser = vi.fn();
const claimInvite = vi.fn().mockResolvedValue({ count: 1 });
const linkMember = vi.fn().mockResolvedValue({ count: 1 });
const countSuspended = vi.fn().mockResolvedValue(0);
const upsertMembership = vi.fn();
const tx = {
  memberInvite: { updateMany: (...args: unknown[]) => claimInvite(...args) },
  orgMember: { updateMany: (...args: unknown[]) => linkMember(...args) },
  organizationMembership: { count: (...args: unknown[]) => countSuspended(...args), upsert: (...args: unknown[]) => upsertMembership(...args) },
};
const transaction = vi.fn(async (work: (client: typeof tx) => unknown) => work(tx));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    orgMember: {
      findFirst: (...args: unknown[]) => findFirstOrgMember(...args),
    },
    user: {
      findUnique: (...args: unknown[]) => findUniqueUser(...args),
      create: (...args: unknown[]) => createUser(...args),
    },
    $transaction: (work: (client: typeof tx) => unknown) => transaction(work),
  },
}));

import bcrypt from "bcryptjs";
import { acceptMemberInvite } from "@/lib/accept-invite";

describe("acceptMemberInvite", () => {
  beforeEach(() => {
    consumeMemberInvite.mockReset();
    findFirstOrgMember.mockReset();
    findUniqueUser.mockReset();
    createUser.mockReset();
    transaction.mockClear();
    upsertMembership.mockClear();

    consumeMemberInvite.mockResolvedValue({
      ok: true,
      organizationId: "org-a",
      memberId: "member-1",
      inviteId: "invite-1",
    });
    findFirstOrgMember.mockResolvedValue({
      id: "member-1",
      firstName: "Pat",
      lastName: "Doe",
      email: "pat@example.com",
      userId: null,
    });
  });

  it("creates a new user when no account exists for the email", async () => {
    findUniqueUser.mockResolvedValueOnce(null);
    createUser.mockResolvedValueOnce({ id: "user-new", email: "pat@example.com", displayName: "Pat Doe" });

    const result = await acceptMemberInvite("raw-token", "a-strong-password");

    expect(result.ok).toBe(true);
    expect(createUser).toHaveBeenCalled();
    expect(transaction).toHaveBeenCalled();
  });

  it("links to an existing account when the submitted password matches it", async () => {
    const passwordHash = await bcrypt.hash("real-password", 12);
    findUniqueUser.mockResolvedValueOnce({ id: "user-existing", email: "pat@example.com", displayName: "Pat", passwordHash });

    const result = await acceptMemberInvite("raw-token", "real-password");

    expect(result.ok).toBe(true);
    expect(createUser).not.toHaveBeenCalled();
    expect(transaction).toHaveBeenCalled();
  });

  it("rejects linking to an existing account when the submitted password does not match", async () => {
    const passwordHash = await bcrypt.hash("real-password", 12);
    findUniqueUser.mockResolvedValueOnce({ id: "user-existing", email: "pat@example.com", displayName: "Pat", passwordHash });

    const result = await acceptMemberInvite("raw-token", "some-guessed-password");

    expect(result.ok).toBe(false);
    expect(transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["the membership ended after the invite was sent", () => inviteRefusals.mockResolvedValueOnce(new Map([["member-1", "ended"]]))],
    ["the membership ends while the invite is being accepted", () => linkMember.mockResolvedValueOnce({ count: 0 })],
    ["the account's access here is suspended", () => countSuspended.mockResolvedValueOnce(1)],
    ["the link was used at the same moment", () => claimInvite.mockResolvedValueOnce({ count: 0 })],
  ])("gives no access when %s", async (_case, arrange) => {
    arrange();
    findUniqueUser.mockResolvedValueOnce(null);
    createUser.mockResolvedValueOnce({ id: "user-new", email: "pat@example.com", displayName: "Pat Doe" });

    const result = await acceptMemberInvite("raw-token", "a-strong-password");

    expect(result.ok).toBe(false);
    expect(upsertMembership).not.toHaveBeenCalled();
  });
});

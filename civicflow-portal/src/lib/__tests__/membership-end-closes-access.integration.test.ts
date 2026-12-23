import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Against a real database: who still belongs to an organization decides about
 * sign-in, invitations and messages, and an organization never loses its last
 * owner, also when two people act at the same moment. Skipped unless a
 * disposable local database is given, like the other integration tests:
 *   DATABASE_URL=... MEMBERSHIP_RUN_DB_INTEGRATION_TEST=1 npx vitest run <this file>
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.MEMBERSHIP_RUN_DB_INTEGRATION_TEST === "1";

const mails: { to: string }[] = [];
vi.mock("@/lib/mail", async (original) => ({
  ...(await original<typeof import("@/lib/mail")>()),
  sendEmail: async (message: { to: string }) => {
    mails.push(message);
    return { sent: true, skipped: false };
  },
  sendReminderEmail: async (message: { to: string }) => void mails.push(message),
}));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/subscription-gate", async (original) => ({
  ...(await original<typeof import("@/lib/subscription-gate")>()),
  resolveOrganizationAccess: async () => ({ allowed: true, reason: null, trialEndsAt: null, subscriptionStatus: null, billingExempt: true }),
}));
const actor = { userId: "", organizationId: "", role: "ORG_OWNER" };
vi.mock("@/lib/auth-guards", async (original) => ({
  ...(await original<typeof import("@/lib/auth-guards")>()),
  requirePermission: async () => ({ session: { userId: actor.userId, userEmail: "actor@example.test" }, ...actor }),
}));

describe.skipIf(!RUN)("ending a membership closes everything", () => {
  let prisma: typeof import("@/lib/prisma").prisma;
  let orgId: string;
  let counter = 0;
  const stamp = Date.now();
  const orgIds: string[] = [];
  const today = new Date().toISOString().slice(0, 10);

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
  });
  beforeEach(async () => {
    mails.length = 0;
    const org = await prisma.organization.create({
      data: { slug: `ending-${stamp}-${++counter}`, name: "Ending Test Org", primaryVertical: "PTA", billingExempt: true },
    });
    orgId = org.id;
    orgIds.push(org.id);
    actor.organizationId = org.id;
    const owner = await login("ORG_OWNER");
    actor.userId = owner.id;
  });
  afterAll(async () => {
    if (!RUN) return;
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { email: { endsWith: `-${stamp}@example.test` } } });
  });

  type Role = "ORG_OWNER" | "ORG_ADMIN" | "STAFF" | "MEMBER";
  const address = (name: string) => `${name}-${++counter}-${stamp}@example.test`;
  async function login(role: Role | null, options: { email?: string; emailVerified?: boolean } = {}) {
    const email = options.email ?? address("login");
    const user = await prisma.user.create({ data: { email, displayName: "Test", passwordHash: "x", emailVerified: options.emailVerified ?? true } });
    const membership = role ? await prisma.organizationMembership.create({ data: { organizationId: orgId, userId: user.id, role } }) : null;
    return { id: user.id, email, membershipId: membership?.id ?? "" };
  }
  const member = (data: Record<string, unknown> = {}) =>
    prisma.orgMember.create({ data: { organizationId: orgId, firstName: "Pat", lastName: "Member", ...data } });
  const terminate = async (memberId: string, actorUserId = actor.userId) =>
    (await import("../member-lifecycle")).terminateMember({ organizationId: orgId, memberId, actorUserId, reasonCode: "RESIGNED_VOLUNTARY", effectiveDate: today });
  const reinstate = async (memberId: string, actorUserId = actor.userId) =>
    (await import("../member-lifecycle")).reinstateMember({ organizationId: orgId, memberId, actorUserId, reason: "Came back", effectiveDate: today });
  const activeOwners = () => prisma.organizationMembership.count({ where: { organizationId: orgId, role: "ORG_OWNER", status: "active" } });
  const opens = async (userId: string) => (await (await import("../org-context")).getUserOrgMemberships(userId)).some((row) => row.organizationId === orgId);

  describe("the last owner", () => {
    const patch = async (membershipId: string, role: string) => {
      const { PATCH } = await import("@/app/api/organization-memberships/[id]/route");
      return PATCH(new Request("https://portal.test", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ role }) }), {
        params: Promise.resolve({ id: membershipId }),
      });
    };
    const remove = async (membershipId: string) => {
      const { DELETE } = await import("@/app/api/organization-memberships/[id]/route");
      return DELETE(new Request("https://portal.test", { method: "DELETE" }), { params: Promise.resolve({ id: membershipId }) });
    };

    it("can't be demoted, terminated, suspended or deleted; an owner who can't sign in doesn't count", async () => {
      const owner = await prisma.organizationMembership.findFirstOrThrow({ where: { organizationId: orgId, role: "ORG_OWNER" } });
      const record = await member({ userId: owner.userId });
      await login("ORG_OWNER", { emailVerified: false });

      const demoted = await patch(owner.id, "ORG_ADMIN");
      expect(demoted.status).toBe(409);
      expect((await demoted.json()).error).toMatch(/only active owner/);
      await expect(terminate(record.id)).rejects.toMatchObject({ code: "LAST_OWNER_CANNOT_BE_TERMINATED" });
      const { updateMember } = await import("../member-mutations");
      for (const membershipStatus of ["suspended", "deactivated"] as const) {
        expect(await updateMember(orgId, { userId: owner.userId, userEmail: null }, record.id, { membershipStatus, statusChangeReason: "test" })).toMatchObject({
          ok: false,
          status: 409,
        });
      }
      const { deleteUserAccount } = await import("../account-deletion");
      await expect(deleteUserAccount({ userId: owner.userId })).rejects.toMatchObject({ code: "SOLE_ORG_OWNER" });
      expect((await prisma.orgMember.findUniqueOrThrow({ where: { id: record.id } })).membershipStatus).toBe("active");
      expect((await prisma.organizationMembership.findUniqueOrThrow({ where: { id: owner.id } })).status).toBe("active");
    });

    it.each(["demote", "remove", "terminate", "suspend", "delete account"])("one is left when two owners %s each other at the same moment", async (how) => {
      for (let round = 0; round < 4; round += 1) {
        await prisma.organizationMembership.deleteMany({ where: { organizationId: orgId } });
        const owners = [await login("ORG_OWNER"), await login("ORG_OWNER")];
        const records = await Promise.all(owners.map((owner) => member({ userId: owner.id })));
        actor.userId = "someone-else";
        const { updateMember } = await import("../member-mutations");
        const { deleteUserAccount } = await import("../account-deletion");
        await Promise.allSettled(
          [0, 1].map((target) => {
            const other = owners[1 - target].id;
            if (how === "demote") return patch(owners[target].membershipId, "STAFF");
            if (how === "remove") return remove(owners[target].membershipId);
            if (how === "terminate") return terminate(records[target].id, other);
            if (how === "suspend") return updateMember(orgId, { userId: other, userEmail: null }, records[target].id, { membershipStatus: "suspended", statusChangeReason: "x" });
            return deleteUserAccount({ userId: owners[target].id });
          })
        );
        expect(await activeOwners()).toBe(1);
      }
    });
  });

  it("someone with a lower role can't end a higher one's access through the member record", async () => {
    const admin = await login("ORG_ADMIN");
    const staff = await login("STAFF");
    const record = await member({ userId: admin.id });
    await expect(terminate(record.id, staff.id)).rejects.toMatchObject({ code: "MEMBER_OUTRANKS_ACTOR" });
    expect(await opens(admin.id)).toBe(true);
  });

  it("suspending in the edit form closes the sign-in; only reinstating opens it again", async () => {
    const { updateMember } = await import("../member-mutations");
    const user = await login("MEMBER");
    const record = await member({ userId: user.id, email: user.email });
    const by = { userId: actor.userId, userEmail: null };
    expect(await opens(user.id)).toBe(true);

    expect(await updateMember(orgId, by, record.id, { membershipStatus: "suspended", statusChangeReason: "x" })).toMatchObject({ ok: true });
    expect(await opens(user.id)).toBe(false);
    expect(await updateMember(orgId, by, record.id, { membershipStatus: "active" })).toMatchObject({ ok: false, status: 400 });

    await reinstate(record.id);
    expect(await opens(user.id)).toBe(true);
    await expect(reinstate(record.id)).rejects.toMatchObject({ code: "MEMBER_NOT_TERMINATED" });
  });

  it("reinstating gives a staff role back only from somebody who may assign it", async () => {
    const admin = await login("ORG_ADMIN");
    const staff = await login("STAFF");
    const roleOf = async () => (await prisma.organizationMembership.findUniqueOrThrow({ where: { id: admin.membershipId } })).role;
    const record = await member({ userId: admin.id });
    await terminate(record.id);
    await reinstate(record.id);
    expect(await roleOf()).toBe("ORG_ADMIN");
    await terminate(record.id);
    await reinstate(record.id, staff.id);
    expect(await roleOf()).toBe("MEMBER");
  });

  it("repairs a member reinstated earlier, whose sign-in stayed closed", async () => {
    const user = await login("MEMBER");
    const record = await member({ userId: user.id });
    await prisma.organizationMembership.update({ where: { id: user.membershipId }, data: { status: "suspended" } });
    await reinstate(record.id);
    expect(await opens(user.id)).toBe(true);
  });

  it("a former member's login stays closed even if a login row says active, on web and in the app", async () => {
    const { requireMobileOrgAccess, signAccessToken } = await import("../mobile-auth");
    const user = await login("MEMBER");
    const record = await member({ userId: user.id });
    const app = async () => requireMobileOrgAccess(new Request("https://portal.test", { headers: { Authorization: `Bearer ${await signAccessToken(user.id, 0)}` } }), orgId);
    expect((await app()).memberId).toBe(record.id);
    await prisma.orgMember.update({ where: { id: record.id }, data: { membershipStatus: "terminated" } });
    expect(await opens(user.id)).toBe(false);
    await expect(app()).rejects.toMatchObject({ status: 403 });
  });

  describe("invitations", () => {
    it.each(["terminated", "suspended", "deactivated"] as const)("bulk and single invitations leave out a %s member, also under a second record", async (membershipStatus) => {
      const email = address("gone");
      const gone = await member({ email, membershipStatus });
      const second = await member({ email: email.toUpperCase() });
      const fine = await member({ email: address("fine") });
      const { POST: bulk } = await import("@/app/api/members/invite-bulk/route");
      const { POST: single } = await import("@/app/api/members/[id]/invite/route");
      const send = (body: unknown) => new Request("https://portal.test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

      expect((await (await bulk(send({ filters: {}, preview: false }))).json()).data).toMatchObject({ invited: 1, notCurrent: 2 });
      expect(mails.map((mail) => mail.to)).toEqual([fine.email]);
      for (const id of [gone.id, second.id]) {
        expect((await single(send({}), { params: Promise.resolve({ id }) })).status).toBe(400);
      }
      expect(await prisma.memberInvite.count({ where: { memberId: { in: [gone.id, second.id] } } })).toBe(0);
    });

    it("an invitation already sent is worth nothing after termination", async () => {
      const { sendMemberAppInviteEmail } = await import("../member-invites");
      const { acceptMemberInvite } = await import("../accept-invite");
      const record = await member({ email: address("invited") });
      const send = () => sendMemberAppInviteEmail({ member: { ...record, email: record.email! }, organizationId: orgId, organizationName: "Org", createdByUserId: actor.userId });
      const token = () => /token=([^&\s"]+)/.exec(JSON.stringify(mails.at(-1)))![1].replace(/\\.*$/, "");
      await send();
      const first = token();
      await terminate(record.id);
      expect(await prisma.memberInvite.count({ where: { memberId: record.id } })).toBe(0);
      expect((await acceptMemberInvite(first, "a-strong-password")).ok).toBe(false);
      // Also if the invitation row is still there, as for members who left before this rule.
      await send();
      expect((await acceptMemberInvite(token(), "a-strong-password")).ok).toBe(false);
      expect(await prisma.user.count({ where: { email: record.email! } })).toBe(0);

      await reinstate(record.id);
      await send();
      expect((await acceptMemberInvite(token(), "a-strong-password")).ok).toBe(true);
    });

    it("giving staff access is no way around reinstatement", async () => {
      const record = await member({ email: address("exstaff"), membershipStatus: "terminated" });
      const { POST } = await import("@/app/api/organization-memberships/route");
      const response = await POST(
        new Request("https://portal.test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: record.email, displayName: "Back Again", role: "STAFF", temporaryPassword: "a-temp-password-1" }),
        })
      );
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/Reinstate/);
    });
  });

  describe("a family", () => {
    async function family(adults: { email: string; phone?: string; userId?: string }[], status: "ACTIVE" | "INACTIVE" = "ACTIVE") {
      // The shared record keeps the address of whoever came first, as in existing data.
      const billing = await member({ firstName: "The Tests", lastName: "(PTA Household)", email: address("removed-parent"), phone: "+15555550199", smsOptIn: true });
      const household = await prisma.ptaHousehold.create({
        data: {
          organizationId: orgId,
          displayName: "The Tests",
          schoolYear: "2026-2027",
          status,
          orgMemberId: billing.id,
          adults: { create: adults.map((adult, index) => ({ organizationId: orgId, name: `Adult ${index}`, ...adult })) },
        },
        include: { adults: true },
      });
      return { billing, household };
    }
    const to = () => mails.map((mail) => mail.to).sort();

    async function sendCampaign(memberId: string, storedEmail: string) {
      const { sendCommunicationCampaign } = await import("../communication-campaigns");
      const campaign = await prisma.communicationCampaign.create({
        data: {
          organizationId: orgId,
          title: "School news",
          communicationType: "GENERAL",
          channel: "EMAIL",
          subject: "News",
          body: "Hello",
          status: "READY",
          recipients: { create: { organizationId: orgId, memberId, email: storedEmail } },
        },
        include: { recipients: true },
      });
      await sendCommunicationCampaign({ organizationId: orgId, campaignId: campaign.id });
      return prisma.communicationRecipient.findUniqueOrThrow({ where: { id: campaign.recipients[0].id } });
    }

    it("is reached through every current adult, never the removed one, also in a message prepared before", async () => {
      const [one, two] = [address("one"), address("two")];
      const { billing } = await family([{ email: one }, { email: two }]);
      const { resolveCommunicationRecipients } = await import("../communication-campaigns");
      expect((await resolveCommunicationRecipients(orgId, { selector: "manual", memberIds: [billing.id] }, "EMAIL"))[0].email).toBe(one);

      const recipient = await sendCampaign(billing.id, billing.email!);
      expect(to()).toEqual([one, two].sort());
      expect(recipient).toMatchObject({ deliveryStatus: "SENT", email: `${one}, ${two}` });
    });

    it("leaves out an adult whose own membership ended and one who switched e-mail off", async () => {
      const [stays, left, quiet] = [address("stays"), address("left"), await login("MEMBER")];
      await member({ email: left, membershipStatus: "terminated" });
      await member({ userId: quiet.id, email: quiet.email, commsEmailEnabled: false });
      const { billing } = await family([{ email: stays }, { email: left }, { email: quiet.email, userId: quiet.id }]);
      await sendCampaign(billing.id, billing.email!);
      expect(to()).toEqual([stays]);
    });

    it("gets nothing when the household is inactive or gone", async () => {
      const { billing } = await family([{ email: address("one") }], "INACTIVE");
      expect((await sendCampaign(billing.id, billing.email!)).deliveryStatus).toBe("SKIPPED");
      await prisma.ptaHousehold.deleteMany({ where: { organizationId: orgId } });
      expect((await sendCampaign(billing.id, billing.email!)).deliveryStatus).toBe("SKIPPED");
      expect(to()).toEqual([]);
    });

    it("reminders and texts follow the same rule", async () => {
      const [one, two] = [address("one"), address("two")];
      const { billing } = await family([{ email: one }, { email: two, phone: "+15555550123" }]);
      const { processPendingReminderLogs } = await import("../reminders");
      const remind = (memberId: string, recipientEmail: string | null) =>
        prisma.emailReminderLog.create({ data: { organizationId: orgId, memberId, recipientEmail, reminderType: "DUES_UPCOMING", status: "QUEUED", subject: "Dues" } });
      const gone = await member({ email: address("gone"), membershipStatus: "terminated" });
      await remind(billing.id, billing.email);
      await remind(billing.id, address("another-removed"));
      await remind(gone.id, gone.email);
      await processPendingReminderLogs();
      expect(to()).toEqual([one, two].sort());

      const { phoneBelongsToCurrentContact } = await import("../household-recipients");
      expect(await phoneBelongsToCurrentContact(orgId, billing.id, "+15555550199")).toBe(false);
      expect(await phoneBelongsToCurrentContact(orgId, billing.id, "+15555550123")).toBe(true);
      expect(await phoneBelongsToCurrentContact(orgId, gone.id, "+15555550199")).toBe(true);
    });

    it("a parent who was removed has no way in, even with a login on the shared record", async () => {
      const removed = await login("MEMBER");
      const { billing, household } = await family([{ email: removed.email, userId: removed.id }, { email: address("stays") }]);
      await prisma.orgMember.update({ where: { id: billing.id }, data: { userId: removed.id, email: removed.email } });
      expect(await opens(removed.id)).toBe(true);

      const { removePtaHouseholdAdult } = await import("@/lib/labs/pta/households");
      await removePtaHouseholdAdult(orgId, household.id, household.adults.find((adult) => adult.userId === removed.id)!.id, actor.userId);
      expect(await opens(removed.id)).toBe(false);
      expect((await prisma.orgMember.findUniqueOrThrow({ where: { id: billing.id } })).email).toBeNull();
      const { inviteRefusals } = await import("../member-standing");
      expect((await inviteRefusals(orgId, [billing])).get(billing.id)).toBe("household_record");
    });

    it("a chair of an inactive household no longer manages the committee", async () => {
      const chair = await login(null);
      const { household } = await family([{ email: chair.email, userId: chair.id }]);
      const committee = await prisma.ptaCommittee.create({ data: { organizationId: orgId, name: "Fair", schoolYear: "2026-2027", chairAdultId: household.adults[0].id } });
      const { isCommitteeChair } = await import("@/lib/labs/pta/guard");
      expect(await isCommitteeChair(orgId, chair.id, committee.id)).toBe(true);
      await prisma.ptaHousehold.update({ where: { id: household.id }, data: { status: "INACTIVE" } });
      expect(await isCommitteeChair(orgId, chair.id, committee.id)).toBe(false);
    });
  });
});

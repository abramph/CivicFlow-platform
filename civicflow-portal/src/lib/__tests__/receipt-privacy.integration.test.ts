import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Who can get hold of a contribution receipt, against a real database and the
 * real routes and permission rules. Only the signed-in person, the mail
 * server and file storage are stand-ins. All people and organizations are
 * made up.
 *
 * Skipped by default. Run with:
 *   DATABASE_URL="postgresql://postgres@localhost:5546/<local test db>" \
 *   HOA_RUN_DB_INTEGRATION_TEST=1 npx vitest run src/lib/__tests__/receipt-privacy.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const state = vi.hoisted(() => ({ session: null as null | Record<string, unknown>, mails: [] as { to: string; subject: string; text: string; html?: string }[], signed: [] as string[], expires: [] as (number | undefined)[] }));
vi.mock("next-auth", async (original) => ({ ...(await original<object>()), getServerSession: async () => state.session }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
vi.mock("@/lib/storage", async (original) => ({
  ...(await original<object>()),
  uploadBufferToSpaces: async () => undefined,
  getSignedObjectUrl: async (key: string, seconds?: number) => {
    state.signed.push(key);
    state.expires.push(seconds);
    return `https://files.example.test/${key}?signature=open-to-anyone`;
  },
}));
vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail: async (m: { to: string; subject: string; text: string; html?: string }) => (state.mails.push({ to: m.to, subject: m.subject, text: m.text, html: m.html }), {}) }) },
}));

describe.skipIf(!RUN)("receipt privacy", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let prisma: any;
  const stamp = `${Date.now()}`;
  const ids = { orgs: [] as string[], users: [] as string[] };
  type Person = { userId: string | null; memberId: string; email: string };
  type Org = { id: string; admin: string; dana: Person; erin: Person; paper: Person };
  let a: Org;
  let b: Org;

  async function person(organizationId: string, name: string, options: { account?: boolean; householdId?: string } = {}): Promise<Person> {
    const email = `${name}-${organizationId.slice(-5)}-${stamp}@example.test`.toLowerCase();
    let userId: string | null = null;
    if (options.account !== false) {
      userId = (await prisma.user.create({ data: { email, passwordHash: "x" } })).id as string;
      ids.users.push(userId);
      await prisma.organizationMembership.create({ data: { userId, organizationId, role: "MEMBER", status: "active" } });
    }
    const member = await prisma.orgMember.create({
      data: { organizationId, userId, firstName: name, lastName: "Fictional", email, householdId: options.householdId },
    });
    return { userId, memberId: member.id, email };
  }

  async function makeOrg(label: string): Promise<Org> {
    const org = await prisma.organization.create({
      data: { slug: `receipt-privacy-${label}-${stamp}`, name: `Receipt Privacy ${label}`, primaryVertical: "COMMUNITY", billingExempt: true },
    });
    ids.orgs.push(org.id);
    const admin = await prisma.user.create({ data: { email: `admin-${label}-${stamp}@example.test`, passwordHash: "x" } });
    ids.users.push(admin.id);
    await prisma.organizationMembership.create({ data: { userId: admin.id, organizationId: org.id, role: "ORG_ADMIN", status: "active" } });
    const household = await prisma.household.create({ data: { organizationId: org.id, name: `Fictional ${label}` } });
    return {
      id: org.id,
      admin: admin.id,
      dana: await person(org.id, "Dana", { householdId: household.id }),
      erin: await person(org.id, "Erin", { householdId: household.id }),
      paper: await person(org.id, "Paper", { account: false }),
    };
  }

  const gift = (organizationId: string, memberId: string | null, amount: number, extra: Record<string, unknown> = {}) =>
    prisma.contribution.create({
      data: { organizationId, memberId, amount, contributionDate: new Date("2026-03-01T00:00:00Z"), paymentMethod: "CHECK", ...extra },
    });

  const asStaff = (org: Org, role = "ORG_ADMIN") => {
    state.session = { userId: org.admin, userEmail: "admin@example.test", organizationId: org.id, role };
  };
  const asMember = (who: Person, org: Org) => {
    state.session = { userId: who.userId, userEmail: who.email, organizationId: org.id, role: "MEMBER" };
  };
  const post = (path: string, body: unknown) =>
    new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  async function issue(org: Org, body: Record<string, unknown>) {
    const { POST } = await import("@/app/api/receipts/route");
    asStaff(org);
    return POST(post("/api/receipts", body));
  }
  async function queue(body: Record<string, unknown>) {
    const { POST } = await import("@/app/api/reminders/route");
    return POST(post("/api/reminders", { reminderType: "CONTRIBUTION_RECEIPT", ...body }));
  }
  const send = async () => (await import("@/lib/reminders")).processPendingReminderLogs(500);
  const open = async (receiptId: string) => {
    const { GET } = await import("@/app/api/member-portal/receipts/[receiptId]/download/route");
    return GET(new Request(`http://localhost/api/member-portal/receipts/${receiptId}/download`), { params: Promise.resolve({ receiptId }) });
  };
  const receiptOf = (contributionId: string) => prisma.contributionReceipt.findFirst({ where: { contributionId } });

  let danaReceipt: { id: string; receiptNumber: string };
  let erinReceipt: { id: string; receiptNumber: string };
  let otherOrgReceipt: { id: string; receiptNumber: string };

  beforeAll(async () => {
    process.env.ENABLE_EMAIL_SEND = "true";
    const { PrismaClient } = await import("@prisma/client");
    prisma = new PrismaClient();
    a = await makeOrg("A");
    b = await makeOrg("B");
    for (const [org, who, amount] of [[a, a.dana, 111.11], [a, a.erin, 222.22], [b, b.dana, 333.33]] as const) {
      const row = await gift(org.id, who.memberId, amount);
      const response = await issue(org, { contributionId: row.id });
      expect(response.status).toBe(201);
      const receipt = await receiptOf(row.id);
      if (org === b) otherOrgReceipt = receipt;
      else if (who === a.dana) danaReceipt = receipt;
      else erinReceipt = receipt; // the newest one in organization A
    }
  });

  beforeEach(async () => {
    await prisma.emailReminderLog.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    state.mails = [];
    state.signed = [];
    state.expires = [];
  });

  afterAll(async () => {
    await prisma?.emailReminderLog.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await prisma?.attachment.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await prisma?.contributionReceipt.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await prisma?.contributionAdjustment.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await prisma?.contribution.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await prisma?.auditEvent.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await prisma?.orgMember.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await prisma?.household.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await prisma?.organizationMembership.deleteMany({ where: { organizationId: { in: ids.orgs } } });
    await prisma?.organization.deleteMany({ where: { id: { in: ids.orgs } } });
    await prisma?.user.deleteMany({ where: { id: { in: ids.users } } });
    await prisma?.$disconnect();
  });

  describe("reminder job", () => {
    it("sends nobody's receipt when the reminder names no member", async () => {
      const log = await prisma.emailReminderLog.create({
        data: { organizationId: a.id, reminderType: "CONTRIBUTION_RECEIPT", recipientEmail: `stranger-${stamp}@example.test` },
      });
      await send();
      expect(state.mails).toEqual([]);
      expect(state.signed).toEqual([]);
      expect((await prisma.emailReminderLog.findUnique({ where: { id: log.id } })).status).toBe("SKIPPED");
    });

    it("sends nothing to an address that is not the member's own", async () => {
      await prisma.emailReminderLog.create({
        data: { organizationId: a.id, memberId: a.dana.memberId, reminderType: "CONTRIBUTION_RECEIPT", recipientEmail: a.erin.email },
      });
      await send();
      expect(state.mails).toEqual([]);
    });

    it("sends nothing for a member of another organization", async () => {
      await prisma.emailReminderLog.create({
        data: { organizationId: a.id, memberId: b.dana.memberId, reminderType: "CONTRIBUTION_RECEIPT" },
      });
      await send();
      expect(state.mails).toEqual([]);
    });

    it("sends the member their own receipt, with a link that needs sign-in", async () => {
      await prisma.emailReminderLog.create({
        data: { organizationId: a.id, memberId: a.dana.memberId, reminderType: "CONTRIBUTION_RECEIPT", recipientEmail: a.dana.email.toUpperCase() },
      });
      await send();
      expect(state.mails).toHaveLength(1);
      expect(state.mails[0].to).toBe(a.dana.email);
      expect(state.mails[0].text).toContain(danaReceipt.receiptNumber);
      expect(state.mails[0].text).toContain("Dana Fictional");
      expect(state.mails[0].text).toContain("Receipt Privacy A");
      // The amount is on the receipt, behind the sign-in, not in the e-mail.
      expect(JSON.stringify(state.mails[0])).not.toContain("111.11");
      expect(state.mails[0].subject).toBe("Your receipt from Receipt Privacy A");
      expect(state.mails[0].text).toContain(`/api/member-portal/receipts/${danaReceipt.id}/download`);
      expect(state.mails[0].text).not.toContain(erinReceipt.receiptNumber);
      expect(state.mails[0].text).not.toContain("signature");
    });

    it("says nothing about a receipt that does not exist", async () => {
      await prisma.emailReminderLog.create({ data: { organizationId: a.id, memberId: a.paper.memberId, reminderType: "CONTRIBUTION_RECEIPT" } });
      await send();
      expect(state.mails).toEqual([]);
    });

    it("stops once a gift is credited to someone else or voided", async () => {
      const row = await gift(a.id, a.paper.memberId, 44);
      await issue(a, { contributionId: row.id });
      state.mails = [];
      await prisma.contribution.update({ where: { id: row.id }, data: { memberId: a.erin.memberId } });
      await prisma.emailReminderLog.create({ data: { organizationId: a.id, memberId: a.paper.memberId, reminderType: "CONTRIBUTION_RECEIPT" } });
      await send();
      await prisma.contribution.update({ where: { id: row.id }, data: { memberId: a.paper.memberId, voidedAt: new Date() } });
      await prisma.emailReminderLog.create({ data: { organizationId: a.id, memberId: a.paper.memberId, reminderType: "CONTRIBUTION_RECEIPT" } });
      await send();
      expect(state.mails).toEqual([]);
    });

    it("stops once staff credit the gift to someone who is not a member", async () => {
      const row = await gift(a.id, a.dana.memberId, 45);
      await prisma.contribution.update({ where: { id: row.id }, data: { contributorUserId: a.dana.userId } });
      await issue(a, { contributionId: row.id });
      let receipt = await prisma.contributionReceipt.findFirstOrThrow({ where: { contributionId: row.id } });
      const { findOwnReceipt } = await import("@/lib/receipt-access");
      expect((await findOwnReceipt(a.id, a.dana.memberId, receipt.id))?.id).toBe(receipt.id);
      const { setGivingSettings } = await import("@/lib/giving/module");
      await setGivingSettings({ organizationId: a.id, contributionsEnabled: true, actorUserId: a.dana.userId! });
      const { adjustContribution } = await import("@/lib/giving/refunds");
      const move = (newMemberId: string | null) =>
        adjustContribution({ organizationId: a.id, contributionId: row.id, kind: "ATTRIBUTION_CORRECTION", newMemberId, newContributorName: "John Fictional", reason: "wrong person", actorUserId: a.dana.userId! });
      await move(null);
      expect(await prisma.contribution.findUnique({ where: { id: row.id } })).toMatchObject({ memberId: null, contributorUserId: null });
      expect(await findOwnReceipt(a.id, a.dana.memberId, receipt.id)).toBeNull();
      await prisma.contributionReceipt.delete({ where: { id: receipt.id } });
      expect((await issue(a, { contributionId: row.id, memberId: a.dana.memberId })).status).toBe(409);
      await prisma.contributionReceipt.create({ data: { organizationId: a.id, contributionId: row.id, memberId: a.dana.memberId, receiptNumber: receipt.receiptNumber } });
      receipt = await prisma.contributionReceipt.findFirstOrThrow({ where: { contributionId: row.id } });
      await move(a.erin.memberId); // to a member with an account
      const trail = await prisma.contributionAdjustment.findFirstOrThrow({ where: { contributionId: row.id }, orderBy: { createdAt: "asc" } });
      expect([trail.before.contributorUserId, trail.after.contributorUserId]).toEqual([a.dana.userId, null]);
      expect(await findOwnReceipt(a.id, a.dana.memberId, receipt.id)).toBeNull();
      expect(await findOwnReceipt(a.id, a.erin.memberId, receipt.id)).toBeNull(); // this one still names Dana
      await prisma.contributionReceipt.delete({ where: { id: receipt.id } });
      await prisma.contribution.update({ where: { id: row.id }, data: { voidedAt: new Date() } });
    });

    it("leaves other reminders as they were", async () => {
      await prisma.emailReminderLog.create({
        data: { organizationId: a.id, reminderType: "DUES_UPCOMING", recipientEmail: `someone-${stamp}@example.test`, bodyPreview: "Dues are due soon." },
      });
      await send();
      expect(state.mails).toMatchObject([{ to: `someone-${stamp}@example.test`, text: "Dues are due soon." }]);
    });
  });

  describe("queueing a receipt through the API", () => {
    it.each([
      ["no member", () => ({ recipientEmail: `stranger-${stamp}@example.test` }), 400],
      ["someone else's address", () => ({ memberId: a.dana.memberId, recipientEmail: a.erin.email }), 400],
      ["a member of another organization", () => ({ memberId: b.dana.memberId }), 404],
      ["a member without a receipt", () => ({ memberId: a.paper.memberId }), 400],
      ["a status that pretends it was sent", () => ({ memberId: a.dana.memberId, status: "SENT" }), 400],
    ])("refuses %s", async (_label, body, status) => {
      asStaff(a);
      expect((await queue(body())).status).toBe(status);
      expect(await prisma.emailReminderLog.count({ where: { organizationId: a.id } })).toBe(0);
    });

    it("needs the right to issue receipts as well as to send reminders", async () => {
      await prisma.orgRolePermissionSet.create({ data: { organizationId: a.id, role: "FINANCE", permissions: ["reminders:send", "reminders:read"] } });
      asStaff(a, "FINANCE");
      expect((await queue({ memberId: a.dana.memberId })).status).toBe(403);
      await prisma.orgRolePermissionSet.deleteMany({ where: { organizationId: a.id } });
      expect((await queue({ memberId: a.dana.memberId })).status).toBe(201);
    });

    it("accepts a member's own receipt", async () => {
      asStaff(a);
      expect((await queue({ memberId: a.dana.memberId })).status).toBe(201);
    });

    it("lists reminders without the members' full records", async () => {
      asStaff(a);
      await queue({ memberId: a.dana.memberId });
      const { GET } = await import("@/app/api/reminders/route");
      const { data } = await (await GET()).json();
      expect(Object.keys(data[0].member).sort()).toEqual(["email", "firstName", "id", "lastName"]);
    });
  });

  describe("issuing a receipt", () => {
    it("is refused for a member who did not give", async () => {
      const row = await gift(a.id, a.dana.memberId, 55);
      expect((await issue(a, { contributionId: row.id, memberId: a.erin.memberId })).status).toBe(409);
      expect(await receiptOf(row.id)).toBeNull();
      expect(state.mails).toEqual([]);
    });

    it("is refused for a guest's or another account's gift that has not been matched", async () => {
      const guest = await gift(a.id, null, 56, { guestEmail: `guest-${stamp}@example.test` });
      const account = await gift(a.id, null, 57, { contributorUserId: a.erin.userId });
      for (const row of [guest, account]) {
        expect((await issue(a, { contributionId: row.id, memberId: a.dana.memberId })).status).toBe(409);
      }
      expect((await issue(a, { contributionId: account.id, memberId: a.erin.memberId })).status).toBe(201);
    });

    it("is refused for a gift recorded under a name only, until it is credited", async () => {
      for (const contributorName of ["John Stranger", null]) {
        const row = await gift(a.id, null, 65, { contributorName });
        for (const member of [a.dana, a.paper]) {
          expect((await issue(a, { contributionId: row.id, memberId: member.memberId })).status).toBe(409);
        }
        expect(await receiptOf(row.id)).toBeNull();
      }
      expect(state.mails).toEqual([]);
      // A receipt issued that way before this check stays closed too.
      const row = await gift(a.id, null, 66, { contributorName: "John Stranger" });
      const old = await prisma.contributionReceipt.create({ data: { organizationId: a.id, contributionId: row.id, memberId: a.dana.memberId, receiptNumber: `OLD-${stamp}` } });
      const { findOwnReceipt } = await import("@/lib/receipt-access");
      expect(await findOwnReceipt(a.id, a.dana.memberId, old.id)).toBeNull();
      await prisma.contribution.update({ where: { id: row.id }, data: { memberId: a.dana.memberId } });
      expect((await findOwnReceipt(a.id, a.dana.memberId, old.id))?.id).toBe(old.id);
      await prisma.contributionReceipt.delete({ where: { id: old.id } });
    });

    it("says so when the receipt on file names someone else or was voided", async () => {
      const row = await gift(a.id, a.dana.memberId, 67);
      await issue(a, { contributionId: row.id });
      state.mails = [];
      expect((await issue(a, { contributionId: row.id })).status).toBe(200);
      await prisma.contribution.update({ where: { id: row.id }, data: { memberId: a.erin.memberId } });
      expect((await issue(a, { contributionId: row.id })).status).toBe(409);
      await prisma.contribution.update({ where: { id: row.id }, data: { memberId: a.dana.memberId } });
      await prisma.contributionReceipt.updateMany({ where: { contributionId: row.id }, data: { voidedAt: new Date() } });
      expect((await issue(a, { contributionId: row.id })).status).toBe(409);
      expect(state.mails).toEqual([]);
      await prisma.contributionReceipt.deleteMany({ where: { contributionId: row.id } });
    });

    it("ignores a file chosen by the caller", async () => {
      const row = await gift(a.id, a.dana.memberId, 58);
      await issue(a, { contributionId: row.id, metadata: { fileKey: `receipts/${b.id}/secret.pdf`, note: "kept" } });
      const { metadata } = await receiptOf(row.id);
      expect(metadata.fileKey).toContain(`receipts/${a.id}/`);
      expect(metadata.note).toBe("kept");
      await prisma.contributionReceipt.deleteMany({ where: { contributionId: row.id } });
    });

    it("never reaches another organization's gifts", async () => {
      const row = await gift(b.id, b.dana.memberId, 59);
      expect((await issue(a, { contributionId: row.id })).status).toBe(404);
    });

    it("works without a member, as the screen sends it, and e-mails nobody", async () => {
      const row = await gift(a.id, null, 60, { contributorName: "Walk-in" });
      expect((await issue(a, { contributionId: row.id, memberId: null })).status).toBe(201);
      expect(state.mails).toEqual([]);
    });

    it("gives a member without an account the details and no link", async () => {
      const row = await gift(a.id, a.paper.memberId, 61);
      await issue(a, { contributionId: row.id });
      expect(state.mails).toHaveLength(1);
      expect(state.mails[0].to).toBe(a.paper.email);
      expect(state.mails[0].text).not.toMatch(/https?:/);
      expect(state.mails[0].text).toContain("$61.00");
    });

    it("sends no dead link to a member whose sign-in has been suspended", async () => {
      const row = await gift(a.id, a.erin.memberId, 62);
      const membership = await prisma.organizationMembership.findFirst({ where: { userId: a.erin.userId, organizationId: a.id } });
      await prisma.organizationMembership.update({ where: { id: membership.id }, data: { status: "suspended" } });
      await issue(a, { contributionId: row.id });
      await prisma.organizationMembership.update({ where: { id: membership.id }, data: { status: "active" } });
      expect(state.mails).toHaveLength(1);
      expect(state.mails[0].to).toBe(a.erin.email);
      expect(state.mails[0].text).not.toMatch(/https?:/);
      await prisma.contributionReceipt.deleteMany({ where: { contributionId: row.id } });
    });
  });

  describe("the link in the e-mail", () => {
    it("opens for the member it belongs to", async () => {
      asMember(a.dana, a);
      const response = await open(danaReceipt.id);
      expect(response.status).toBe(302);
      expect(state.signed).toHaveLength(1);
      expect(state.signed[0]).toContain(`receipts/${a.id}/`);
    });

    it("asks a signed-out visitor to sign in", async () => {
      state.session = null;
      const response = await open(danaReceipt.id);
      expect(response.headers.get("location")).toBe("/login");
      expect(state.signed).toEqual([]);
    });

    it("gives the same answer for someone else's receipt and for none at all", async () => {
      const answers: string[] = [];
      for (const [who, org, id] of [
        [a.erin, a, danaReceipt.id], // same household, same organization
        [a.dana, a, erinReceipt.id],
        [a.dana, a, otherOrgReceipt.id],
        [b.dana, b, danaReceipt.id],
        [a.dana, a, "does-not-exist"],
      ] as const) {
        asMember(who, org);
        const response = await open(id);
        answers.push(`${response.status} ${await response.text()}`);
      }
      state.session = { userId: a.admin, organizationId: a.id, role: "ORG_ADMIN" };
      const admin = await open(danaReceipt.id);
      answers.push(`${admin.status} ${await admin.text()}`);
      expect(new Set(answers).size).toBe(1);
      expect(answers[0]).toMatch(/^404/);
      expect(state.signed).toEqual([]);
    });

    it("answers made-up identifiers the same way", async () => {
      asMember(a.dana, a);
      for (const id of ["", " ", "%", "*", "../receipts", `${danaReceipt.id}'--`, danaReceipt.id.toUpperCase(), danaReceipt.receiptNumber, "x".repeat(5000)]) {
        expect((await open(id)).status).toBe(404);
      }
      expect(state.signed).toEqual([]);
    });

    it("hands out a file address that works for one minute and is not kept by browsers", async () => {
      asMember(a.dana, a);
      const response = await open(danaReceipt.id);
      expect(state.expires).toEqual([60]);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await prisma.auditEvent.count({ where: { organizationId: a.id, action: "receipt.downloaded", resourceId: danaReceipt.id, actorId: a.dana.userId } })).toBeGreaterThan(0);
    });

    it("stops for a suspended member and for a receipt pointing at another organization's file", async () => {
      asMember(a.dana, a);
      const membership = await prisma.organizationMembership.findFirst({ where: { userId: a.dana.userId, organizationId: a.id } });
      await prisma.organizationMembership.update({ where: { id: membership.id }, data: { status: "suspended" } });
      expect((await open(danaReceipt.id)).status).toBe(404);
      await prisma.organizationMembership.update({ where: { id: membership.id }, data: { status: "active" } });
      const { metadata } = await prisma.contributionReceipt.findUnique({ where: { id: danaReceipt.id } });
      await prisma.contributionReceipt.update({ where: { id: danaReceipt.id }, data: { metadata: { fileKey: `receipts/${b.id}/x.pdf` } } });
      expect((await open(danaReceipt.id)).status).toBe(404);
      await prisma.contributionReceipt.update({ where: { id: danaReceipt.id }, data: { metadata } });
      expect(state.signed).toEqual([]);
    });
  });

  describe("receipts shown with a contribution", () => {
    it("need the right to read receipts, and never include the file's place", async () => {
      const { contributionId } = await prisma.contributionReceipt.findUnique({ where: { id: danaReceipt.id } });
      const read = async () => {
        const { GET } = await import("@/app/api/contributions/[id]/route");
        const response = await GET(new Request("http://localhost/"), { params: Promise.resolve({ id: contributionId }) });
        expect(response.status).toBe(200);
        return (await response.json()).data.receipts;
      };
      asStaff(a, "FINANCE");
      const [receipt] = await read();
      expect(receipt.receiptNumber).toBe(danaReceipt.receiptNumber);
      expect(receipt).not.toHaveProperty("metadata");
      await prisma.orgRolePermissionSet.create({ data: { organizationId: a.id, role: "FINANCE", permissions: ["contributions:read"] } });
      expect(await read()).toEqual([]);
      await prisma.orgRolePermissionSet.deleteMany({ where: { organizationId: a.id } });
    });
  });

  describe("the staff list", () => {
    it("is closed to members and limited to one organization", async () => {
      const { GET } = await import("@/app/api/receipts/route");
      asMember(a.dana, a);
      expect((await GET()).status).toBe(403);
      asStaff(a, "READ_ONLY");
      const { data } = await (await GET()).json();
      expect(data.every((row: { organizationId: string }) => row.organizationId === a.id)).toBe(true);
      expect(Object.keys(data[0].contribution)).not.toContain("guestEmail");
    });
  });

  describe("the receipt file through the staff attachments route", () => {
    const file = async () => prisma.attachment.findFirstOrThrow({ where: { organizationId: a.id, entityType: "RECEIPT", entityId: danaReceipt.id } });
    const download = async (id: string) => {
      const { GET } = await import("@/app/api/attachments/[id]/download/route");
      return GET(new Request(`http://localhost/api/attachments/${id}/download`), { params: Promise.resolve({ id }) });
    };
    const list = async (entityId: string) => {
      const { GET } = await import("@/app/api/attachments/route");
      return GET(new Request(`http://localhost/api/attachments?entityType=RECEIPT&entityId=${entityId}`));
    };

    it("is closed to members, the receipt's owner included, and to other organizations", async () => {
      const { id } = await file();
      for (const who of [a.dana, a.erin]) {
        asMember(who, a);
        expect((await download(id)).status).toBe(403);
        expect((await list(danaReceipt.id)).status).toBe(403);
      }
      asStaff(b);
      expect((await download(id)).status).toBe(404);
      expect((await list(danaReceipt.id)).status).toBe(404);
      expect(state.signed).toEqual([]);
    });

    it.each(["ORG_ADMIN", "FINANCE"])("stays open to %s of the same organization", async (role) => {
      asStaff(a, role);
      expect((await download((await file()).id)).status).toBe(307);
      expect((await (await list(danaReceipt.id)).json()).data).toHaveLength(1);
      expect(state.signed).toHaveLength(1);
    });
  });

  describe("who may issue and queue", () => {
    it.each(["STAFF", "READ_ONLY", "MEMBER"])("refuses the role %s", async (role) => {
      const row = await gift(a.id, a.dana.memberId, 63);
      const { POST } = await import("@/app/api/receipts/route");
      asStaff(a, role);
      expect((await POST(post("/api/receipts", { contributionId: row.id }))).status).toBe(403);
      expect((await queue({ memberId: a.dana.memberId })).status).toBe(403);
      expect(await receiptOf(row.id)).toBeNull();
      expect(state.mails).toEqual([]);
    });

    it("lets a financial officer issue one, which reaches the giver only", async () => {
      const row = await gift(a.id, a.dana.memberId, 64);
      const { POST } = await import("@/app/api/receipts/route");
      asStaff(a, "FINANCE");
      expect((await POST(post("/api/receipts", { contributionId: row.id }))).status).toBe(201);
      expect(state.mails.map((mail) => mail.to)).toEqual([a.dana.email]);
      await prisma.contributionReceipt.deleteMany({ where: { contributionId: row.id } });
    });
  });
});

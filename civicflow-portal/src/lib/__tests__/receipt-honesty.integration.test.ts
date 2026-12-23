import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A receipt says only what is true, against a real database: "sent" means an
 * e-mail left, a refund is on it, and a file that wasn't stored is an error.
 *
 *   DATABASE_URL="postgresql://…/<local test db>" HOA_RUN_DB_INTEGRATION_TEST=1 \
 *   npx vitest run src/lib/__tests__/receipt-honesty.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const fake = vi.hoisted(() => ({
  storage: "ok" as "ok" | "down",
  mail: "sent" as "sent" | "off" | "fails",
  files: [] as Buffer[],
  mails: [] as Record<string, unknown>[],
  hold: null as null | Promise<void>,
}));
vi.mock("@/lib/storage", () => ({
  buildSafeObjectKey: (prefix: string, name: string) => `${prefix}/${name}`,
  uploadBufferToSpaces: async ({ buffer }: { buffer: Buffer }) => {
    await fake.hold;
    if (fake.storage === "down") throw new Error("storage is down");
    fake.files.push(buffer);
  },
}));
vi.mock("@/lib/mail", async (original) => ({
  ...(await original<object>()),
  sendReceiptEmail: async (params: Record<string, unknown>) => {
    if (fake.mail === "fails") throw new Error("mail server refused");
    if (fake.mail === "off") return { sent: false, skipped: true, reason: "off" };
    fake.mails.push(params);
    return { sent: true, skipped: false };
  },
}));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
const signedIn = vi.hoisted(() => ({ organizationId: "", userId: "" }));
vi.mock("@/lib/auth-guards", async (original) => ({
  ...(await original<object>()),
  requirePermission: async () => ({ organizationId: signedIn.organizationId, session: { userId: signedIn.userId, userEmail: "staff@example.test" }, can: () => true, role: "ORG_ADMIN" }),
}));

function pdfText(file: Buffer): string {
  let text = "";
  for (const match of file.toString("latin1").matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    try {
      const content = inflateSync(Buffer.from(match[1], "latin1")).toString("latin1");
      for (const shown of content.matchAll(/<([0-9A-Fa-f]+)> Tj/g)) text += `${Buffer.from(shown[1], "hex").toString("latin1")}\n`;
    } catch {
      // Not a compressed text stream.
    }
  }
  return text;
}

/** Asks several times at once, and keeps the first one waiting at the file storage until all the others have been answered: no luck with timing needed. */
async function atOnce<T>(asks: (() => Promise<T>)[]): Promise<T[]> {
  let release = () => {};
  fake.hold = new Promise<void>((resolve) => (release = resolve));
  let left = asks.length - 1;
  try {
    return await Promise.all(asks.map(async (ask) => {
      const answer = await ask();
      if (--left <= 0) release();
      return answer;
    }));
  } finally {
    release();
    fake.hold = null;
  }
}

describe.skipIf(!RUN)("honest receipts — real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let route: typeof import("@/app/api/receipts/route");
  const tag = `rho${Date.now().toString(36)}`;
  let member: string;

  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    ({ prisma } = await import("@/lib/prisma"));
    route = await import("@/app/api/receipts/route");
    signedIn.organizationId = (await prisma.organization.create({ data: { slug: tag, name: "Fictional Club", primaryVertical: "COMMUNITY", billingExempt: true } })).id;
    signedIn.userId = (await prisma.user.create({ data: { email: `${tag}@example.test`, passwordHash: "x" } })).id;
    member = (await prisma.orgMember.create({ data: { organizationId: signedIn.organizationId, firstName: "Ann", lastName: "Example", email: "ann@example.test" } })).id;
  });
  beforeEach(() => Object.assign(fake, { storage: "ok", mail: "sent", files: [], mails: [] }));
  afterAll(() => prisma?.$disconnect());

  const gift = async (amount: number, over: object = {}) =>
    (await prisma.contribution.create({ data: { organizationId: signedIn.organizationId, memberId: member, amount, contributionDate: new Date(), paymentMethod: "CASH", ...over } })).id;
  const issue = async (contributionId: string, more: object = {}) => {
    const response = await route.POST(new Request("http://localhost/api/receipts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ contributionId, ...more }) }));
    return { status: response.status, body: await response.json() };
  };
  const onFile = (contributionId: string) => prisma.contributionReceipt.findFirstOrThrow({ where: { contributionId } });

  it("is marked as sent only when an e-mail left", async () => {
    const sent = await issue(await gift(10));
    expect(sent.body.data).toMatchObject({ deliveryStatus: "SENT", deliveredAt: expect.any(String) });

    fake.mail = "off";
    const off = await issue(await gift(11), { deliveryStatus: "SENT" });
    expect(off).toMatchObject({ status: 201, body: { data: { deliveryStatus: "NOT_SENT", deliveredAt: null } } });

    fake.mail = "sent";
    const nobody = await issue(await gift(12, { memberId: null }));
    expect(nobody.body.data).toMatchObject({ deliveryStatus: "NOT_SENT", deliveredAt: null });
  });

  it("keeps the receipt, marked as failed, when the e-mail fails", async () => {
    fake.mail = "fails";
    const id = await gift(13);
    expect(await issue(id)).toMatchObject({ status: 201, body: { ok: true, data: { deliveryStatus: "FAILED", deliveredAt: null } } });
    expect(fake.files).toHaveLength(1);
    expect(await onFile(id)).toMatchObject({ errorMessage: "The e-mail could not be sent." });
  });

  it("reports a storage failure each time, and finishes the receipt once storage is back", async () => {
    const id = await gift(14);
    fake.storage = "down";
    expect(await issue(id)).toMatchObject({ status: 502, body: { ok: false } });
    expect(await issue(id)).toMatchObject({ status: 502, body: { ok: false } });
    expect(fake.mails).toEqual([]);

    fake.storage = "ok";
    const both = await atOnce([() => issue(id), () => issue(id)]);
    expect(both.map((result) => result.status).sort()).toEqual([201, 409]);
    expect([fake.files.length, fake.mails.length]).toEqual([1, 1]);
    expect(await prisma.contributionReceipt.count({ where: { contributionId: id } })).toBe(1);
    expect(await onFile(id)).toMatchObject({ deliveryStatus: "SENT", errorMessage: null });
    expect(await issue(id)).toMatchObject({ status: 200, body: { existing: true } });
  });

  it("shows a refund or a lost dispute on the file, in the e-mail and in the list", async () => {
    await issue(await gift(80, { refundedAmount: 30 }));
    const text = pdfText(fake.files[0]);
    for (const shown of ["$80.00", "Refunded", "$30.00", "Amount Remaining", "$50.00"]) expect(text).toContain(shown);
    expect(fake.mails[0].amount).toBe("$80.00 ($30.00 refunded)");

    await issue(await gift(20, { providerDisputeStatus: "lost" }));
    expect(pdfText(fake.files[1])).toContain("Lost: the bank took the payment back");
    await issue(await gift(21));
    expect(pdfText(fake.files[2])).not.toContain("Remaining");

    const page = JSON.stringify(await (await import("@/app/receipts/page")).default(), (key, value) => (["type", "_owner", "_store"].includes(key) && typeof value !== "string" ? undefined : value));
    expect(page).toContain('"gift":{"amount":"80","refundedAmount":30');
  });

  it("doesn't log a queued receipt as sent while e-mail is switched off", async () => {
    await issue(await gift(15));
    fake.mail = "off";
    const log = await prisma.emailReminderLog.create({ data: { organizationId: signedIn.organizationId, memberId: member, reminderType: "CONTRIBUTION_RECEIPT", status: "QUEUED" } });
    const reminders = await import("@/lib/reminders");
    await reminders.processPendingReminderLogs();
    expect(await prisma.emailReminderLog.findUniqueOrThrow({ where: { id: log.id } })).toMatchObject({ status: "SKIPPED", sentAt: null });
  });
});

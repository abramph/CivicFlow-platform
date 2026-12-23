import { inflateSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Contribution statements after refunds, against a real database; the text is
 * read back out of the PDF.
 *
 *   DATABASE_URL="postgresql://…/<local test db>" HOA_RUN_DB_INTEGRATION_TEST=1 \
 *   npx vitest run src/lib/__tests__/refunds-in-statements.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";
const YEAR = 2025;

const stored = vi.hoisted(() => ({ last: null as Buffer | null }));
vi.mock("@/lib/storage", () => ({
  buildSafeObjectKey: (prefix: string, name: string) => `${prefix}/${name}`,
  uploadBufferToSpaces: async ({ buffer }: { buffer: Uint8Array }) => void (stored.last = Buffer.from(buffer)),
}));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));
const signedIn = vi.hoisted(() => ({ organizationId: "", userId: "" }));
vi.mock("@/lib/auth-guards", async (original) => ({
  ...(await original<object>()),
  requirePermission: async () => ({ organizationId: signedIn.organizationId, session: { userId: signedIn.userId, userEmail: "staff@example.test" }, can: () => true, role: "ORG_ADMIN" }),
}));

function pdfText(): string {
  const raw = stored.last!.toString("latin1");
  let text = "";
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content: string;
    try {
      content = inflateSync(Buffer.from(match[1], "latin1")).toString("latin1");
    } catch {
      continue;
    }
    for (const shown of content.matchAll(/<([0-9A-Fa-f]+)> Tj/g)) text += `${Buffer.from(shown[1], "hex").toString("latin1").replace(/\s+/g, " ").trim()}\n`;
  }
  return text;
}

describe.skipIf(!RUN)("statements after refunds — real database", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  let lib: typeof import("@/lib/giving/statements");
  let route: typeof import("@/app/api/giving/statements/route");
  let org: string;
  let household: string;
  let n = 0;

  beforeAll(async () => {
    ({ prisma } = await import("@/lib/prisma"));
    lib = await import("@/lib/giving/statements");
    route = await import("@/app/api/giving/statements/route");
  });
  beforeEach(async () => {
    const tag = `ris${Date.now().toString(36)}${++n}`;
    org = (await prisma.organization.create({ data: { slug: tag, name: "Fictional Church", primaryVertical: "CHURCH", billingExempt: true } })).id;
    await prisma.orgSettings.create({ data: { organizationId: org, contributionsEnabled: true } });
    household = (await prisma.household.create({ data: { organizationId: org, name: "Example" } })).id;
    const user = await prisma.user.create({ data: { email: `${tag}@example.test`, passwordHash: "x" } });
    Object.assign(signedIn, { organizationId: org, userId: user.id });
  });
  afterAll(() => prisma?.$disconnect());

  const member = (firstName: string) =>
    prisma.orgMember.create({ data: { organizationId: org, firstName, lastName: "Example", householdId: household } });
  const gift = (memberId: string, amount: number, over: object = {}) =>
    prisma.contribution.create({
      data: { organizationId: org, memberId, amount, contributionDate: new Date(Date.UTC(YEAR, 5, 1)), paymentMethod: "CASH", statementEligible: true, ...over },
    });
  const issue = (memberId: string, reason?: string) =>
    lib.generateStatement({ organizationId: org, subject: { memberId }, subjectName: "Ann Example", year: YEAR, reason, generatedByUserId: signedIn.userId });
  const issueHousehold = (mode: "HOUSEHOLD_SHARED" | "HOUSEHOLD_STATEMENT_ONLY", reason?: string) =>
    prisma.orgSettings
      .update({ where: { organizationId: org }, data: { householdGivingEnabled: true, householdGivingPrivacyMode: mode } })
      .then(() => lib.generateHouseholdStatement({ organizationId: org, householdId: household, year: YEAR, reason, generatedByUserId: signedIn.userId }));
  const outdated = async () => (await lib.statementExceptions(org, YEAR)).filter((e) => e.kind === "refund_after_statement");

  it("states what is left of each gift and shows the refund", async () => {
    const ann = await member("Ann");
    await gift(ann.id, 100, { refundedAmount: 40, goodsServicesValue: 25 });
    await gift(ann.id, 77, { refundedAmount: 77 });
    await gift(ann.id, 88, { totalChargedAmount: 91, refundedAmount: 91 });
    await gift(ann.id, 66, { providerDisputeStatus: "lost" });
    const open = await gift(ann.id, 50);
    await prisma.contributionRefundEvent.create({ data: { organizationId: org, contributionId: open.id, providerRefundId: `re_open_${org}`, amountCents: 5000, status: "pending", source: "portal" } });

    const statement = await issue(ann.id);
    expect([Number(statement.totalAmount), statement.contributionCount]).toEqual([110, 2]);
    const text = pdfText();
    expect(text).toContain("General $60.00");
    expect(text).toContain("Gift of $100.00, of which $40.00 was refunded");
    expect(text).toContain("Amount received $60.00 · Goods/services $25.00 · Potential contribution component $35.00");
    expect(text).toContain("Total contributions reflected on statement: $110.00");
    for (const gone of ["77.00", "88.00", "66.00", "91.00"]) expect(text).not.toContain(gone);
  });

  it("never states a negative contribution component", async () => {
    const ann = await member("Ann");
    await gift(ann.id, 100, { refundedAmount: 90, goodsServicesValue: 25 });
    await issue(ann.id);
    expect(pdfText()).toContain("Potential contribution component $0.00");
  });

  it("issues nothing when everything was returned, and the bulk run goes on", async () => {
    const [ann, bea] = [await member("Ann"), await member("Bea")];
    await gift(ann.id, 100, { refundedAmount: 100 });
    await gift(bea.id, 30);
    await expect(issue(ann.id)).rejects.toMatchObject({ status: 404 });
    const response = await route.POST(new Request("http://localhost/api/giving/statements", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ year: YEAR, all: true }) }));
    expect(response.status).toBeLessThan(300);
    const issued = await prisma.contributionStatement.findMany({ where: { organizationId: org } });
    expect(issued.map((s) => [s.memberId, Number(s.totalAmount)])).toEqual([[bea.id, 30]]);
  });

  it("subtracts refunds in both household statements", async () => {
    const [ann, bea] = [await member("Ann"), await member("Bea")];
    await gift(ann.id, 100, { refundedAmount: 40 });
    await gift(bea.id, 20);
    const only = await issueHousehold("HOUSEHOLD_STATEMENT_ONLY");
    expect(Number(only.totalAmount)).toBe(80);
    expect(pdfText()).toContain("Ann Example: $60.00 (after refunds of $40.00)");
    await issueHousehold("HOUSEHOLD_SHARED", "Shared now");
    expect(pdfText()).toContain("Gift of $100.00, of which $40.00 was refunded");
    expect(pdfText()).toContain("Household statement total: $80.00");
  });

  it("leaves an issued statement as it is, names it as wrong, and lets a new version replace it", async () => {
    const [ann, bea] = [await member("Ann"), await member("Bea")];
    const given = await gift(ann.id, 100);
    await gift(bea.id, 10);
    const first = await issue(ann.id);
    await issue(bea.id);
    await issueHousehold("HOUSEHOLD_SHARED");
    expect(await outdated()).toEqual([]);

    await prisma.contribution.update({ where: { id: given.id }, data: { refundedAmount: 100 } });
    const [found] = await outdated();
    expect(found.count).toBe(2);
    expect(found.description).toContain("Ann Example v1, $100.00 instead of $0.00");
    expect(found.description).toContain("Example (household) v1, $110.00 instead of $10.00");
    expect(found.description).not.toContain("Bea");
    expect(Number((await prisma.contributionStatement.findUniqueOrThrow({ where: { id: first.id } })).totalAmount)).toBe(100);

    const second = await issue(ann.id, "Gift was refunded");
    expect([second.version, Number(second.totalAmount), second.contributionCount]).toEqual([2, 0, 0]);
    expect(pdfText()).toContain("Everything given in this period was returned.");
    expect((await outdated())[0].count).toBe(1); // only the household's is left
  });

  it("staff can replace a member's and a household's statement from the list", async () => {
    const ann = await member("Ann");
    const given = await gift(ann.id, 100);
    await issue(ann.id);
    await issueHousehold("HOUSEHOLD_SHARED");
    await prisma.contribution.update({ where: { id: given.id }, data: { refundedAmount: 40 } });

    const list = async () => (await (await route.GET(new Request(`http://localhost/api/giving/statements?year=${YEAR}`))).json()).data;
    const replace = (row: { memberId: string | null; householdId: string | null }, reason: string) =>
      route.POST(
        new Request("http://localhost/api/giving/statements", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ year: YEAR, ...(row.householdId ? { householdId: row.householdId } : { memberId: row.memberId }), reason }),
        })
      );
    const issued = (await list()).statements;
    expect(issued).toHaveLength(2);
    expect((await replace(issued[0], " ")).status).toBe(409);
    for (const row of issued) expect((await replace(row, "Refund after the statement")).status).toBe(201);

    const after = await list();
    expect(after.exceptions.filter((e: { kind: string }) => e.kind === "refund_after_statement")).toEqual([]);
    expect(after.statements.map((row: { version: number; status: string; total: number }) => [row.version, row.status, row.total]).sort()).toEqual([
      [1, "SUPERSEDED", 100],
      [1, "SUPERSEDED", 100],
      [2, "GENERATED", 60],
      [2, "GENERATED", 60],
    ]);
  });

  it("names a statement that subtracted a refund the bank then rejected", async () => {
    const ann = await member("Ann");
    const given = await gift(ann.id, 100, { refundedAmount: 40 });
    await issue(ann.id);
    await prisma.contributionRefundEvent.create({ data: { organizationId: org, contributionId: given.id, providerRefundId: `re_failed_${org}`, amountCents: 4000, status: "failed", source: "portal" } });
    await prisma.contribution.update({ where: { id: given.id }, data: { refundedAmount: null } });
    expect((await outdated())[0].description).toContain("$60.00 instead of $100.00");
  });
});

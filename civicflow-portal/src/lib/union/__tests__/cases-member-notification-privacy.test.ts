import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Privacy regression tests for the member-facing case notifications
 * (assignUnionCase / transitionUnionCaseStatus -> notifyMemberSafely).
 * The case title, description, resolution summary and staff transition
 * notes are confidential case narrative and must never appear in the
 * e-mail subject, e-mail body or push body -- only generic text plus the
 * new status.
 */

const findFirstUnionCase = vi.fn();
const updateManyUnionCase = vi.fn();
const findUniqueOrThrowUnionCase = vi.fn();
const createStatusHistory = vi.fn();
const findFirstOrgMember = vi.fn();
const findManyMobileDeviceToken = vi.fn();
const sendEmail = vi.fn();
const sendOrganizationTokensPush = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: async (fn: (tx: unknown) => unknown) =>
      fn({
        unionCase: {
          findFirst: (...a: unknown[]) => findFirstUnionCase(...a),
          updateMany: (...a: unknown[]) => updateManyUnionCase(...a),
          findUniqueOrThrow: (...a: unknown[]) => findUniqueOrThrowUnionCase(...a),
        },
        unionCaseStatusHistory: { create: (...a: unknown[]) => createStatusHistory(...a) },
      }),
    orgMember: { findFirst: (...a: unknown[]) => findFirstOrgMember(...a) },
    mobileDeviceToken: { findMany: (...a: unknown[]) => findManyMobileDeviceToken(...a) },
  },
}));

vi.mock("@/lib/audit", () => ({ createAuditEvent: vi.fn() }));
vi.mock("@/lib/mail", () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a) }));
vi.mock("@/lib/notifications/send", () => ({ sendOrganizationTokensPush: (...a: unknown[]) => sendOrganizationTokensPush(...a) }));
vi.mock("@/lib/subscription-gate", () => ({ resolveOrganizationAccess: vi.fn() }));

const SENSITIVE_CASE = {
  id: "case-1",
  organizationId: "org-a",
  caseNumber: 12,
  memberOrgMemberId: "m1",
  title: "Harassment complaint against shift supervisor",
  description: "Detailed account naming J. Doe and the incident on the loading dock",
  resolutionSummary: "Confidential settlement terms",
};

const MEMBER = { userId: "user-1", email: "member@example.org", commsEmailEnabled: true, commsPushEnabled: true };

function outboundText(): string {
  return JSON.stringify([...sendEmail.mock.calls, ...sendOrganizationTokensPush.mock.calls]);
}

function expectNoCaseNarrative(text: string) {
  expect(text).not.toContain("Harassment");
  expect(text).not.toContain("supervisor");
  expect(text).not.toContain("J. Doe");
  expect(text).not.toContain("loading dock");
  expect(text).not.toContain("settlement");
  expect(text).not.toContain("Internal note");
}

beforeEach(() => {
  vi.clearAllMocks();
  sendEmail.mockResolvedValue({ sent: true, skipped: false });
  sendOrganizationTokensPush.mockResolvedValue({ sent: 1, failed: 0 });
  findManyMobileDeviceToken.mockResolvedValue([{ token: "tok-1" }]);
  updateManyUnionCase.mockResolvedValue({ count: 1 });
});

describe("member case notifications never carry case narrative", () => {
  it("assignment e-mail and push contain no case title or description", async () => {
    findFirstOrgMember.mockResolvedValueOnce({ id: "rep-1" }); // assignee lookup
    findFirstUnionCase.mockResolvedValueOnce({ ...SENSITIVE_CASE, status: "NEW" });
    findUniqueOrThrowUnionCase.mockResolvedValueOnce({ ...SENSITIVE_CASE, status: "ASSIGNED" });
    findFirstOrgMember.mockResolvedValueOnce(MEMBER); // notification lookup

    const { assignUnionCase } = await import("../cases");
    await assignUnionCase({ organizationId: "org-a", caseId: "case-1", assignedToOrgMemberId: "rep-1", actorUserId: "u1" });

    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "member@example.org" }));
    expect(sendOrganizationTokensPush).toHaveBeenCalledTimes(1);
    expectNoCaseNarrative(outboundText());
  });

  it("status-change e-mail and push contain the new status but no title, description, resolution summary or staff notes", async () => {
    findFirstUnionCase.mockResolvedValueOnce({ ...SENSITIVE_CASE, status: "ACTIVE" });
    findUniqueOrThrowUnionCase.mockResolvedValueOnce({ ...SENSITIVE_CASE, status: "RESOLVED" });
    findFirstOrgMember.mockResolvedValueOnce(MEMBER);

    const { transitionUnionCaseStatus } = await import("../cases");
    await transitionUnionCaseStatus({
      organizationId: "org-a",
      caseId: "case-1",
      toStatus: "RESOLVED",
      actorUserId: "u1",
      notes: "Internal note: employer conceded",
      resolutionSummary: "Confidential settlement terms",
    });

    expect(sendEmail).toHaveBeenCalledTimes(1);
    const email = sendEmail.mock.calls[0][0] as { to: string; subject: string; text: string };
    expect(email.to).toBe("member@example.org");
    expect(email.text).toContain('"resolved"');
    expectNoCaseNarrative(outboundText());
  });

  it("looks the recipient up scoped to the case's organization and honours the e-mail opt-out", async () => {
    findFirstUnionCase.mockResolvedValueOnce({ ...SENSITIVE_CASE, status: "ACTIVE" });
    findUniqueOrThrowUnionCase.mockResolvedValueOnce({ ...SENSITIVE_CASE, status: "PENDING" });
    findFirstOrgMember.mockResolvedValueOnce({ ...MEMBER, commsEmailEnabled: false, commsPushEnabled: false });

    const { transitionUnionCaseStatus } = await import("../cases");
    await transitionUnionCaseStatus({ organizationId: "org-a", caseId: "case-1", toStatus: "PENDING", actorUserId: "u1" });

    expect(findFirstOrgMember).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "m1", organizationId: "org-a" } }));
    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendOrganizationTokensPush).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const findManyParticipant = vi.fn();
const findFirstOrgMember = vi.fn();
const findFirstPtaHouseholdAdult = vi.fn();
const findManyMobileDeviceToken = vi.fn();
// The centralized notification-identity formatter resolves the org display
// name server-side (see notifications/identity.ts). These tests exercise the
// real send.ts→identity.ts path (only @/lib/push is mocked), so the org lookup
// must be stubbed.
const findUniqueOrganization = vi.fn();

const getUserOrgMemberships = vi.fn();
vi.mock("@/lib/org-context", () => ({ getUserOrgMemberships: (...args: unknown[]) => getUserOrgMemberships(...args) }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    conversationParticipant: {
      findMany: (...args: unknown[]) => findManyParticipant(...args),
    },
    orgMember: {
      findFirst: (...args: unknown[]) => findFirstOrgMember(...args),
    },
    ptaHouseholdAdult: {
      findFirst: (...args: unknown[]) => findFirstPtaHouseholdAdult(...args),
    },
    mobileDeviceToken: {
      findMany: (...args: unknown[]) => findManyMobileDeviceToken(...args),
    },
    organization: {
      findUnique: (...args: unknown[]) => findUniqueOrganization(...args),
    },
  },
}));

const sendEmail = vi.fn().mockResolvedValue({ sent: true, skipped: false });
vi.mock("@/lib/mail", () => ({ sendEmail: (...args: unknown[]) => sendEmail(...args) }));

const sendPushToMember = vi.fn();
const sendPushToTokens = vi.fn();
vi.mock("@/lib/push", () => ({
  sendPushToMember: (...args: unknown[]) => sendPushToMember(...args),
  sendPushToTokens: (...args: unknown[]) => sendPushToTokens(...args),
}));

// The DM sender name is resolved server-side (identity.ts) from the sender's
// user id + tenant membership. Stub just that resolver (keeping the rest of
// identity real for send.ts) so it doesn't consume the orgMember.findFirst
// mock the recipient lookups rely on.
const resolveDirectMessageSenderName = vi.fn();
vi.mock("@/lib/notifications/identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/notifications/identity")>();
  return { ...actual, resolveDirectMessageSenderName: (...args: unknown[]) => resolveDirectMessageSenderName(...args) };
});

import { notifyNewMessageParticipants } from "@/lib/messaging";
// The REAL portal deep-link validator (not mocked) — proves the emitted DM link
// survives server-side validation end-to-end.
import { validateDeepLink } from "@/lib/deep-links";

describe("notifyNewMessageParticipants", () => {
  beforeEach(() => {
    findManyParticipant.mockReset();
    getUserOrgMemberships.mockReset().mockResolvedValue([{ organizationId: "org-a" }]);
    findFirstOrgMember.mockReset();
    findFirstPtaHouseholdAdult.mockReset();
    findManyMobileDeviceToken.mockReset();
    findUniqueOrganization.mockReset().mockResolvedValue({ name: "Riverside PTA" });
    resolveDirectMessageSenderName.mockReset().mockResolvedValue("Officer Jane");
    sendEmail.mockClear();
    sendPushToMember.mockReset();
    sendPushToTokens.mockReset().mockResolvedValue({ sent: 0, failed: 0 });
  });

  it("sends push to a member recipient and skips the email fallback when push is delivered", async () => {
    findManyParticipant.mockResolvedValueOnce([
      { userId: "member-user-1", role: "MEMBER", user: { email: "member@example.com" } },
    ]);
    findFirstOrgMember.mockResolvedValueOnce({ id: "member-1", commsEmailEnabled: true });
    sendPushToMember.mockResolvedValueOnce({ sent: 1, failed: 0, skipped: false });

    await notifyNewMessageParticipants({
      conversationId: "conv-1",
      organizationId: "org-a",
      senderUserId: "officer-1",
      body: "Hello there",
    });

    const pushArgs = sendPushToMember.mock.calls[0][0] as { deepLink: string; title: string; subtitle: string };
    expect(pushArgs).toMatchObject({
      organizationId: "org-a",
      memberId: "member-1",
      // MEMBER-mobile conversation route (mobile allow-list), not the staff web
      // /messages/{id} path that made real DM taps get silently discarded.
      deepLink: "/conversation/conv-1",
      // Direct-message identity: sender name, then the server-resolved org.
      title: "Officer Jane · Riverside PTA",
      subtitle: "Message",
    });
    // Integration: the DM deep link the server emits survives the portal
    // deep-link validator (the mobile allow-list is asserted in
    // civicflow-mobile/src/lib/__tests__/deep-links.test.ts).
    expect(validateDeepLink(pushArgs.deepLink)).toBe("/conversation/conv-1");
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("writes nothing to someone who has left the organization since the conversation began", async () => {
    findManyParticipant.mockResolvedValueOnce([
      { userId: "removed-parent", role: "MEMBER", user: { email: "removed@example.com" } },
      { userId: "former-staff", role: "STAFF", user: { email: "former@example.com" } },
    ]);
    getUserOrgMemberships.mockResolvedValue([{ organizationId: "org-other" }]);

    await notifyNewMessageParticipants({ conversationId: "conv-1", organizationId: "org-a", senderUserId: "officer-1", body: "Private" });

    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendPushToMember).not.toHaveBeenCalled();
  });

  it("falls back to email when push isn't delivered and the member allows email", async () => {
    findManyParticipant.mockResolvedValueOnce([
      { userId: "member-user-1", role: "MEMBER", user: { email: "member@example.com" } },
    ]);
    findFirstOrgMember.mockResolvedValueOnce({ id: "member-1", commsEmailEnabled: true });
    sendPushToMember.mockResolvedValueOnce({ sent: 0, failed: 0, skipped: true, reason: "No linked mobile login" });

    await notifyNewMessageParticipants({
      conversationId: "conv-1",
      organizationId: "org-a",
      senderUserId: "officer-1",      body: "Hello there",
    });

    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "member@example.com" }));
  });

  it("does not email a member who opted out of email even when push fails", async () => {
    findManyParticipant.mockResolvedValueOnce([
      { userId: "member-user-1", role: "MEMBER", user: { email: "member@example.com" } },
    ]);
    findFirstOrgMember.mockResolvedValueOnce({ id: "member-1", commsEmailEnabled: false });
    sendPushToMember.mockResolvedValueOnce({ sent: 0, failed: 0, skipped: true, reason: "Member has opted out of push notifications" });

    await notifyNewMessageParticipants({
      conversationId: "conv-1",
      organizationId: "org-a",
      senderUserId: "officer-1",      body: "Hello there",
    });

    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("always emails a staff recipient — there's no push channel for staff", async () => {
    findManyParticipant.mockResolvedValueOnce([
      { userId: "officer-2", role: "STAFF", user: { email: "officer2@example.com" } },
    ]);

    await notifyNewMessageParticipants({
      conversationId: "conv-1",
      organizationId: "org-a",
      senderUserId: "member-user-1",      body: "Question about dues",
    });

    expect(sendPushToMember).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "officer2@example.com" }));
  });

  it("pushes directly to a pure PTA parent's own devices when they have no personal OrgMember", async () => {
    findManyParticipant.mockResolvedValueOnce([
      { userId: "parent-user-1", role: "MEMBER", user: { email: "parent@example.com" } },
    ]);
    findFirstOrgMember.mockResolvedValueOnce(null);
    findFirstPtaHouseholdAdult.mockResolvedValueOnce({ id: "adult-1" });
    findManyMobileDeviceToken.mockResolvedValueOnce([{ token: "ExponentPushToken[abc]" }]);
    sendPushToTokens.mockResolvedValueOnce({ sent: 1, failed: 0 });

    await notifyNewMessageParticipants({
      conversationId: "conv-1",
      organizationId: "org-a",
      senderUserId: "officer-1",      body: "Hello there",
    });

    expect(findFirstPtaHouseholdAdult).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ organizationId: "org-a", userId: "parent-user-1" }) })
    );
    expect(findManyMobileDeviceToken).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: "parent-user-1" } })
    );
    expect(sendPushToTokens).toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("falls back to email for a PTA parent when push delivery fails (no registered devices)", async () => {
    findManyParticipant.mockResolvedValueOnce([
      { userId: "parent-user-1", role: "MEMBER", user: { email: "parent@example.com" } },
    ]);
    findFirstOrgMember.mockResolvedValueOnce(null);
    findFirstPtaHouseholdAdult.mockResolvedValueOnce({ id: "adult-1" });
    findManyMobileDeviceToken.mockResolvedValueOnce([]);
    sendPushToTokens.mockResolvedValueOnce({ sent: 0, failed: 0 });

    await notifyNewMessageParticipants({
      conversationId: "conv-1",
      organizationId: "org-a",
      senderUserId: "officer-1",      body: "Hello there",
    });

    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "parent@example.com" }));
  });

  it("emails a MEMBER-role participant who is neither a conventional member nor a PTA household adult", async () => {
    findManyParticipant.mockResolvedValueOnce([
      { userId: "orphan-user-1", role: "MEMBER", user: { email: "orphan@example.com" } },
    ]);
    findFirstOrgMember.mockResolvedValueOnce(null);
    findFirstPtaHouseholdAdult.mockResolvedValueOnce(null);

    await notifyNewMessageParticipants({
      conversationId: "conv-1",
      organizationId: "org-a",
      senderUserId: "officer-1",      body: "Hello there",
    });

    expect(sendPushToTokens).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "orphan@example.com" }));
  });

  it("never notifies the sender themselves", async () => {
    findManyParticipant.mockResolvedValueOnce([]);

    await notifyNewMessageParticipants({
      conversationId: "conv-1",
      organizationId: "org-a",
      senderUserId: "officer-1",      body: "Hello",
    });

    expect(findManyParticipant).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ userId: { not: "officer-1" } }) })
    );
    expect(sendEmail).not.toHaveBeenCalled();
    expect(sendPushToMember).not.toHaveBeenCalled();
  });
});

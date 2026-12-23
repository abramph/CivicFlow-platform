import bcrypt from "bcryptjs";
import { inPasswordTurn } from "@/lib/one-at-a-time";
import { consumeMemberInvite } from "@/lib/member-invites";
import { INVITABLE_STATUSES, inviteRefusals } from "@/lib/member-standing";
import { prisma } from "@/lib/prisma";
import { recordSmsOptIn } from "@/lib/sms-consent";

export interface AcceptInviteSmsConsent {
  /** E.164 phone number, if the member entered one on the accept-invite form. */
  phone?: string | null;
  /** Whether they checked the SMS consent box — independent of just entering a phone. */
  optIn?: boolean;
  ip?: string;
}

/** Deliberately says no more: the reason is the organization's business. */
export const INVITE_NO_LONGER_VALID = "This invite is no longer valid. Please contact your organization.";

/** Rolls the transaction back, the claimed invitation included. */
class InviteRefusedError extends Error {}

/**
 * Consumes a member app invite: creates or links the User account, upserts
 * their MEMBER-role OrganizationMembership, and marks the invite accepted.
 * Shared by the mobile and web accept-invite routes — mobile additionally
 * signs a bearer token pair on top of this; web just redirects to /login.
 * `smsConsent` is optional and web-only today (requirement: capture SMS
 * opt-in at registration) — mobile's accept-invite route doesn't pass it.
 */
export async function acceptMemberInvite(
  token: string,
  password: string,
  smsConsent?: AcceptInviteSmsConsent
): Promise<
  | { ok: true; user: { id: string; email: string; displayName: string | null }; mobileTokenVersion: number }
  | { ok: false; error: string }
> {
  const result = await consumeMemberInvite(token);
  if (!result.ok) return { ok: false, error: result.error };
  const { organizationId, memberId, inviteId } = result;

  const member = await prisma.orgMember.findFirst({ where: { id: memberId, organizationId } });
  if (!member) return { ok: false, error: "This member record no longer exists." };
  if (member.userId) return { ok: false, error: "This member already has app login credentials." };
  if (!member.email) return { ok: false, error: "This member has no email on file to link an account to." };
  // The link was sent up to seven days ago; the membership may have ended since.
  if ((await inviteRefusals(organizationId, [member])).size > 0) return { ok: false, error: INVITE_NO_LONGER_VALID };

  const normalizedEmail = member.email.trim().toLowerCase();
  let user = await prisma.user.findUnique({ where: { email: normalizedEmail } });

  if (!user) {
    const passwordHash = await inPasswordTurn(() => bcrypt.hash(password, 12));
    user = await prisma.user.create({
      data: {
        email: normalizedEmail,
        displayName: `${member.firstName} ${member.lastName}`.trim(),
        passwordHash,
        emailVerified: true,
        mfaBackupCodes: [],
      },
    });
  } else {
    // An account with this email already exists — holding the invite token
    // (sent to the member's inbox) is not proof of controlling that account,
    // so require its real password before linking the member record to it.
    const storedHash = user.passwordHash;
    const passwordValid = await inPasswordTurn(() => bcrypt.compare(password, storedHash));
    if (!passwordValid) {
      return { ok: false, error: "An account with this email already exists. Enter that account's password to link it." };
    }
  }

  const userId = user.id;
  const linked = await prisma.$transaction(async (tx) => {
    // Everything is checked once more at the moment of linking, so neither a
    // second use of the link nor a termination in between can slip through.
    const claimed = await tx.memberInvite.updateMany({ where: { id: inviteId, acceptedAt: null }, data: { acceptedAt: new Date() } });
    if (claimed.count === 0) return false;
    // An account that lost its access here doesn't regain it through an invite.
    const suspended = await tx.organizationMembership.count({ where: { organizationId, userId, status: "suspended" } });
    const updated =
      suspended === 0
        ? await tx.orgMember.updateMany({
            where: { id: member.id, organizationId, userId: null, membershipStatus: { in: [...INVITABLE_STATUSES] } },
            data: { userId },
          })
        : { count: 0 };
    if (updated.count === 0) throw new InviteRefusedError();
    await tx.organizationMembership.upsert({
      where: { organizationId_userId: { organizationId, userId } },
      create: { organizationId, userId, role: "MEMBER" },
      update: {},
    });
    return true;
  }).catch((error) => {
    if (error instanceof InviteRefusedError) return false;
    throw error;
  });
  if (!linked) return { ok: false, error: INVITE_NO_LONGER_VALID };

  if (smsConsent?.phone) {
    if (smsConsent.optIn) {
      await recordSmsOptIn({
        organizationId,
        memberId: member.id,
        phone: smsConsent.phone,
        ip: smsConsent.ip ?? "unknown",
        method: "WEBSITE_REGISTRATION",
        actorUserId: user.id,
      });
    } else {
      // Phone entered but consent box left unchecked — save the number on
      // file without granting SMS consent; it can be used to opt in later.
      await prisma.orgMember.update({ where: { id: member.id }, data: { phone: smsConsent.phone } });
    }
  }

  return {
    ok: true,
    user: { id: user.id, email: user.email, displayName: user.displayName },
    mobileTokenVersion: user.mobileTokenVersion,
  };
}

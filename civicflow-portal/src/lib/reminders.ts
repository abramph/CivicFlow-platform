import { currentEmailAddresses } from "@/lib/household-recipients";
import { hasEnded } from "@/lib/member-standing";
import { prisma } from "@/lib/prisma";
import { sendReminderEmail } from "@/lib/mail";
import { createAuditEvent } from "@/lib/audit";
import { RECEIPT_REFUSALS, sendReceiptToOwner } from "@/lib/receipt-access";
import { resolveOrganizationAccess } from "@/lib/subscription-gate";

function buildReminderBody(log: {
  reminderType: string;
  subject: string | null;
  bodyPreview: string | null;
}) {
  return (
    log.bodyPreview ||
    `This is a Unestra reminder (${log.reminderType}). Please review your portal dashboard.`
  );
}

const REMINDER_REFUSALS = {
  missing_recipient: "No recipient email available",
  former_member: "No longer a current member",
  not_current_contact: "This address does not belong to a current adult of the household",
  opted_out: "Member opted out of email notifications",
};

/**
 * Who a queued reminder goes to, decided when it is sent. For a family: all of
 * its current adults, or the one of them who was named; never an address left
 * over from someone who was removed. An address staff typed for an ordinary
 * member is kept.
 */
async function reminderRecipients(log: {
  organizationId: string;
  recipientEmail: string | null;
  member: { id: string; email: string | null; membershipStatus: string; commsEmailEnabled: boolean } | null;
}): Promise<{ addresses: string[]; refusal: keyof typeof REMINDER_REFUSALS }> {
  const { member } = log;
  const requested = log.recipientEmail?.trim() || null;
  if (!member) return { addresses: requested ? [requested] : [], refusal: "missing_recipient" };
  if (hasEnded(member.membershipStatus)) return { addresses: [], refusal: "former_member" };
  if (!member.commsEmailEnabled) return { addresses: [], refusal: "opted_out" };

  const { households, addresses } = await currentEmailAddresses(log.organizationId, [member]);
  const current = addresses.get(member.id) ?? [];
  if (!households.has(member.id)) return { addresses: requested ? [requested] : current, refusal: "missing_recipient" };
  if (current.length === 0) return { addresses: [], refusal: "missing_recipient" };
  // The form fills in the shared record's address by itself, so that one means "the family".
  if (!requested || requested.toLowerCase() === member.email?.trim().toLowerCase()) return { addresses: current, refusal: "missing_recipient" };
  const named = current.filter((address) => address.toLowerCase() === requested.toLowerCase());
  return { addresses: named, refusal: "not_current_contact" };
}

export async function processPendingReminderLogs(
  limit = 50,
  options: { maxItemAgeHours?: number | null } = {}
) {
  // maxItemAgeHours: reminders queued longer ago than this are left queued
  // and never sent by this call. The scheduler always passes it, so starting
  // (or restarting) the job cannot deliver a backlog of old reminders; what
  // happens to those is a staff decision. Omitted = no age limit (the
  // behaviour before the scheduler existed).
  const cutoff =
    options.maxItemAgeHours != null
      ? new Date(Date.now() - options.maxItemAgeHours * 60 * 60 * 1000)
      : null;
  const pending = await prisma.emailReminderLog.findMany({
    where: { status: "QUEUED", ...(cutoff ? { createdAt: { gte: cutoff } } : {}) },
    include: { organization: true, member: true },
    orderBy: { createdAt: "asc" },
    take: limit,
  });

  for (const log of pending) {
    try {
      // LAUNCH-BLOCKER subscription gate: re-checked fresh on every call.
      // Marked FAILED immediately (not left QUEUED, not deleted) so this
      // job never retries it forever and so it's visible to staff via
      // GET /api/reminders — resending is then an explicit staff action
      // (re-creating the reminder via POST /api/reminders), never an
      // automatic backlog blast once the organization resubscribes.
      const access = await resolveOrganizationAccess(log.organizationId);
      if (!access.allowed) {
        await prisma.emailReminderLog.update({
          where: { id: log.id },
          data: { status: "FAILED", errorMessage: "Organization subscription is not active." },
        });
        await createAuditEvent({
          organizationId: log.organizationId,
          actorUserId: log.createdByUserId,
          action: "update",
          entityType: "reminder_log",
          entityId: log.id,
          metadata: { status: "FAILED", reason: "organization_subscription_required" },
        });
        continue;
      }

      const { addresses, refusal } = await reminderRecipients(log);
      if (addresses.length === 0) {
        await prisma.emailReminderLog.update({
          where: { id: log.id },
          data: { status: "SKIPPED", errorMessage: REMINDER_REFUSALS[refusal] },
        });

        await createAuditEvent({
          organizationId: log.organizationId,
          actorUserId: log.createdByUserId,
          action: "update",
          entityType: "reminder_log",
          entityId: log.id,
          metadata: { status: "SKIPPED", reason: refusal },
        });
        continue;
      }

      if (log.reminderType === "CONTRIBUTION_RECEIPT") {
        // Re-checked here, not only when it was queued: the receipt must be
        // the member's own and go to the member's own address.
        const delivery = await sendReceiptToOwner({
          organizationId: log.organizationId,
          memberId: log.memberId,
          requestedEmail: log.recipientEmail,
          reminder: true,
        });
        if (!delivery.ok || !delivery.sent) {
          const [reason, errorMessage] = delivery.ok
            ? ["email_sending_off", "E-mail sending is switched off."]
            : [delivery.reason, RECEIPT_REFUSALS[delivery.reason]];
          await prisma.emailReminderLog.update({
            where: { id: log.id },
            data: { status: "SKIPPED", errorMessage },
          });
          await createAuditEvent({
            organizationId: log.organizationId,
            actorUserId: log.createdByUserId,
            action: "update",
            entityType: "reminder_log",
            entityId: log.id,
            metadata: { status: "SKIPPED", reason: `receipt_${reason}` },
          });
          continue;
        }
      } else {
        const results = await Promise.allSettled(
          addresses.map((to) =>
            sendReminderEmail({ to, reminderType: log.reminderType, subject: log.subject || undefined, body: buildReminderBody(log) })
          )
        );
        // Failed only when nobody was reached: trying again would repeat it for the others.
        const failure = results.find((result) => result.status === "rejected");
        if (failure && results.every((result) => result.status === "rejected")) throw failure.reason;
      }

      await prisma.emailReminderLog.update({
        where: { id: log.id },
        data: { status: "SENT", sentAt: new Date(), errorMessage: null },
      });

      await createAuditEvent({
        organizationId: log.organizationId,
        actorUserId: log.createdByUserId,
        action: "update",
        entityType: "reminder_log",
        entityId: log.id,
        metadata: { status: "SENT", reminderType: log.reminderType },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Reminder send failed";
      await prisma.emailReminderLog.update({
        where: { id: log.id },
        data: { status: "FAILED", errorMessage: message },
      });

      await createAuditEvent({
        organizationId: log.organizationId,
        actorUserId: log.createdByUserId,
        action: "update",
        entityType: "reminder_log",
        entityId: log.id,
        metadata: { status: "FAILED", error: message },
      });
    }
  }

  return { processed: pending.length };
}

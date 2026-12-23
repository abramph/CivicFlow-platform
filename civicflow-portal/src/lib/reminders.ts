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

      const recipient = log.recipientEmail || log.member?.email;
      if (!recipient) {
        await prisma.emailReminderLog.update({
          where: { id: log.id },
          data: { status: "SKIPPED", errorMessage: "No recipient email available" },
        });

        await createAuditEvent({
          organizationId: log.organizationId,
          actorUserId: log.createdByUserId,
          action: "update",
          entityType: "reminder_log",
          entityId: log.id,
          metadata: { status: "SKIPPED", reason: "missing_recipient" },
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
        await sendReminderEmail({
          to: recipient,
          reminderType: log.reminderType,
          subject: log.subject || undefined,
          body: buildReminderBody(log),
        });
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

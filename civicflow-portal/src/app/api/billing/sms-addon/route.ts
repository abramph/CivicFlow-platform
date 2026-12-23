import { requirePermission } from "@/lib/auth-guards";
import { withApiErrorHandling } from "@/lib/api-route";
import { createAuditEvent } from "@/lib/audit";
import { prisma } from "@/lib/prisma";
import { addSmsAddOnToSubscription, removeSmsAddOnFromSubscription } from "@/lib/stripe";
import { SMS_ADDON, SMS_OVERAGE_POLICY } from "@/lib/sms-pricing";
import { ValidationError } from "@/lib/validation";

export async function GET() {
  return withApiErrorHandling(async () => {
    const { organizationId } = await requirePermission("billing:read", "throw");
    const settings = await prisma.organizationSmsSettings.findUnique({ where: { organizationId } });

    // Deliberately no smsOverageRateCents here: under the owner-selected
    // hard-stop policy there is no customer-facing overage billing — the DB
    // column survives for compatibility/internal cost tooling only and must
    // not be presented to org admins as an active rate.
    return Response.json({
      ok: true,
      data: {
        smsAddOnActive: settings?.smsAddOnActive ?? false,
        smsMonthlyLimit: settings?.smsMonthlyLimit ?? 0,
        smsUsedThisPeriod: settings?.smsUsedThisPeriod ?? 0,
        smsBillingPeriodEnd: settings?.smsBillingPeriodEnd ?? null,
        monthlyPriceCents: SMS_ADDON.monthlyPriceCents,
        includedMessagesPerMonth: SMS_ADDON.includedMessagesPerMonth,
      },
    });
  });
}

export async function POST() {
  return withApiErrorHandling(async () => {
    const { session, organizationId } = await requirePermission("billing:manage", "throw");

    // Owner decision gate (docs/sms-overage-policy-options.md): the policy
    // is resolved to "hard_stop" (Option A), so this guard is currently
    // inert — it exists so that reverting SMS_OVERAGE_POLICY to "unresolved"
    // immediately re-closes activation everywhere, fail-safe.
    if (SMS_OVERAGE_POLICY === "unresolved") {
      throw new ValidationError("The SMS add-on is temporarily unavailable while its overage billing policy is finalized.");
    }

    // A subscription with a payment outstanding can't take on a new paid
    // add-on: the payment has to be settled first.
    const outstanding = await prisma.subscription.findFirst({
      where: { organizationId, status: { in: ["past_due", "unpaid"] } },
      select: { id: true },
    });
    if (outstanding) {
      throw new ValidationError("Your subscription has a payment outstanding. Update your payment method in the billing portal before adding the SMS add-on.");
    }
    const subscription = await prisma.subscription.findFirst({
      where: { organizationId, status: { in: ["active", "trialing"] } },
      orderBy: { updatedAt: "desc" },
    });

    if (!subscription?.stripeSubscriptionId) {
      throw new ValidationError("Subscribe to a paid plan before adding the SMS add-on.");
    }

    const existing = await prisma.organizationSmsSettings.findUnique({ where: { organizationId } });
    if (existing?.smsAddOnActive) {
      throw new ValidationError("The SMS add-on is already enabled.");
    }

    const { subscriptionItemId } = await addSmsAddOnToSubscription(subscription.stripeSubscriptionId);
    const now = new Date();

    await prisma.organizationSmsSettings.upsert({
      where: { organizationId },
      create: {
        organizationId,
        smsAddOnActive: true,
        smsMonthlyLimit: SMS_ADDON.includedMessagesPerMonth,
        smsOverageRateCents: SMS_ADDON.overageRateCents,
        smsBillingPeriodStart: subscription.currentPeriodStart ?? now,
        smsBillingPeriodEnd: subscription.currentPeriodEnd ?? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate())),
        stripeSmsSubscriptionItemId: subscriptionItemId,
      },
      update: {
        smsAddOnActive: true,
        smsMonthlyLimit: SMS_ADDON.includedMessagesPerMonth,
        stripeSmsSubscriptionItemId: subscriptionItemId,
      },
    });

    await createAuditEvent({
      organizationId,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
      action: "update",
      entityType: "organization_sms_settings",
      entityId: organizationId,
      metadata: { action: "enable_sms_addon" },
    });

    return Response.json({ ok: true });
  });
}

export async function DELETE() {
  return withApiErrorHandling(async () => {
    const { session, organizationId } = await requirePermission("billing:manage", "throw");

    const settings = await prisma.organizationSmsSettings.findUnique({ where: { organizationId } });
    if (!settings?.smsAddOnActive || !settings.stripeSmsSubscriptionItemId) {
      throw new ValidationError("The SMS add-on is not currently enabled.");
    }

    await removeSmsAddOnFromSubscription(settings.stripeSmsSubscriptionItemId);

    await prisma.organizationSmsSettings.update({
      where: { organizationId },
      data: { smsAddOnActive: false, stripeSmsSubscriptionItemId: null },
    });

    await createAuditEvent({
      organizationId,
      actorUserId: session.userId,
      actorEmail: session.userEmail,
      action: "update",
      entityType: "organization_sms_settings",
      entityId: organizationId,
      metadata: { action: "disable_sms_addon" },
    });

    return Response.json({ ok: true });
  });
}

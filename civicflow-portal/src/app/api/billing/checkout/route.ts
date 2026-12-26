import { requirePermission } from "@/lib/auth-guards";
import { withApiErrorHandling } from "@/lib/api-route";
import { parseJsonBody, ValidationError, z } from "@/lib/validation";
import { prisma } from "@/lib/prisma";
import { getOrCreateStripeCustomer, createCheckoutSession, priceIdForPlan } from "@/lib/stripe";
import { resolvePricingVertical, type CloudPlanId } from "@/lib/plans";
import { getServerEnv } from "@/lib/env";

/**
 * Unestra Cloud (CLOUD-D): the client requests only a billing interval —
 * never a plan id, vertical, or price. The plan is resolved entirely
 * server-side from the organization's own authoritative `primaryVertical`
 * (with HOA folding into COMMUNITY, see resolvePricingVertical). This
 * makes "an org checks out on a different vertical's price" structurally
 * impossible rather than merely validated — there is no client input path
 * that could select a different plan.
 *
 * CLOUD-I: `additionalSeats` has been removed entirely. Administrative
 * seats are never a paid add-on — the checkout contract has no field a
 * client could use to influence Stripe quantity/amount for seats, and
 * createCheckoutSession() is called below with no seat price at all.
 */
const checkoutSchema = z.object({
  interval: z.enum(["month", "year"]).default("month"),
});

function cloudPlanIdFor(vertical: "PTA" | "COMMUNITY" | "CHURCH" | "UNION", interval: "month" | "year"): CloudPlanId {
  const key = vertical.toLowerCase() as "pta" | "community" | "church" | "union";
  return `${key}_${interval === "month" ? "monthly" : "annual"}` as CloudPlanId;
}

export async function POST(req: Request) {
  return withApiErrorHandling(async () => {
    // Recovery-path allowlist (LAUNCH-BLOCKER subscription gate): checkout-
    // session creation must stay reachable for a trial-expired/unsubscribed
    // organization — this route IS the recovery path.
    const { organizationId } = await requirePermission("billing:manage", "throw", { skipEntitlementGate: true });

    const body = await parseJsonBody(req, checkoutSchema);
    const env = getServerEnv();

    const [org, activeSubscription] = await Promise.all([
      prisma.organization.findUnique({
        where: { id: organizationId },
        select: { name: true, email: true, plan: true, primaryVertical: true },
      }),
      prisma.subscription.findFirst({
        where: {
          organizationId,
          status: { in: ["active", "trialing", "past_due", "unpaid"] },
        },
        select: { id: true, status: true },
      }),
    ]);

    if (!org) {
      return Response.json({ error: "Organization not found" }, { status: 404 });
    }

    // Orgs with an active Stripe subscription must use the billing portal to
    // change plans — creating a new checkout session would produce a duplicate
    // subscription in Stripe.
    // A suspended subscription (payment outstanding) is restored by paying
    // it in the portal, never by starting a second one.
    if (activeSubscription) {
      throw new ValidationError(
        activeSubscription.status === "past_due" || activeSubscription.status === "unpaid"
          ? "Your subscription has a payment outstanding. Use the billing portal to update your payment method and restore access."
          : "Your organization already has an active subscription. Use the billing portal to change or cancel your plan."
      );
    }

    // No subscription is running (trial, trial ended, or the last one ended):
    // Organization.plan may still name the plan that ended, which must not
    // stop the organization subscribing to it again.
    const plan = cloudPlanIdFor(resolvePricingVertical(org.primaryVertical), body.interval ?? "month");

    const priceId = priceIdForPlan(plan);

    const stripeCustomerId = await getOrCreateStripeCustomer(
      organizationId,
      org.name,
      org.email
    );

    const baseUrl = env.NEXTAUTH_URL.replace(/\/$/, "");
    const url = await createCheckoutSession({
      organizationId,
      stripeCustomerId,
      priceId,
      successUrl: `${baseUrl}/settings/billing?success=1`,
      cancelUrl: `${baseUrl}/settings/billing`,
    });

    return Response.json({ url, plan });
  });
}

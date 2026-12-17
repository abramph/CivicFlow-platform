import { redirect } from "next/navigation";
import { requirePermission } from "@/lib/auth-guards";
import { prisma } from "@/lib/prisma";
import { resolveOrganizationAccess } from "@/lib/subscription-gate";
import { NO_PLAN, resolvePricingVertical } from "@/lib/plans";
import { BillingPlans } from "@/components/app/BillingPlans";
import { ManageBillingButton } from "@/components/app/BillingActions";
import { LogoutButton } from "@/components/LogoutButton";
import { SUPPORT_EMAIL } from "@/lib/brand";

/**
 * LAUNCH-BLOCKER: the redirect target requireOrganization() sends every
 * gated page/route to once resolveOrganizationAccess() denies access (see
 * auth-guards.ts). Must itself skip the gate — it IS the page an
 * already-denied session lands on, so re-checking it here would infinite-
 * loop the redirect.
 *
 * Deliberately a single page for both owners and everyone else, branching
 * on role, rather than two separate routes — keeps the "what does a denied
 * session see" decision in one place instead of duplicating the
 * billing-permission check across two pages.
 */
export default async function SubscriptionRequiredPage() {
  const { organizationId, can } = await requirePermission("billing:read", "redirect", { skipEntitlementGate: true });

  const [access, organization] = await Promise.all([
    resolveOrganizationAccess(organizationId),
    prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true, primaryVertical: true, plan: true },
    }),
  ]);

  // Defensive: a session that lands here but is actually allowed (e.g. the
  // owner just completed checkout and the webhook already restored access)
  // belongs back on the dashboard, not stuck looking at a stale wall.
  if (access.allowed || !organization) {
    redirect("/dashboard");
  }

  const canManageBilling = can("billing:manage");
  const pricingVertical = resolvePricingVertical(organization.primaryVertical);
  // A suspended paid subscription is put right in Stripe's billing portal
  // (update the card, pay the open invoice); a new checkout would start a
  // second subscription. A trial that ended, or a subscription that ended,
  // needs a new subscription. Unestra has no free plan, and a trial is never
  // restarted automatically.
  const suspended = access.reason === "SUBSCRIPTION_PAST_DUE";
  const heading =
    access.reason === "TRIAL_EXPIRED"
      ? "Your Unestra trial has ended"
      : suspended
        ? "Your Unestra subscription is temporarily suspended"
        : access.reason === "SUBSCRIPTION_CANCELED"
          ? "Your Unestra subscription has ended"
          : "Your organization needs an active Unestra subscription";
  const explanation =
    access.reason === "TRIAL_EXPIRED"
      ? "Choose a subscription plan to continue using your organization's workspace."
      : suspended
        ? "A subscription payment is outstanding and the seven-day grace period has ended. Update the payment method or pay the outstanding invoice in the billing portal to restore access."
        : "Choose a subscription plan to restore access to your organization's workspace.";

  return (
    <main className="flex min-h-screen flex-col items-center bg-slate-50 px-6 py-16">
      <div className="mx-auto w-full max-w-2xl text-center">
        <div className="mb-6 inline-flex h-14 w-14 items-center justify-center rounded-full bg-amber-100">
          <span className="text-2xl">⏰</span>
        </div>

        {canManageBilling ? (
          <>
            <h1 className="text-2xl font-bold text-slate-950">{heading}</h1>
            <p className="mt-3 text-slate-600">{explanation}</p>
            <p className="mt-2 text-slate-600">
              Your organization&apos;s records, financial history, settings and membership information remain preserved,
              and access is restored as soon as the subscription is paid.
            </p>
          </>
        ) : (
          <>
            <h1 className="text-2xl font-bold text-slate-950">
              {suspended ? "This organization's Unestra access is temporarily suspended" : "This organization's Unestra access is currently inactive"}
            </h1>
            <p className="mt-3 text-slate-600">
              Your organization&apos;s information is preserved. Please contact an organization owner or billing administrator.
            </p>
          </>
        )}
      </div>

      {canManageBilling ? (
        <div className="mt-10 w-full max-w-3xl text-left">
          {suspended ? (
            <div className="flex justify-center">
              <ManageBillingButton hasSubscription />
            </div>
          ) : (
            <BillingPlans
              vertical={pricingVertical}
              currentPlanId={NO_PLAN}
              isInTrial={false}
              hasActiveSubscription={false}
              canManageBilling={canManageBilling}
            />
          )}
          <p className="mt-6 text-center text-sm text-slate-600">
            Questions about billing?{" "}
            <a href={`mailto:${SUPPORT_EMAIL}`} className="font-medium text-emerald-700 hover:underline">
              Contact Unestra Support
            </a>
          </p>
        </div>
      ) : null}

      <div className="mt-10 flex items-center gap-4">
        <LogoutButton />
        {can("contributions:recurring:manage") ? (
          <a href="/giving/recurring" className="text-sm text-slate-600 hover:underline">
            Stop a donor&apos;s recurring gift
          </a>
        ) : null}
        <a href={`mailto:${SUPPORT_EMAIL}`} className="text-sm text-slate-600 hover:underline">
          Contact Support
        </a>
      </div>
    </main>
  );
}

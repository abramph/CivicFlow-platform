import { redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/authOptions";
import { getTrialStatus } from "@/lib/plan-gate";
import { resolveOrganizationAccess } from "@/lib/subscription-gate";
import Link from "next/link";
import { formatMomentDate } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

async function TrialBanner({ organizationId }: { organizationId: string }) {
  const trial = await getTrialStatus(organizationId);
  if (!trial.isInTrial) return null;

  const isUrgent = trial.daysRemaining <= 7;

  return (
    <div className={`flex items-center justify-between gap-4 px-4 py-2 text-sm ${isUrgent ? "bg-amber-500 text-white" : "bg-blue-600 text-white"}`}>
      <span>
        <span className="font-semibold">
          {trial.daysRemaining} day{trial.daysRemaining === 1 ? "" : "s"} left in your Unestra trial.
        </span>
        {" "}You have full access until your trial ends.
      </span>
      <Link
        href="/settings/billing"
        className={`shrink-0 rounded-md px-3 py-1 text-xs font-semibold ${isUrgent ? "bg-white text-amber-700 hover:bg-amber-50" : "bg-white text-blue-700 hover:bg-blue-50"}`}
      >
        Subscribe now
      </Link>
    </div>
  );
}

async function GraceBanner({ organizationId }: { organizationId: string }) {
  const access = await resolveOrganizationAccess(organizationId);
  if (!access.graceEndsAt) return null;
  const until = formatMomentDate(access.graceEndsAt, await getOrganizationTimeZone(organizationId), "", { dateStyle: "long" });
  return (
    <div role="status" className="flex items-center justify-between gap-4 bg-amber-500 px-4 py-2 text-sm text-white">
      <span>
        <span className="font-semibold">We were unable to process your subscription renewal.</span> Your subscription features remain available until {until}.
      </span>
      <Link href="/settings/billing" className="shrink-0 rounded-md bg-white px-3 py-1 text-xs font-semibold text-amber-700 hover:bg-amber-50">
        Update payment method
      </Link>
    </div>
  );
}

export default async function PortalLayout({ children }: { children: React.ReactNode }) {
  const session = await getServerSession(authOptions);
  const hasSaasSession = Boolean(session?.userId);

  if (!hasSaasSession) {
    redirect("/login");
  }

  const organizationId = session?.organizationId ?? null;

  // LAUNCH-BLOCKER subscription gate: dashboard/settings (this
  // route group) read the session directly rather than calling
  // requireOrganization()/requirePermission(), so they don't get the gate
  // that auth-guards.ts applies everywhere else — this is their only
  // enforcement point. Always resolve through the same canonical
  // resolveOrganizationAccess() every other chokepoint uses; never re-derive
  // trial/subscription state independently here.
  if (organizationId && hasSaasSession) {
    // No exemption here: the billing page (/settings/billing) lives outside
    // this route group and carries its own allowlisted check. An exemption
    // keyed on a request header could be claimed by any client.
    const access = await resolveOrganizationAccess(organizationId);
    if (!access.allowed) {
      redirect("/subscription-required");
    }
  }

  return (
    <>
      {organizationId && hasSaasSession && <TrialBanner organizationId={organizationId} />}
      {organizationId && hasSaasSession && <GraceBanner organizationId={organizationId} />}
      {children}
    </>
  );
}

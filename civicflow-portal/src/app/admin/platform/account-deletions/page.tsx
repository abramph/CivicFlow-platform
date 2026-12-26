import { requireSuperAdmin } from "@/lib/auth-guards";
import { PageHeader, SectionCard } from "@/components/app/PageChrome";
import { formatDateTime } from "@/lib/formatting";
import { Breadcrumbs, EmptyState } from "@/components/admin/OperationsUI";
import { AccountDeletionReviewActions } from "@/components/admin/AccountDeletionReviewActions";
import { HOLD_EXPLANATION, listDeletionReviews, type DeletionHoldIssue } from "@/lib/account-deletion-review";
import { PLATFORM_TIME_ZONE } from "@/lib/calendar-dates";

/** Account deletions on hold because a recurring gift's state at Stripe could not be confirmed. */
export default async function AccountDeletionReviewsPage() {
  await requireSuperAdmin();
  const [pending, resolved] = await Promise.all([listDeletionReviews("PENDING_RESOLUTION"), listDeletionReviews("RESOLVED", 20)]);

  return (
    <main className="space-y-6">
      <Breadcrumbs items={[{ href: "/admin/platform", label: "Overview" }, { label: "Account deletions on hold" }]} />
      <PageHeader
        title="Account deletions on hold"
        description="A person asked to delete their account, but we could not confirm at Stripe that one of their recurring gifts has stopped. Nothing was deleted and no gift was marked cancelled. Check the gift in the organization's Stripe account, stop it there if the person wants that, tell the person, then record what was done. Recording it changes nothing else: the person confirms the deletion again, which re-checks every gift."
      />
      <SectionCard title={`Pending (${pending.length})`}>
        {pending.length === 0 ? (
          <EmptyState title="Nothing on hold" description="No account deletion is waiting for review." />
        ) : (
          <ul className="divide-y divide-slate-200">
            {pending.map((review) => (
              <li key={review.id} className="space-y-1 py-3 text-sm">
                <p className="text-slate-500">
                  Person {review.userId} · first asked {formatDateTime(review.firstRequestedAt, PLATFORM_TIME_ZONE)} · last attempt {formatDateTime(review.lastAttemptAt, PLATFORM_TIME_ZONE)} · attempts {review.attempts}
                </p>
                <ul className="list-disc pl-5">
                  {((review.issues as DeletionHoldIssue[] | null) ?? []).map((issue) => (
                    <li key={issue.scheduleId}>
                      {issue.fundName} ({issue.organizationName}): {HOLD_EXPLANATION[issue.category] ?? issue.category}{" "}
                      <span className="text-slate-400">[{issue.reason}]</span>
                    </li>
                  ))}
                </ul>
                <AccountDeletionReviewActions id={review.id} />
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
      <SectionCard title="Recently dealt with">
        {resolved.length === 0 ? (
          <p className="text-sm text-slate-500">None.</p>
        ) : (
          <ul className="divide-y divide-slate-200 text-sm">
            {resolved.map((review) => (
              <li key={review.id} className="py-2">
                {review.resolvedAt ? formatDateTime(review.resolvedAt, PLATFORM_TIME_ZONE) : ""} · {review.resolutionNote}
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </main>
  );
}

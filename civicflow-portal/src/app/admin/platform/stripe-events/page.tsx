import Link from "next/link";
import { requireSuperAdmin } from "@/lib/auth-guards";
import { PageHeader, SectionCard, StatCard } from "@/components/app/PageChrome";
import { formatDateTime } from "@/lib/formatting";
import { Breadcrumbs, EmptyState, Pagination, StatusPill } from "@/components/admin/OperationsUI";
import { StripeEventActions } from "@/components/admin/StripeEventActions";
import { getStripeEventSummary, listStripeEvents, type StripeEventFilter } from "@/lib/stripe-webhooks/review";
import { PLATFORM_TIME_ZONE } from "@/lib/calendar-dates";

const FILTERS: { key: StripeEventFilter; label: string }[] = [
  { key: "open", label: "All open" },
  { key: "failed", label: "Failed" },
  { key: "needs_review", label: "Needs review" },
  { key: "stuck", label: "Stopped" },
  { key: "resolved", label: "Resolved" },
];

const STATUS_LABEL: Record<string, string> = {
  FAILED: "Failed",
  NEEDS_REVIEW: "Needs review",
  PROCESSING: "Stopped",
  PROCESSED: "Processed",
};

export default async function StripeEventsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireSuperAdmin();
  const params = await searchParams;
  const get = (key: string) => (Array.isArray(params[key]) ? params[key]?.[0] : params[key]) ?? "";
  const filter = (FILTERS.find((item) => item.key === get("filter"))?.key ?? "open") as StripeEventFilter;
  const page = Math.max(1, Number(get("page")) || 1);
  const pageSize = 25;
  const [summary, list] = await Promise.all([getStripeEventSummary(), listStripeEvents(filter, page, pageSize)]);
  const totalPages = Math.max(1, Math.ceil(list.total / pageSize));

  return (
    <main className="space-y-6">
      <Breadcrumbs items={[{ href: "/admin/platform", label: "Overview" }, { href: "/admin/platform/billing", label: "Billing" }, { label: "Stripe events" }]} />
      <PageHeader
        title="Stripe events that need a person"
        description="Payments and plan changes Stripe told us about that were not fully recorded. Failed events are tried again by Stripe and, when switched on, by the Stripe event recovery job. Trying again reads the event afresh from Stripe and never records a payment Stripe told us about twice; it does not know about payments entered by hand, so do not try again after entering one yourself. Marking an event resolved stops all automatic processing of it for good and changes no payment record: use it only once the payment has been dealt with, and say how. Nothing on this page changes anything at Stripe. Every action is in the audit log."
      />

      <SectionCard title="Now">
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard label="Failed" value={summary.failed} />
          <StatCard label="Needs review" value={summary.needsReview} />
          <StatCard label="Stopped while processing" value={summary.stuck} />
          <StatCard label="Oldest open" value={summary.oldestOpenAt ? formatDateTime(summary.oldestOpenAt, PLATFORM_TIME_ZONE) : "None"} />
        </div>
      </SectionCard>

      <nav aria-label="Filter" className="flex flex-wrap gap-2">
        {FILTERS.map((item) => (
          <Link
            key={item.key}
            href={`/admin/platform/stripe-events?filter=${item.key}`}
            aria-current={item.key === filter ? "page" : undefined}
            className={
              item.key === filter
                ? "rounded-full bg-emerald-700 px-3 py-1 text-xs font-semibold text-white"
                : "rounded-full bg-slate-100 px-3 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-200"
            }
          >
            {item.label}
          </Link>
        ))}
      </nav>

      <SectionCard title={`${list.total} event${list.total === 1 ? "" : "s"}`}>
        {list.rows.length === 0 ? (
          <EmptyState title="Nothing here" description="No Stripe event in this list." />
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead className="bg-slate-50 text-left text-slate-700">
                <tr>
                  <th scope="col" className="px-4 py-3">Received</th>
                  <th scope="col" className="px-4 py-3">Event</th>
                  <th scope="col" className="px-4 py-3">Organization</th>
                  <th scope="col" className="px-4 py-3">Status</th>
                  <th scope="col" className="px-4 py-3">Reason</th>
                  <th scope="col" className="px-4 py-3">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {list.rows.map((row) => (
                  <tr key={row.id} className="align-top">
                    <td className="px-4 py-3 text-slate-800">{formatDateTime(row.eventCreatedAt ?? row.updatedAt, PLATFORM_TIME_ZONE)}</td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-950">{row.type}</div>
                      <div className="font-mono text-xs text-slate-600">{row.stripeEventId}</div>
                      <div className="text-xs text-slate-600">
                        {row.source === "connect" ? "Organization's Stripe account" : "Unestra's Stripe account"} · {row.attempts} attempt{row.attempts === 1 ? "" : "s"}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      {row.organizationId ? (
                        <Link href={`/admin/platform/organizations/${row.organizationId}`} className="font-semibold text-emerald-700 hover:underline">
                          {row.organizationName ?? "Deleted organization"}
                        </Link>
                      ) : (
                        <span className="text-slate-600">Not known</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill status={row.status === "NEEDS_REVIEW" ? "warning" : row.status === "PROCESSED" ? "healthy" : "critical"} label={STATUS_LABEL[row.status] ?? row.status} />
                    </td>
                    <td className="max-w-md px-4 py-3 text-slate-800">
                      {row.lastError ?? "—"}
                      {row.resolvedAt ? (
                        <p className="mt-1 text-xs text-slate-700">
                          Resolved {formatDateTime(row.resolvedAt, PLATFORM_TIME_ZONE)}: {row.resolutionNote}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-4 py-3">{row.resolvedAt ? null : <StripeEventActions id={row.id} canRetry />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination basePath="/admin/platform/stripe-events" searchParams={{ filter }} page={page} totalPages={totalPages} />
      </SectionCard>
    </main>
  );
}

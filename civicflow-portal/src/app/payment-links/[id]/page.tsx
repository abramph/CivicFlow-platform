import Link from "next/link";
import { notFound } from "next/navigation";
import { requirePermission } from "@/lib/auth-guards";
import { PageHeader, SectionCard, StatCard } from "@/components/app/PageChrome";
import { formatCurrency, formatEnumLabel, formatMomentDate } from "@/lib/formatting";
import { getPaymentMethodCategory } from "@/lib/payment-method-links";
import { prisma } from "@/lib/prisma";
import { getServerEnv } from "@/lib/env";
import { getOrganizationTimeZone } from "@/lib/organization-time";

const categoryLabels: Record<ReturnType<typeof getPaymentMethodCategory>, string> = {
  native: "Online card payment",
  external: "External redirect",
  offline: "Offline instructions",
};

export default async function PaymentLinkDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { organizationId } = await requirePermission("contributions:read");
  const timeZone = await getOrganizationTimeZone(organizationId);
  const { id } = await params;
  const env = getServerEnv();
  const baseUrl = env.NEXTAUTH_URL.replace(/\/$/, "");

  const link = await prisma.paymentLink.findFirst({
    where: { id, organizationId },
    include: {
      campaign: { select: { id: true, name: true } },
      event: { select: { id: true, title: true } },
      methods: { include: { paymentMethodConfig: { select: { method: true, label: true, isActive: true } } } },
    },
  });

  if (!link) notFound();

  const publicUrl = `${baseUrl}/pay/${link.slug}`;

  return (
    <main className="space-y-6">
      <PageHeader
        title={link.title}
        description={link.description ?? "Payment link details and sharing URL."}
        actions={[
          { href: `/payment-links/${link.id}/edit`, label: "Edit", tone: "primary" },
          { href: "/payment-links", label: "Back to Payment Links" },
        ]}
      />

      <div className="grid gap-4 md:grid-cols-4">
        <StatCard label="Status" value={formatEnumLabel(link.status)} />
        <StatCard label="Type" value={formatEnumLabel(link.linkType)} />
        <StatCard label="Amount" value={link.amount ? formatCurrency(link.amount) : "Flexible"} />
        <StatCard label="Total Uses" value={link.useCount} />
      </div>

      <SectionCard title="Share this link" description="Anyone with this URL can pay without logging in.">
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4">
          <code className="flex-1 break-all rounded-lg bg-white px-3 py-2 text-sm text-slate-900 ring-1 ring-slate-200">
            {publicUrl}
          </code>
          <a
            href={publicUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-900 hover:bg-slate-50"
          >
            Open
          </a>
        </div>
        {link.status !== "active" && (
          <p className="mt-3 text-sm text-yellow-700">
            This link is {link.status} — payers will see a &ldquo;not available&rdquo; message.
          </p>
        )}
      </SectionCard>

      <SectionCard title="Payment Options" description="Methods payers can choose from on this link.">
        <div className="flex flex-wrap gap-2">
          {link.methods.map((m) => (
            <span
              key={m.paymentMethodConfigId}
              className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-sm font-medium ${
                m.paymentMethodConfig.isActive ? "bg-emerald-100 text-emerald-800" : "bg-slate-100 text-slate-500 line-through"
              }`}
            >
              {m.paymentMethodConfig.label}
              <span className="text-xs font-normal opacity-75">
                ({categoryLabels[getPaymentMethodCategory(m.paymentMethodConfig.method)]})
              </span>
            </span>
          ))}
        </div>
      </SectionCard>

      <SectionCard title="Details">
        <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
          {link.campaign && (
            <>
              <dt className="text-sm font-medium text-slate-700">Campaign</dt>
              <dd className="text-sm text-slate-900">
                <Link href={`/campaigns/${link.campaign.id}`} className="text-emerald-700 hover:underline">
                  {link.campaign.name}
                </Link>
              </dd>
            </>
          )}
          {link.event && (
            <>
              <dt className="text-sm font-medium text-slate-700">Event</dt>
              <dd className="text-sm text-slate-900">
                <Link href={`/events/${link.event.id}`} className="text-emerald-700 hover:underline">
                  {link.event.title}
                </Link>
              </dd>
            </>
          )}
          {link.minAmount && (
            <>
              <dt className="text-sm font-medium text-slate-700">Minimum amount</dt>
              <dd className="text-sm text-slate-900">{formatCurrency(link.minAmount)}</dd>
            </>
          )}
          {link.expiresAt && (
            <>
              <dt className="text-sm font-medium text-slate-700">Expires</dt>
              <dd className="text-sm text-slate-900">{formatMomentDate(link.expiresAt, timeZone)}</dd>
            </>
          )}
          <dt className="text-sm font-medium text-slate-700">Created</dt>
          <dd className="text-sm text-slate-900">{formatMomentDate(link.createdAt, timeZone)}</dd>
        </dl>
      </SectionCard>
    </main>
  );
}

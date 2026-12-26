import Link from "next/link";
import { redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/authOptions";
import { prisma } from "@/lib/prisma";
import { PageHeader, SectionCard, StatCard } from "@/components/app/PageChrome";
import type { Permission, Role } from "@/lib/rbac";
import { getEffectivePermissions } from "@/lib/role-permissions";
import { getOrgPlan, getTrialStatus } from "@/lib/plan-gate";
import { getPlan } from "@/lib/plans";

export default async function SettingsPage() {
  const session = await getServerSession(authOptions);

  const hasSaasSession = Boolean(session?.userId && session?.organizationId && session?.role);

  if (!hasSaasSession) {
    redirect("/login");
  }

  // Members have zero staff permissions — send them to their own
  // member-facing view instead of the organization settings hub. A
  // MEMBER-role session with no memberId is a pure PTA household parent
  // (no OrgMember record at all) — /m/dues has nothing to show them.
  if (hasSaasSession && session?.role === "MEMBER") {
    redirect(session.memberId ? "/m/dues" : "/m/my-household");
  }

  const organizationId = String(session?.organizationId ?? "");
  const role = (session?.role ?? "READ_ONLY") as Role;
  const permissions = await getEffectivePermissions(organizationId, role);
  const can = (permission: Permission) => permissions.includes(permission);
  const [effectivePlanId, trial] = await Promise.all([getOrgPlan(organizationId), getTrialStatus(organizationId)]);
  const [organization, membershipCategoryCount, duesCategoryCount, paymentMethodCount] = await Promise.all([
    prisma.organization.findUnique({
      where: { id: organizationId },
      select: {
        name: true,
        slug: true,
        plan: true,
      },
    }),
    prisma.category.count({
      where: { organizationId, type: "MEMBERSHIP" },
    }),
    prisma.category.count({
      where: { organizationId, type: "DUES" },
    }),
    prisma.paymentMethodConfig.count({
      where: { organizationId, isActive: true },
    }),
  ]);

  const tiles = [
    { href: "/settings/organization", label: "Organization Profile", visible: can("org_settings:read") },
    { href: "/settings/categories", label: "Categories", visible: can("org_settings:read") },
    { href: "/settings/dues", label: "Dues Setup", visible: can("dues:read") },
    { href: "/settings/payment-methods", label: "Payment Methods", visible: can("org_settings:read") },
    { href: "/settings/users", label: "Users & Roles", visible: can("users:read") },
    { href: "/settings/roles", label: "Role Permissions", visible: role === "ORG_OWNER" || role === "SUPER_ADMIN" },
    { href: "/settings/billing", label: "Billing", visible: can("billing:read") },
    { href: "/settings/labs", label: "Unestra Labs", visible: can("labs:read") },
    { href: "/settings/security", label: "Security (MFA)", visible: true },
    { href: "/onboarding/organization", label: "Onboarding", visible: true },
  ].filter((tile) => tile.visible);

  return (
    <main className="space-y-6">
      <PageHeader
        title="Settings"
        description="Desktop-style SaaS setup hub for organization profile, category and dues configuration, user access, billing, and onboarding."
        actions={[{ href: "/dashboard", label: "Back to Dashboard" }]}
      />

      <div className="grid gap-4 md:grid-cols-4">
        <StatCard label="Organization" value={organization?.name ?? "Unknown"} helper={organization?.slug ?? "No slug"} />
        <StatCard label="Plan" value={trial.isInTrial ? `${getPlan(effectivePlanId).name} (trial)` : getPlan(effectivePlanId).name} />
        <StatCard label="Membership Categories" value={membershipCategoryCount} />
        <StatCard label="Dues Categories" value={duesCategoryCount} helper={`${paymentMethodCount} active payment methods`} />
      </div>

      <SectionCard title="Setup Areas" description="Use these setup screens to mirror the desktop app’s organization, category, dues, and access management workflows.">
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {tiles.map((tile) => (
            <Link key={tile.href} href={tile.href} className="rounded-xl border border-slate-300 bg-white p-4 hover:bg-slate-50">
              <p className="text-sm font-semibold text-slate-950">{tile.label}</p>
              <p className="mt-2 text-sm text-slate-700">Open {tile.label.toLowerCase()}.</p>
            </Link>
          ))}
        </div>
      </SectionCard>
    </main>
  );
}

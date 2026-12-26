import { requirePermission } from "@/lib/auth-guards";
import { PageHeader } from "@/components/app/PageChrome";
import { StaffRecurringGifts } from "@/components/giving/StaffRecurringGifts";

/** Stopping a donor's recurring gift must stay possible when the
 * organization's plan has ended or giving is switched off, and needs only the
 * right to manage recurring gifts. So it has a page of its own. */
export default async function RecurringGiftsPage() {
  await requirePermission("contributions:recurring:manage", "redirect", { skipEntitlementGate: true });
  return (
    <main className="space-y-6">
      <PageHeader title="Recurring gifts" description="See your donors' recurring gifts and stop one when a donor asks." />
      <StaffRecurringGifts />
    </main>
  );
}

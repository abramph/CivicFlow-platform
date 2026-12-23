import { Suspense } from "react";
import { MemberPortalShell } from "@/components/app/MemberPortalShell";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/authOptions";
import { getMemberWebSession } from "@/lib/member-web-session";
import { getOrganizationTimeZone } from "@/lib/organization-time";
import { OrganizationTime } from "@/components/OrganizationTime";

export default async function MemberPortalLayout({ children }: { children: React.ReactNode }) {
  const memberSession = await getMemberWebSession();
  // No member record here (a household adult): the active organization.
  const organizationId = memberSession?.organizationId ?? (await getServerSession(authOptions))?.organizationId;
  return (
    <OrganizationTime timeZone={await getOrganizationTimeZone(organizationId)}>
      <Suspense fallback={null}>
        <MemberPortalShell>{children}</MemberPortalShell>
      </Suspense>
    </OrganizationTime>
  );
}

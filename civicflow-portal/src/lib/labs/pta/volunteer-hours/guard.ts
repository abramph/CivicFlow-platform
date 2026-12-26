import { requirePermission } from "@/lib/auth-guards";
import { isPtaVolunteerHoursOrgAllowed, isPtaVolunteerHoursPlatformEnabled } from "@/lib/env";
import { prisma } from "@/lib/prisma";
import type { Permission } from "@/lib/rbac";
import { PtaError } from "../errors";
import { requirePtaHouseholdSelfAccess, requirePtaVertical } from "../guard";

/**
 * Volunteer Hour Requirements & Buyout program (docs/pta-volunteer-hours.md).
 *
 * Six independent org-level `PtaProfile` flags, all dark by default, gated
 * behind one platform-wide env kill-switch. None of these imply any of the
 * others EXCEPT that every capability below "requirements" structurally
 * needs requirement periods to exist first — so each of buyout/assessments/
 * reports/notifications additionally requires ptaVolunteerRequirementsEnabled.
 * This still satisfies the independence rules that matter: enabling reports
 * never enables payments, and enabling buyout configuration never authorizes
 * assessment posting, because each keeps its own separately-checked flag.
 */
export type VolunteerHoursCapability = "requirements" | "buyout" | "assessments" | "reports" | "notifications";

const FLAG_FIELD = {
  requirements: "ptaVolunteerRequirementsEnabled",
  buyout: "ptaVolunteerBuyoutEnabled",
  assessments: "ptaVolunteerAssessmentsEnabled",
  reports: "ptaVolunteerReportsEnabled",
  notifications: "ptaVolunteerNotificationsEnabled",
} as const;

const DISABLED_ERROR_CODE = {
  requirements: "PTA_VOLUNTEER_REQUIREMENTS_DISABLED",
  buyout: "PTA_VOLUNTEER_BUYOUT_DISABLED",
  assessments: "PTA_VOLUNTEER_ASSESSMENTS_DISABLED",
  reports: "PTA_VOLUNTEER_REPORTS_DISABLED",
  notifications: "PTA_VOLUNTEER_NOTIFICATIONS_DISABLED",
} as const;

/**
 * Throws unless the platform kill-switch is on AND this organization is on
 * the pilot allowlist AND (for capabilities other than "requirements") both
 * ptaVolunteerRequirementsEnabled and the specific capability's own flag are
 * true for this org. Never infers one flag's state from another — every
 * check reads the actual column, and the allowlist check happens before any
 * database read so a non-allowlisted org's PtaProfile row (even with every
 * flag already true — e.g. a stale/pre-staged value) is never consulted.
 * This is the single chokepoint every capability funnels through
 * (requireVolunteerHoursAccess, requireVolunteerHoursHouseholdAccess,
 * checkVolunteerHoursAvailable all call this) — adding the allowlist check
 * here, once, is what makes it apply to every route automatically rather
 * than depending on each route remembering a separate check.
 */
export async function requireVolunteerHoursFlag(organizationId: string, capability: VolunteerHoursCapability) {
  if (!isPtaVolunteerHoursPlatformEnabled()) {
    throw new PtaError("PTA_VOLUNTEER_HOURS_PLATFORM_DISABLED", "Volunteer hour requirements are not available on this platform.");
  }

  if (!isPtaVolunteerHoursOrgAllowed(organizationId)) {
    // Same code + message as the platform-off case, deliberately — a caller
    // must not be able to distinguish "the platform is off" from "the
    // platform is on but this organization isn't allowlisted."
    throw new PtaError("PTA_VOLUNTEER_HOURS_ORG_NOT_ALLOWLISTED", "Volunteer hour requirements are not available on this platform.");
  }

  const profile = await prisma.ptaProfile.findUnique({
    where: { organizationId },
    select: {
      ptaVolunteerRequirementsEnabled: true,
      ptaVolunteerBuyoutEnabled: true,
      ptaVolunteerAssessmentsEnabled: true,
      ptaVolunteerReportsEnabled: true,
      ptaVolunteerNotificationsEnabled: true,
    },
  });

  if (!profile?.ptaVolunteerRequirementsEnabled) {
    throw new PtaError(
      "PTA_VOLUNTEER_REQUIREMENTS_DISABLED",
      "Volunteer hour requirements are not enabled for this organization."
    );
  }

  if (capability === "requirements") return profile;

  const flagField = FLAG_FIELD[capability];
  if (!profile[flagField]) {
    throw new PtaError(DISABLED_ERROR_CODE[capability], `This volunteer-hours capability (${capability}) is not enabled for this organization.`);
  }
  return profile;
}

/**
 * New money asked of families (a buyout, or a new leftover-hour charge and its
 * payment page) needs buyouts switched on, besides the capability's own
 * switch: either one off stops it. Settling, reconciling and refunding what
 * already exists never asks this.
 */
export async function requireNewVolunteerChargesAllowed(organizationId: string) {
  await requireVolunteerHoursFlag(organizationId, "buyout");
}

/** Officer/admin-facing composed guard: RBAC permission + PTA vertical +
 * platform/org flags for the requested capability. Mirrors requirePtaAccess. */
export async function requireVolunteerHoursAccess(permission: Permission, capability: VolunteerHoursCapability) {
  const { organizationId, session, role, can } = await requirePermission(permission, "throw");
  await requirePtaVertical(organizationId);
  await requireVolunteerHoursFlag(organizationId, capability);
  return { organizationId, session, role, can };
}

/**
 * feature/pta-family-agreement-buyout follow-up (FA2 §4, capability-guard
 * rule 5): a historical/audit-viewing guard that deliberately does NOT call
 * requireVolunteerHoursFlag — every other capability (including
 * "requirements" itself) is checked there, so gating audit history behind
 * ANY of them means turning a capability off also erases an administrator's
 * ability to review what already happened under it, exactly when an
 * after-the-fact review is most likely to matter (a dispute, an incident, a
 * PTA winding a feature down for the year). This still requires the
 * platform kill-switch and org allowlist — the two gates that decide
 * whether this vertical exists for the organization AT ALL — plus the
 * caller's own RBAC permission and PTA-vertical membership, so a
 * non-allowlisted, platform-disabled, or non-PTA organization gets exactly
 * the same denial it always would. Every underlying AuditEvent row is
 * immutable and already exists regardless of any flag's current state
 * (createAuditEvent never checks capability flags before writing) — this
 * guard only concerns who may read them, not whether they were recorded.
 */
export async function requireVolunteerHoursAuditAccess(permission: Permission) {
  const { organizationId, session, role, can } = await requirePermission(permission, "throw");
  await requirePtaVertical(organizationId);
  if (!isPtaVolunteerHoursPlatformEnabled()) {
    throw new PtaError("PTA_VOLUNTEER_HOURS_PLATFORM_DISABLED", "Volunteer hour requirements are not available on this platform.");
  }
  if (!isPtaVolunteerHoursOrgAllowed(organizationId)) {
    throw new PtaError("PTA_VOLUNTEER_HOURS_ORG_NOT_ALLOWLISTED", "Volunteer hour requirements are not available on this platform.");
  }
  return { organizationId, session, role, can };
}

/** Family/household self-service composed guard: linkage-based access (no
 * Permission involved — mirrors requirePtaHouseholdSelfAccess) + platform/org
 * flags for the requested capability. */
export async function requireVolunteerHoursHouseholdAccess(capability: VolunteerHoursCapability) {
  const { organizationId, session, adult } = await requirePtaHouseholdSelfAccess();
  await requireVolunteerHoursFlag(organizationId, capability);
  return { organizationId, session, adult };
}

/** Non-throwing check for page rendering / conditional UI — never leaks
 * distinctions between "not a PTA org," "platform off," or "org flag off"
 * to the caller; those distinctions matter for API error codes, not for
 * deciding whether to render a nav item. */
export async function checkVolunteerHoursAvailable(organizationId: string, capability: VolunteerHoursCapability): Promise<boolean> {
  try {
    await requirePtaVertical(organizationId);
    await requireVolunteerHoursFlag(organizationId, capability);
    return true;
  } catch {
    return false;
  }
}

/** Page form of requireVolunteerHoursAuditAccess's gates: payments stay
 * visible to the people who handle them after a capability is switched off. */
export async function checkVolunteerPaymentsVisible(organizationId: string): Promise<boolean> {
  if (!isPtaVolunteerHoursPlatformEnabled() || !isPtaVolunteerHoursOrgAllowed(organizationId)) return false;
  return requirePtaVertical(organizationId).then(
    () => true,
    () => false
  );
}

/**
 * Settings-page visibility for the "Volunteer Requirements & Buyout" toggle
 * panel itself (used by src/app/labs/pta/settings/page.tsx). Pure function,
 * not a guard — the panel is where an org first turns the feature on, so it
 * can't be gated on requireVolunteerHoursFlag (which requires requirements
 * already being on). Gated on the platform switch AND the pilot allowlist
 * AND at least one capability-manage permission, so that while the platform
 * is dark, OR the org simply isn't on the allowlist, no org — reviewer orgs
 * included, no org ID is ever special-cased here — can see or pre-stage
 * these flags, regardless of any RBAC role including SUPER_ADMIN (whose
 * org-scoped permissions equal ORG_OWNER's, not a separate always-visible
 * bypass). A non-allowlisted org sees exactly the same "hidden" outcome as a
 * platform-off org — this function's boolean return can't be used to infer
 * which of the two is true, satisfying "don't reveal whether another
 * organization is allowlisted."
 */
export function canViewVolunteerHoursSettingsPanel(
  platformEnabled: boolean,
  orgAllowed: boolean,
  permissions: {
    canManageRequirements: boolean;
    canManageBuyoutPricing: boolean;
    canManageAssessments: boolean;
    canManageReportsExport: boolean;
  }
): boolean {
  return (
    platformEnabled &&
    orgAllowed &&
    (permissions.canManageRequirements ||
      permissions.canManageBuyoutPricing ||
      permissions.canManageAssessments ||
      permissions.canManageReportsExport)
  );
}

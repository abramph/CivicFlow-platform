import { prisma } from "@/lib/prisma";
import { FinanceError } from "@/lib/finance-errors";
import { givingAllowedFor } from "@/lib/organization-modules";

/**
 * CORE-GIVE-A — the Contributions & Giving module gate + terminology
 * (docs/core-contributions-giving.md). MEMBER MONEY only: nothing in
 * src/lib/giving/* ever touches Subscription/SaaS billing.
 */

export const DEFAULT_TERMINOLOGY = "Contributions";

/**
 * Giving is a church module (src/lib/organization-modules.ts). The stored
 * `contributionsEnabled` switch only counts for an organization whose stored
 * type allows Giving; for any other type the module reads as off everywhere,
 * whatever the stored switch says.
 */
async function givingAllowedForOrganization(organizationId: string): Promise<boolean> {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { primaryVertical: true },
  });
  return org ? givingAllowedFor(org.primaryVertical) : false;
}

/**
 * Giving rows made before the church-only rule: fund or program gifts,
 * gifts from a recurring schedule or the public page, recurring schedules,
 * statements. Their history stays readable and correctable.
 */
export async function hasGivingHistory(organizationId: string): Promise<boolean> {
  const [gift, schedule, statement] = await Promise.all([
    prisma.contribution.findFirst({
      where: {
        organizationId,
        OR: [
          { fundId: { not: null } },
          { contributionProgramId: { not: null } },
          { recurringScheduleId: { not: null } },
          { contributionNumber: { not: null } },
          { source: "PUBLIC_PAGE" },
        ],
      },
      select: { id: true },
    }),
    prisma.recurringContributionSchedule.findFirst({ where: { organizationId }, select: { id: true } }),
    prisma.contributionStatement.findFirst({ where: { organizationId }, select: { id: true } }),
  ]);
  return Boolean(gift || schedule || statement);
}

export async function getGivingSettings(organizationId: string) {
  const givingAllowed = await givingAllowedForOrganization(organizationId);
  const settings = await prisma.orgSettings.findUnique({
    where: { organizationId },
    select: {
      contributionsEnabled: true,
      contributionTerminology: true,
      householdGivingEnabled: true,
      householdGivingPrivacyMode: true,
      publicGivingEnabled: true,
      publicGivingMessage: true,
      processingCostCoverageMode: true,
      processingCostCoveragePercentBps: true,
      processingCostCoverageFixedCents: true,
    },
  });
  return {
    /** The organization's type allows the church Giving module at all. */
    givingAllowed,
    contributionsEnabled: givingAllowed && (settings?.contributionsEnabled ?? false),
    terminology: settings?.contributionTerminology?.trim() || DEFAULT_TERMINOLOGY,
    householdGivingEnabled: givingAllowed && (settings?.householdGivingEnabled ?? false),
    householdGivingPrivacyMode: settings?.householdGivingPrivacyMode ?? "INDIVIDUAL_PRIVATE",
    publicGivingEnabled: givingAllowed && (settings?.publicGivingEnabled ?? false),
    publicGivingMessage: settings?.publicGivingMessage ?? null,
    // CONNECT-F: giving only (one-time/public/recurring) — see §5/§13.
    processingCostCoverageMode: settings?.processingCostCoverageMode ?? "OFF",
    processingCostCoveragePercentBps: settings?.processingCostCoveragePercentBps ?? 0,
    processingCostCoverageFixedCents: settings?.processingCostCoverageFixedCents ?? 0,
  };
}

export const GIVING_CHURCH_ONLY_MESSAGE =
  "Giving is available to churches. Fundraising campaigns and event payments remain available to your organization.";

/** Hard gate for every giving route that creates or configures giving.
 * Default OFF — a church opts in deliberately (§84); other organization
 * types never get it. */
export async function ensureContributionsEnabled(organizationId: string) {
  const { contributionsEnabled, givingAllowed } = await getGivingSettings(organizationId);
  if (!givingAllowed) {
    throw new FinanceError(GIVING_CHURCH_ONLY_MESSAGE, 403);
  }
  if (!contributionsEnabled) {
    throw new FinanceError("Contributions & Giving is not enabled for this organization.", 403);
  }
}

/**
 * Gate for READING and CORRECTING existing giving records (reports,
 * statements of past gifts, refunds and adjustments of a recorded gift,
 * corrections of an offline entry). A church needs the module on, exactly as
 * before. Another organization type with giving records from before the
 * church-only rule keeps access to that history — nothing is hidden,
 * deleted or reclassified — but can create nothing new (that path is
 * ensureContributionsEnabled).
 */
export async function ensureGivingRecordsAccessible(organizationId: string) {
  const { contributionsEnabled, givingAllowed } = await getGivingSettings(organizationId);
  if (givingAllowed) {
    if (!contributionsEnabled) {
      throw new FinanceError("Contributions & Giving is not enabled for this organization.", 403);
    }
    return;
  }
  if (!(await hasGivingHistory(organizationId))) {
    throw new FinanceError(GIVING_CHURCH_ONLY_MESSAGE, 403);
  }
}

export async function setGivingSettings(input: {
  organizationId: string;
  contributionsEnabled?: boolean;
  contributionTerminology?: string | null;
  householdGivingEnabled?: boolean;
  householdGivingPrivacyMode?: "INDIVIDUAL_PRIVATE" | "HOUSEHOLD_STATEMENT_ONLY" | "HOUSEHOLD_SHARED";
  publicGivingEnabled?: boolean;
  publicGivingMessage?: string | null;
  processingCostCoverageMode?: "OFF" | "OPTIONAL_CONTRIBUTOR_COVERAGE" | "STRIPE_SURCHARGE";
  processingCostCoveragePercentBps?: number;
  processingCostCoverageFixedCents?: number;
  actorUserId: string;
  actorEmail?: string | null;
}) {
  const turningOn =
    input.contributionsEnabled === true || input.publicGivingEnabled === true || input.householdGivingEnabled === true;
  if (turningOn && !(await givingAllowedForOrganization(input.organizationId))) {
    throw new FinanceError(GIVING_CHURCH_ONLY_MESSAGE, 403);
  }
  if (input.processingCostCoverageMode === "STRIPE_SURCHARGE") {
    throw new FinanceError("Surcharge mode is reserved for a future release and is not available yet.", 409);
  }
  if (input.processingCostCoveragePercentBps !== undefined) {
    const { MAX_COVERAGE_PERCENT_BPS } = await import("./processing-cost-coverage");
    if (
      !Number.isInteger(input.processingCostCoveragePercentBps) ||
      input.processingCostCoveragePercentBps < 0 ||
      input.processingCostCoveragePercentBps > MAX_COVERAGE_PERCENT_BPS
    ) {
      throw new FinanceError(`The coverage percentage must be between 0 and ${MAX_COVERAGE_PERCENT_BPS / 100}%.`);
    }
  }
  if (input.processingCostCoverageFixedCents !== undefined) {
    const { MAX_COVERAGE_FIXED_CENTS } = await import("./processing-cost-coverage");
    if (
      !Number.isInteger(input.processingCostCoverageFixedCents) ||
      input.processingCostCoverageFixedCents < 0 ||
      input.processingCostCoverageFixedCents > MAX_COVERAGE_FIXED_CENTS
    ) {
      throw new FinanceError(`The fixed coverage amount must be between $0 and $${(MAX_COVERAGE_FIXED_CENTS / 100).toFixed(2)}.`);
    }
  }

  const fields = {
    ...(input.publicGivingEnabled !== undefined ? { publicGivingEnabled: input.publicGivingEnabled } : {}),
    ...(input.publicGivingMessage !== undefined
      ? { publicGivingMessage: input.publicGivingMessage?.trim() || null }
      : {}),
    ...(input.contributionsEnabled !== undefined ? { contributionsEnabled: input.contributionsEnabled } : {}),
    ...(input.contributionTerminology !== undefined
      ? { contributionTerminology: input.contributionTerminology?.trim() || null }
      : {}),
    ...(input.householdGivingEnabled !== undefined ? { householdGivingEnabled: input.householdGivingEnabled } : {}),
    ...(input.householdGivingPrivacyMode !== undefined
      ? { householdGivingPrivacyMode: input.householdGivingPrivacyMode }
      : {}),
    ...(input.processingCostCoverageMode !== undefined ? { processingCostCoverageMode: input.processingCostCoverageMode } : {}),
    ...(input.processingCostCoveragePercentBps !== undefined
      ? { processingCostCoveragePercentBps: input.processingCostCoveragePercentBps }
      : {}),
    ...(input.processingCostCoverageFixedCents !== undefined
      ? { processingCostCoverageFixedCents: input.processingCostCoverageFixedCents }
      : {}),
  };
  const settings = await prisma.orgSettings.upsert({
    where: { organizationId: input.organizationId },
    create: { organizationId: input.organizationId, ...fields },
    update: fields,
  });

  const { createAuditEvent } = await import("@/lib/audit");
  await createAuditEvent({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    actorEmail: input.actorEmail ?? null,
    action:
      input.contributionsEnabled === undefined
        ? "giving.settings_updated"
        : input.contributionsEnabled
          ? "giving.module_enabled"
          : "giving.module_disabled",
    entityType: "org_settings",
    entityId: settings.id,
    metadata: {
      contributionsEnabled: settings.contributionsEnabled,
      householdGivingEnabled: settings.householdGivingEnabled,
      householdGivingPrivacyMode: settings.householdGivingPrivacyMode,
    },
  });
  return settings;
}

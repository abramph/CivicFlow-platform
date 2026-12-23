import { withApiErrorHandling } from "@/lib/api-route";
import { requirePermission } from "@/lib/auth-guards";
import { FinanceError } from "@/lib/finance-errors";
import { ensureContributionsEnabled, ensureGivingRecordsAccessible } from "@/lib/giving/module";
import { generateHouseholdStatement, generateStatement, statementExceptions } from "@/lib/giving/statements";
import { prisma } from "@/lib/prisma";
import { parseJsonBody, z } from "@/lib/validation";
import { inDays, todayIn, yearDays } from "@/lib/calendar-dates";
import { getOrganizationTimeZone } from "@/lib/organization-time";

/** GET /api/giving/statements?year= — admin list + §96 exception report. */
export async function GET(request: Request) {
  return withApiErrorHandling(async () => {
    const { organizationId } = await requirePermission("contributions:statements:generate", "throw");
    await ensureGivingRecordsAccessible(organizationId);
    const { searchParams } = new URL(request.url);
    const year = Number(searchParams.get("year")) || Number(todayIn(await getOrganizationTimeZone(organizationId)).slice(0, 4));

    const [statements, exceptions] = await Promise.all([
      prisma.contributionStatement.findMany({
        where: { organizationId, year },
        orderBy: [{ generatedAt: "desc" }],
        include: {
          member: { select: { firstName: true, lastName: true } },
          contributorUser: { select: { displayName: true, email: true } },
          household: { select: { name: true } },
        },
        take: 500,
      }),
      statementExceptions(organizationId, year),
    ]);
    return Response.json({
      ok: true,
      data: {
        year,
        exceptions,
        statements: statements.map((statement) => ({
          id: statement.id,
          memberId: statement.memberId,
          householdId: statement.householdId,
          subject: statement.household
            ? `${statement.household.name} (household)`
            : statement.member
              ? `${statement.member.firstName} ${statement.member.lastName}`.trim()
              : (statement.contributorUser?.displayName ?? statement.contributorUser?.email ?? "—"),
          version: statement.version,
          status: statement.status,
          total: Number(statement.totalAmount),
          contributionCount: statement.contributionCount,
          generatedAt: statement.generatedAt,
        })),
      },
    });
  });
}

const postSchema = z.object({
  year: z.number().int().min(2000).max(2100),
  /** Generate for every subject with eligible contributions. §95: this
   * PREPARES statements — it never emails anyone. */
  all: z.boolean().optional(),
  memberId: z.string().max(64).nullable().optional(),
  householdId: z.string().max(64).nullable().optional(),
  reason: z.string().max(500).nullable().optional(),
  /** Id of the statement being replaced, as shown in the list. */
  replaces: z.string().max(64).nullable().optional(),
});

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    const { organizationId, session } = await requirePermission("contributions:statements:generate", "throw");
    await ensureContributionsEnabled(organizationId);
    const input = await parseJsonBody(request, postSchema);
    const actor = { generatedByUserId: session.userId, generatedByEmail: session.userEmail };

    if (input.householdId) {
      const statement = await generateHouseholdStatement({
        organizationId,
        householdId: input.householdId,
        year: input.year,
        reason: input.reason ?? null,
        replacesId: input.replaces ?? null,
        ...actor,
      });
      return Response.json({ ok: true, data: { generated: 1, statementId: statement.id } }, { status: 201 });
    }

    if (input.memberId) {
      const member = await prisma.orgMember.findFirst({ where: { id: input.memberId, organizationId } });
      if (!member) return Response.json({ ok: false, error: "Member not found." }, { status: 404 });
      const statement = await generateStatement({
        organizationId,
        subject: { memberId: member.id, contributorUserId: member.userId },
        subjectName: `${member.firstName} ${member.lastName}`.trim(),
        year: input.year,
        reason: input.reason ?? null,
        replacesId: input.replaces ?? null,
        ...actor,
      });
      return Response.json({ ok: true, data: { generated: 1, statementId: statement.id } }, { status: 201 });
    }

    if (!input.all) return Response.json({ ok: false, error: "Provide memberId or all: true." }, { status: 400 });

    // Bulk: every member with eligible contributions in the year, skipping
    // subjects that already have a current statement (reissues are explicit).
    const timeZone = await getOrganizationTimeZone(organizationId);
    const memberIds = await prisma.contribution.findMany({
      where: {
        organizationId,
        voidedAt: null,
        statementEligible: true,
        memberId: { not: null },
        ...inDays("contributionDate", ...yearDays(input.year), timeZone),
      },
      select: { memberId: true },
      distinct: ["memberId"],
      take: 2000,
    });

    let generated = 0;
    let skipped = 0;
    for (const row of memberIds) {
      const existing = await prisma.contributionStatement.findFirst({
        where: { organizationId, year: input.year, memberId: row.memberId, status: "GENERATED" },
        select: { id: true },
      });
      if (existing) {
        skipped += 1;
        continue;
      }
      const member = await prisma.orgMember.findFirst({ where: { id: row.memberId!, organizationId } });
      if (!member) continue;
      try {
        await generateStatement({
          organizationId,
          subject: { memberId: member.id, contributorUserId: member.userId },
          subjectName: `${member.firstName} ${member.lastName}`.trim(),
          year: input.year,
          ...actor,
        });
      } catch (error) {
        // Everything this member gave was returned: there is nothing to state.
        if (error instanceof FinanceError && error.status === 404) continue;
        // Somebody issued this one meanwhile.
        if (error instanceof FinanceError && error.status === 409) {
          skipped += 1;
          continue;
        }
        throw error;
      }
      generated += 1;
    }
    return Response.json({ ok: true, data: { generated, skipped } }, { status: 201 });
  });
}

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * An ID of another organization's record is refused, and nothing is saved,
 * wherever a form or the API lets staff point at one. Real database.
 *
 *   DATABASE_URL="postgresql://…/<local test db>" HOA_RUN_DB_INTEGRATION_TEST=1 \
 *   npx vitest run src/lib/__tests__/cross-organization-references.integration.test.ts
 */
const RUN = Boolean(process.env.DATABASE_URL) && process.env.HOA_RUN_DB_INTEGRATION_TEST === "1";

const signedIn = vi.hoisted(() => ({ organizationId: "", userId: "" }));
vi.mock("@/lib/auth-guards", async (original) => ({
  ...(await original<object>()),
  requirePermission: async () => ({ organizationId: signedIn.organizationId, session: { userId: signedIn.userId, userEmail: "staff@example.test" }, can: () => true, role: "ORG_ADMIN" }),
}));
vi.mock("@/lib/rate-limit", () => ({ requireRateLimit: async () => null }));

describe.skipIf(!RUN)("references to another organization's records", () => {
  let prisma: (typeof import("@/lib/prisma"))["prisma"];
  const tag = `xorg${Date.now().toString(36)}`;
  let user: string;
  type Side = Awaited<ReturnType<typeof makeSide>>;
  let ours: Side;
  let theirs: Side;

  async function makeSide(name: string) {
    const { id: organizationId } = await prisma.organization.create({ data: { slug: `${tag}-${name}`, name: `Fictional ${name}`, primaryVertical: "PTA", billingExempt: true } });
    const own = { organizationId };
    const coordinator = await prisma.user.create({ data: { email: `${tag}-${name}@example.test`, passwordHash: "x" } });
    await prisma.organizationMembership.create({ data: { ...own, userId: coordinator.id, role: "ORG_ADMIN", status: "active" } });
    const grade = await prisma.ptaGrade.create({ data: { ...own, name: "3", sortOrder: 3 } });
    return {
      organizationId,
      coordinator: coordinator.id,
      meeting: (await prisma.meeting.create({ data: { ...own, title: `Secret meeting of ${name}`, meetingDate: new Date() } })).id,
      campaign: (await prisma.campaign.create({ data: { ...own, name: `Campaign ${name}` } })).id,
      event: (await prisma.event.create({ data: { ...own, title: `Event ${name}`, startAt: new Date() } })).id,
      category: (await prisma.category.create({ data: { ...own, name: `Category ${name}`, type: "EXPENDITURE" } })).id,
      method: (await prisma.paymentMethodConfig.create({ data: { ...own, method: "CASH", label: `Cash ${name}` } })).id,
      committee: (await prisma.ptaCommittee.create({ data: { ...own, name: `Committee ${name}` } })).id,
      document: (await prisma.governanceDocument.create({ data: { ...own, title: `Bylaws ${name}`, docType: "BYLAWS" } })).id,
      grade: grade.id,
      classroom: (await prisma.ptaClassroom.create({ data: { ...own, gradeId: grade.id, name: "3A", schoolYear: "2027-2028" } })).id,
      member: (await prisma.orgMember.create({ data: { ...own, firstName: "Dana", lastName: "Fictional", membershipStatus: "active" } })).id,
    };
  }

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    ({ prisma } = await import("@/lib/prisma"));
    user = (await prisma.user.create({ data: { email: `${tag}@example.test`, passwordHash: "x" } })).id;
    ours = await makeSide("ours");
    theirs = await makeSide("theirs");
    Object.assign(signedIn, { organizationId: ours.organizationId, userId: user });
  });
  afterAll(() => prisma?.$disconnect());

  const patch = (body: object) => new Request("https://portal.test/x", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const context = (id: string) => ({ params: Promise.resolve({ id }) });

  it("attendance page of a meeting", async () => {
    const page = (await import("@/app/meetings/[id]/attendance-session/page")).default;
    expect(JSON.stringify(await page(context(ours.meeting)))).toContain("Secret meeting of ours");
    const shown = JSON.stringify(await page(context(theirs.meeting)));
    expect(shown).toContain("Meeting not found");
    expect(shown).not.toContain("Secret meeting");
  });

  it("editing a payment link", async () => {
    const { PATCH } = await import("@/app/api/payment-links/[id]/route");
    const link = await prisma.paymentLink.create({ data: { organizationId: ours.organizationId, slug: `${tag}-link`, title: "Link" } });
    for (const field of ["campaign", "event"] as const) {
      expect((await PATCH(patch({ [`${field}Id`]: theirs[field] }), context(link.id))).status).toBe(400);
    }
    expect(await prisma.paymentLink.findUnique({ where: { id: link.id } })).toMatchObject({ campaignId: null, eventId: null });
    expect((await PATCH(patch({ campaignId: ours.campaign, eventId: ours.event }), context(link.id))).status).toBe(200);
    expect((await PATCH(patch({ campaignId: null }), context(link.id))).status).toBe(200);
    expect(await prisma.paymentLink.findUnique({ where: { id: link.id } })).toMatchObject({ campaignId: null, eventId: ours.event });
  });

  it("editing an expenditure", async () => {
    const { PATCH } = await import("@/app/api/expenditures/[id]/route");
    const row = await prisma.expenditure.create({ data: { organizationId: ours.organizationId, date: new Date(), amount: 10, description: "Paper" } });
    const fields = { categoryId: "category", paymentMethodId: "method", campaignId: "campaign", eventId: "event" } as const;
    for (const [field, kind] of Object.entries(fields)) {
      expect((await PATCH(patch({ [field]: theirs[kind], editReason: "Fix" }), context(row.id))).status, field).toBe(404);
      expect((await PATCH(patch({ [field]: ours[kind], editReason: "Fix" }), context(row.id))).status, field).toBe(200);
    }
    expect(await prisma.expenditure.findUnique({ where: { id: row.id } })).toMatchObject({
      categoryId: ours.category,
      paymentMethodId: ours.method,
      campaignId: ours.campaign,
      eventId: ours.event,
    });
  });

  it("the meeting of a message campaign", async () => {
    const { createCommunicationCampaign } = await import("@/lib/communication-campaign-mutations");
    const create = (meetingId: string) =>
      createCommunicationCampaign(ours.organizationId, { userId: user }, { title: "T", communicationType: "GENERAL", channel: "INTERNAL_LOG_ONLY", subject: "S", body: "B", meetingId });
    await expect(create(theirs.meeting)).rejects.toThrow("Meeting not found");
    expect(await prisma.communicationCampaign.count({ where: { organizationId: ours.organizationId } })).toBe(0);
    expect(await create(ours.meeting)).toMatchObject({ meetingId: ours.meeting });
    expect(await create("")).toMatchObject({ meetingId: null });
  });

  it("the committee and document of a PTA concern", async () => {
    const { createConcern, updateConcern } = await import("@/lib/labs/pta/concerns");
    const actor = { userId: user, canView: true, canManage: true, canAssign: true, canResolve: true };
    const organizationId = ours.organizationId;
    const concern = await createConcern({ organizationId, title: "T", description: "D", actor });
    const update = (input: object) => updateConcern({ organizationId, concernId: concern.id, actor, ...input });
    await expect(update({ assignedCommitteeId: theirs.committee })).rejects.toMatchObject({ code: "PTA_COMMITTEE_NOT_FOUND" });
    await expect(update({ applicableGovernanceDocumentId: theirs.document })).rejects.toMatchObject({ code: "PTA_VALIDATION_ERROR" });
    expect(await update({ status: "UNDER_REVIEW" })).toMatchObject({ assignedCommitteeId: null, applicableGovernanceDocumentId: null });
    expect(await update({ assignedCommitteeId: ours.committee, applicableGovernanceDocumentId: ours.document })).toMatchObject({ assignedCommitteeId: ours.committee });
    expect(await update({ assignedCommitteeId: null })).toMatchObject({ assignedCommitteeId: null });
  });

  it("the target grade and class of a student, before and after the batch is committed", async () => {
    const { correctProgressionRecord, saveProgressionException } = await import("@/lib/labs/pta/student-progression");
    const own = { organizationId: ours.organizationId };
    const [from, to] = await Promise.all(["2026-2027", "2027-2028"].map((label) => prisma.ptaSchoolYear.create({ data: { ...own, label } })));
    const household = await prisma.ptaHousehold.create({ data: { ...own, displayName: "Fictional", schoolYear: "2026-2027" } });
    const student = await prisma.ptaStudent.create({ data: { ...own, householdId: household.id, displayName: "Sam F." } });
    const batch = await prisma.ptaStudentProgressionBatch.create({ data: { ...own, fromSchoolYearId: from.id, toSchoolYearId: to.id, preparedByUserId: user, status: "PREVIEWED" } });
    const common = { ...own, batchId: batch.id, actorUserId: user };
    const save = (targetGradeId: string, targetClassroomId: string) =>
      saveProgressionException({ ...common, studentId: student.id, outcome: "RETAIN", targetGradeId, targetClassroomId });
    await expect(save(theirs.grade, ours.classroom)).rejects.toMatchObject({ code: "PTA_GRADE_NOT_FOUND" });
    await expect(save(ours.grade, theirs.classroom)).rejects.toMatchObject({ code: "PTA_CLASSROOM_NOT_FOUND" });
    const record = await save(ours.grade, ours.classroom);

    await prisma.ptaStudentProgressionBatch.update({ where: { id: batch.id }, data: { status: "COMMITTED" } });
    const correct = (targetGradeId: string, targetClassroomId: string) =>
      correctProgressionRecord({ ...common, recordId: record.id, outcome: "RETAIN", targetGradeId, targetClassroomId });
    await expect(correct(theirs.grade, ours.classroom)).rejects.toMatchObject({ code: "PTA_GRADE_NOT_FOUND" });
    await expect(correct(ours.grade, theirs.classroom)).rejects.toMatchObject({ code: "PTA_CLASSROOM_NOT_FOUND" });
    expect(await prisma.ptaStudentEnrollment.count({ where: { studentId: student.id } })).toBe(0);
    await correct(ours.grade, ours.classroom);
    expect(await prisma.ptaStudentEnrollment.findMany({ where: { studentId: student.id } })).toMatchObject([{ classroomId: ours.classroom }]);
  });

  it("the committee and coordinator of a volunteer opportunity", async () => {
    const { createPtaVolunteerOpportunity, updatePtaVolunteerOpportunity } = await import("@/lib/labs/pta/volunteers");
    const base = { organizationId: ours.organizationId, title: "Book fair", actorUserId: user };
    await expect(createPtaVolunteerOpportunity({ ...base, coordinatorUserId: theirs.coordinator })).rejects.toMatchObject({ code: "PTA_VALIDATION_ERROR" });
    const { id } = await createPtaVolunteerOpportunity({ ...base, coordinatorUserId: ours.coordinator });
    const update = (input: object) => updatePtaVolunteerOpportunity(ours.organizationId, id, input, user);
    await expect(update({ committeeId: theirs.committee })).rejects.toMatchObject({ code: "PTA_COMMITTEE_NOT_FOUND" });
    await expect(update({ coordinatorUserId: theirs.coordinator })).rejects.toMatchObject({ code: "PTA_VALIDATION_ERROR" });
    expect(await update({ committeeId: ours.committee })).toMatchObject({ committeeId: ours.committee, coordinatorUserId: ours.coordinator });
    expect(await update({ committeeId: null, coordinatorUserId: null })).toMatchObject({ committeeId: null, coordinatorUserId: null });
  });

  it("the buyout choice behind a volunteer-hours purchase", async () => {
    const { createVolunteerBuyoutCheckout, recordOfflineVolunteerBuyoutPurchase } = await import("@/lib/labs/pta/volunteer-hours/purchases");
    const day = 86_400_000;
    const [startsOn, endsOn] = [new Date(Date.now() - 30 * day), new Date(Date.now() + 30 * day)];
    const makeElection = async ({ organizationId }: Side) => {
      const household = await prisma.ptaHousehold.create({ data: { organizationId, displayName: "Buyers", schoolYear: "2026-2027" } });
      const period = await prisma.ptaVolunteerRequirementPeriod.create({
        data: { organizationId, name: "P", periodType: "SCHOOL_YEAR", startsOn, endsOn, timezone: "America/New_York", requiredMinutesDefault: 1200, status: "ACTIVE" },
      });
      await prisma.ptaVolunteerPricingWindow.create({
        data: { organizationId, periodId: period.id, name: "W", startAt: startsOn, endAt: endsOn, timezone: "America/New_York", rateType: "FULL_BUYOUT", amountCents: 25_000 },
      });
      const election = await prisma.ptaVolunteerBuyoutElection.create({
        data: {
          organizationId, requirementPeriodId: period.id, householdId: household.id, electionType: "FULL_BUYOUT", hoursElectedMinutes: 1200,
          quotedRateCents: 25_000, quotedTotalCents: 25_000, acknowledgedAt: new Date(), acknowledgedByUserId: user, ackVersion: "1",
        },
      });
      return { election: election.id, period: period.id, household: household.id };
    };
    const [own, foreign] = [await makeElection(ours), await makeElection(theirs)];
    const args = [ours.organizationId, own.period, own.household] as const;
    const offline = (electionId: string | null) =>
      recordOfflineVolunteerBuyoutPurchase(...args, { electionId, electionType: "FULL_BUYOUT", paymentMethod: "CHECK" }, { userId: user });
    await expect(offline(foreign.election)).rejects.toMatchObject({ code: "PTA_ELECTION_NOT_FOUND" });
    await expect(
      createVolunteerBuyoutCheckout(...args, { electionId: foreign.election, electionType: "FULL_BUYOUT" }, { userId: user })
    ).rejects.toMatchObject({ code: "PTA_ELECTION_NOT_FOUND" });
    expect(await prisma.ptaVolunteerBuyoutPurchase.count({ where: { organizationId: ours.organizationId } })).toBe(0);
    await offline(own.election);
    expect(await prisma.ptaVolunteerBuyoutPurchase.findMany({ where: { organizationId: ours.organizationId } })).toMatchObject([{ electionId: own.election }]);
  });

  it("the person responsible for a union deadline", async () => {
    const { addUnionCaseDeadline } = await import("@/lib/union/cases");
    const organizationId = ours.organizationId;
    const unionCase = await prisma.unionCase.create({
      data: { organizationId, memberOrgMemberId: ours.member, caseType: "GRIEVANCE", title: "T", description: "D", status: "ACTIVE" },
    });
    const add = (responsibleOrgMemberId?: string) =>
      addUnionCaseDeadline({ organizationId, caseId: unionCase.id, deadlineType: "FOLLOW_UP", dueAt: new Date("2099-01-01"), responsibleOrgMemberId, actorUserId: user });
    await expect(add(theirs.member)).rejects.toMatchObject({ code: "UNION_CASE_ASSIGNEE_NOT_FOUND" });
    expect(await prisma.unionCaseDeadline.count({ where: { organizationId } })).toBe(0);
    expect(await add(ours.member)).toMatchObject({ responsibleOrgMemberId: ours.member });
    expect(await add()).toMatchObject({ responsibleOrgMemberId: null });
  });
});

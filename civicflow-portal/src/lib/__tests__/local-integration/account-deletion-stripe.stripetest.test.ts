import fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import Stripe from "stripe";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  checkDryRunGuards,
  checkStaticGuards,
  confirmTestMode,
  redactDeep,
  redactSecrets,
} from "../../../../scripts/lib/stripe-qual-guards.mjs";

/**
 * STRIPE TEST-MODE qualification of account deletion with recurring gifts
 * (PR #210). Same pattern as account-deletion-db.localdb.test.ts — real local
 * PostgreSQL, real route handlers, real token and deletion code — but with
 * the REAL Stripe SDK talking to Stripe in TEST MODE instead of an in-memory
 * stand-in.
 *
 * It refuses to run unless every guard in scripts/lib/stripe-qual-guards.mjs
 * passes: sk_test_ key, STRIPE_TEST_QUAL=1, DATABASE_URL on localhost, and a
 * first read-only call (balance.retrieve) reporting livemode === false.
 * Without them the whole file is skipped. Use the runner:
 *   scripts/qualify-account-deletion-stripe.mjs
 *
 * What is real, and what is not:
 *  - REAL: every Stripe object (connected accounts, customers, subscriptions,
 *    invoices, events), every cancellation, and every state re-read from
 *    Stripe after the application acted.
 *  - REAL: the route handlers, token handling, deletion and webhook code.
 *  - REPLAYED LOCALLY: webhook deliveries. The harness fetches the real event
 *    objects Stripe generated (events.list on the right account), signs them
 *    with a locally chosen secret and hands them to the application's webhook
 *    route handlers in-process. Stripe did not push them.
 *  - SUBSTITUTED: sign-in. The two routes that need a session (member
 *    self-service, membership role change) get a session from the harness;
 *    authentication itself is not under test here.
 *  - RECORDED, NOT SENT: e-mail.
 *  - INSTRUMENTED: the Stripe client the deletion code obtains is the real
 *    one, wrapped only to record which subscription was sent to which
 *    account; for scenario 9 it is replaced by a real SDK client with a wrong
 *    key or an unreachable host.
 *  - Test connected accounts are CUSTOM accounts verified with Stripe's test
 *    values (the application creates STANDARD accounts, which cannot be
 *    onboarded without a browser). For direct charges with a Stripe-Account
 *    header the two behave the same.
 *
 * Synthetic data only: @example.org addresses, organizations named
 * "(fictional)". Every Stripe object is tagged metadata.unestra_qual_run.
 * Nothing printed or written contains a key, a webhook secret or a whole
 * Stripe object — ids, statuses and pass/fail only.
 *
 * QUAL_DRY_RUN=1 runs the database half only (no key, no network call).
 */

const dryGuard = checkDryRunGuards(process.env);
const realGuard = checkStaticGuards(process.env);
const DRY = dryGuard.ok;
const REAL = !DRY && realGuard.ok;
const API_VERSION = "2024-06-20" as const; // the version the application pins
const RUN = (process.env.QUAL_RUN_ID ?? `q${Date.now().toString(36)}`).replace(/[^A-Za-z0-9]/g, "");
const RUN_STARTED_AT = Math.floor(Date.now() / 1000) - 60;
const REPLAY_NOTE =
  "Webhook deliveries are REPLAYED LOCALLY: real Stripe event objects fetched with events.list, signed with a locally chosen secret and handed to the route handler in-process. They were not pushed by Stripe.";

if (DRY || REAL) {
  process.env.CIVICFLOW_USE_MEMORY_RATE_LIMITER = "1";
  // Locally chosen signing secrets for the replayed deliveries (the runner
  // normally provides random ones). They are not Stripe's secrets.
  process.env.STRIPE_WEBHOOK_SECRET ??= `whsec_local${RUN}platform`;
  process.env.STRIPE_CONNECT_WEBHOOK_SECRET ??= `whsec_local${RUN}connect`;
  delete process.env.ENABLE_EMAIL_SEND;
}
if (DRY) {
  // No key may exist in a dry run. The application's webhook routes need a
  // non-empty value only to construct an SDK object for signature checking.
  process.env.STRIPE_SECRET_KEY = "sk_test_dryRunPlaceholderNotAKey";
  delete process.env.STRIPE_TEST_SECRET_KEY;
}
if (REAL) {
  // The application's platform client (getStripe) and its test-mode
  // connected-account client (getStripeForMode("test")) both get the TEST key.
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_TEST_SECRET_KEY;
}

/* eslint-disable @typescript-eslint/no-explicit-any */

const h = vi.hoisted(() => {
  const codeOf = (error: unknown): string => {
    const e = error as { code?: unknown; type?: unknown; statusCode?: unknown } | null;
    if (e && typeof e.code === "string") return e.code;
    if (e && typeof e.type === "string") return e.type;
    if (e && typeof e.statusCode === "number") return `http_${e.statusCode}`;
    return "unknown_error";
  };
  const state = {
    dryRun: process.env.QUAL_DRY_RUN === "1",
    /** Scenario 9: hands the deletion code a different real SDK client. */
    clientOverride: null as null | (() => unknown),
    /** Every subscriptions.cancel / .retrieve the deletion code issued. */
    providerCalls: [] as { op: string; id: string; account: string; outcome: string }[],
    emails: [] as { kind: string; to: string }[],
    memberSession: null as null | { userId: string; organizationId: string; memberId: string },
    orgSession: null as null | { userId: string; userEmail: string; organizationId: string; role: string },
    codeOf,
    /** Records calls; the transport underneath is untouched. */
    instrument(client: any): any {
      const subscriptions = client.subscriptions;
      const recorded = (op: "cancel" | "retrieve") =>
        async (id: string, ...rest: unknown[]) => {
          const options = rest[rest.length - 1] as { stripeAccount?: string } | undefined;
          const entry = { op, id, account: options?.stripeAccount ?? "platform", outcome: "pending" };
          state.providerCalls.push(entry);
          try {
            const result = await subscriptions[op](id, ...rest);
            entry.outcome = String(result.status);
            return result;
          } catch (error) {
            entry.outcome = `error:${codeOf(error)}`;
            throw error;
          }
        };
      const subscriptionsProxy = new Proxy(subscriptions, {
        get(target, property) {
          if (property === "cancel" || property === "retrieve") return recorded(property);
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      return new Proxy(client, {
        get(target, property) {
          if (property === "subscriptions") return subscriptionsProxy;
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  };
  return state;
});

vi.mock("@/lib/giving/recurring-self-service", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/giving/recurring-self-service")>();
  return {
    ...original,
    getStripeForSchedule: async (schedule: { stripeConnectedAccountId: string | null }) => {
      if (h.dryRun) {
        throw Object.assign(new Error("dry run: the harness hands out no Stripe client"), { code: "qual_dry_run" });
      }
      const real = await original.getStripeForSchedule(schedule);
      const client = h.clientOverride ? h.clientOverride() : real.stripe;
      return { stripe: h.instrument(client), stripeAccountOptions: real.stripeAccountOptions };
    },
  };
});
vi.mock("@/lib/mail", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    sendEmail: async (input: { to: string }) => {
      h.emails.push({ kind: "notification", to: input.to });
    },
    sendAccountDeletionEmail: async (input: { to: string }) => {
      h.emails.push({ kind: "account_deletion_link", to: input.to });
    },
  };
});
// Integration: since fault 4, stopping one's own gift needs only the signed-in
// person (not a plan or a membership), so that route reads the session itself.
// The harness's member session stands in for the sign-in there too.
vi.mock("next-auth", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getServerSession: async () => (h.memberSession ? { userId: h.memberSession.userId } : null),
}));
vi.mock("@/lib/member-web-session", () => ({
  MEMBER_ORG_COOKIE: "cf_member_org",
  getMemberWebSession: async () => h.memberSession,
  requireMemberWebSession: async (organizationId: string) => {
    if (!h.memberSession || h.memberSession.organizationId !== organizationId) {
      const { ForbiddenError } = await import("@/lib/auth-guards");
      throw new ForbiddenError("No active member session for this organization");
    }
    return h.memberSession;
  },
}));
vi.mock("@/lib/auth-guards", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/auth-guards")>();
  return {
    ...original,
    requirePermission: async () => {
      if (!h.orgSession) throw new original.ForbiddenError("No qualification session");
      const s = h.orgSession;
      return {
        session: { userId: s.userId, userEmail: s.userEmail, organizationId: s.organizationId, role: s.role },
        organizationId: s.organizationId,
        role: s.role,
        can: () => true,
      };
    },
  };
});
vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

// ── results ────────────────────────────────────────────────────────────────

type Status = "PASS" | "FAIL" | "BLOCKED";
class Blocked extends Error {}

class Scenario {
  status: Status = "FAIL";
  blockedReason?: string;
  error?: string;
  ids: Record<string, unknown> = {};
  observed: Record<string, unknown> = {};
  checks: { name: string; ok: boolean; expected: unknown; actual: unknown }[] = [];
  notes: string[] = [];
  constructor(
    readonly id: string,
    readonly title: string,
    readonly exercises: string[]
  ) {}
  /** Soft assertion: recorded, never thrown, so one mismatch does not hide
   * the observations that follow it. */
  check(name: string, actual: unknown, expected: unknown) {
    this.checks.push({ name, ok: isDeepStrictEqual(actual, expected), expected, actual });
  }
  note(text: string) {
    this.notes.push(text);
  }
}

const scenarios: Scenario[] = [];
const report: Record<string, unknown> = {
  harness: "account-deletion-stripe",
  pullRequest: 210,
  mode: DRY ? "dry-run" : "stripe-test",
  runId: RUN,
  startedAt: new Date().toISOString(),
  webhookDelivery: DRY ? "none (dry run)" : REPLAY_NOTE,
};
let aborted: string | null = null;

function describeError(error: unknown): string {
  const e = error as { type?: unknown; code?: unknown; statusCode?: unknown; message?: unknown } | null;
  const parts = [typeof e?.type === "string" ? e.type : error instanceof Error ? error.name : "error"];
  if (typeof e?.code === "string") parts.push(`code=${e.code}`);
  if (typeof e?.statusCode === "number") parts.push(`http=${e.statusCode}`);
  const message = typeof e?.message === "string" ? e.message : String(error);
  return redactSecrets(`${parts.join(" ")}: ${message}`).slice(0, 600);
}

async function runScenario(
  ctx: { skip: () => void },
  id: string,
  title: string,
  exercises: string[],
  body: (sc: Scenario) => Promise<void>
) {
  const sc = new Scenario(id, title, exercises);
  scenarios.push(sc);
  try {
    if (aborted) throw new Error(aborted);
    await body(sc);
    sc.status = sc.checks.every((c) => c.ok) ? "PASS" : "FAIL";
  } catch (error) {
    if (error instanceof Blocked) {
      sc.status = "BLOCKED";
      sc.blockedReason = redactSecrets(error.message);
    } else {
      sc.status = "FAIL";
      sc.error = describeError(error);
    }
  } finally {
    h.clientOverride = null;
    h.memberSession = null;
    h.orgSession = null;
  }
  console.log(`[qual] ${sc.status} ${id} ${title}${sc.blockedReason ? ` — BLOCKED: ${sc.blockedReason}` : ""}`);
  if (sc.status === "BLOCKED") ctx.skip();
  if (sc.error) throw new Error(sc.error);
  expect(sc.checks.filter((c) => !c.ok).map((c) => ({ check: c.name, expected: c.expected, observed: c.actual }))).toEqual([]);
}

// ── application handles (loaded after the guards, never before) ────────────

let prisma: any;
const heldFor = async (userId: string) => {
  const r = await prisma.accountDeletionReview.findUnique({ where: { userId } });
  return r ? [r.status, ((r.issues as { category: string }[]) ?? []).map((i) => i.category).join(",")] : [null, null];
};
let createAccountDeletionToken: (userId: string) => Promise<string>;
let createAuditEvent: (input: Record<string, unknown>) => Promise<unknown>;
type Handler = (request: Request, context?: any) => Promise<Response>;
let confirmPOST: Handler;
let preflightPOST: Handler;
let requestPOST: Handler;
let platformWebhookPOST: Handler;
let connectWebhookPOST: Handler;
let myRecurringPATCH: Handler;
let membershipPATCH: Handler;

async function loadApplication() {
  ({ prisma } = await import("@/lib/prisma"));
  ({ createAccountDeletionToken } = await import("@/lib/auth-tokens"));
  ({ createAuditEvent } = (await import("@/lib/audit")) as any);
  ({ POST: confirmPOST } = await import("@/app/api/account/delete-confirm/route"));
  ({ POST: preflightPOST } = await import("@/app/api/account/delete-preflight/route"));
  ({ POST: requestPOST } = await import("@/app/api/account/delete-request/route"));
  ({ POST: platformWebhookPOST } = await import("@/app/api/webhooks/stripe/route"));
  ({ POST: connectWebhookPOST } = await import("@/app/api/webhooks/stripe-connect/route"));
  ({ PATCH: myRecurringPATCH } = (await import("@/app/api/giving/my-recurring/[scheduleId]/route")) as any);
  ({ PATCH: membershipPATCH } = (await import("@/app/api/organization-memberships/[id]/route")) as any);
}

let sequence = 0;
const next = () => ++sequence;
const freshIp = () => `198.51.100.${(next() % 250) + 1}`;

async function call(handler: Handler, body: unknown, options: { ip?: string; method?: string; context?: unknown } = {}) {
  const response = await handler(
    new Request("http://localhost/api/qualification", {
      method: options.method ?? "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": options.ip ?? freshIp() },
      body: JSON.stringify(body),
    }),
    options.context
  );
  let json: any = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  return { status: response.status, body: json ?? {} };
}

/** What a deletion response says, without names or free text. */
const brief = (r: { status: number; body: any }) => ({
  http: r.status,
  ok: r.body.ok ?? null,
  result: r.body.result ?? null,
  code: r.body.code ?? null,
  cancelledRecurringGifts: Array.isArray(r.body.cancelledRecurringGifts) ? r.body.cancelledRecurringGifts.length : null,
  failedRecurringGifts: Array.isArray(r.body.failedRecurringGifts) ? r.body.failedRecurringGifts.length : null,
  blockedByOrganizations: Array.isArray(r.body.blockedByOrganizations) ? r.body.blockedByOrganizations.length : null,
  mentionsProviderIds: /\b(sub|acct|cus|in|evt)_[A-Za-z0-9]{6,}/.test(JSON.stringify(r.body)),
});

// ── database fixtures (synthetic only) ─────────────────────────────────────

interface OrgFx {
  id: string;
  name: string;
  fundId: string;
  account: string | null;
}
interface UserFx {
  id: string;
  email: string;
  displayName: string;
  phone: string;
  firstName: string;
  members: Map<string, string>;
}
interface GiftFx {
  scheduleId: string;
  subId: string | null;
  /** The account the subscription REALLY lives on (null = platform). */
  account: string | null;
  customerId: string | null;
  orgId: string;
}

const FUND_NAME = "General Fund (fictional)";

async function ensureFund(organizationId: string): Promise<string> {
  const existing = await prisma.fund.findFirst({ where: { organizationId, name: FUND_NAME } });
  if (existing) return existing.id;
  return (await prisma.fund.create({ data: { organizationId, name: FUND_NAME } })).id;
}

async function makeOrg(label: string, account: string | null = null): Promise<OrgFx> {
  if (account) {
    // A connected account belongs to exactly one organization (unique). When
    // the owner supplies existing test accounts, an earlier run's
    // organization is reused rather than violating that.
    const row = await prisma.organizationStripeAccount.findUnique({ where: { stripeAccountId: account }, include: { organization: true } });
    if (row) return { id: row.organizationId, name: row.organization.name, fundId: await ensureFund(row.organizationId), account };
  }
  const name = `${label} (fictional) ${RUN}`;
  const org = await prisma.organization.create({
    // Giving is a church module (2026-12-18): these organizations are churches.
    data: { name, primaryVertical: "CHURCH", slug: `qual-${label.toLowerCase().replace(/\W+/g, "-")}-${RUN.toLowerCase()}-${next()}` },
  });
  if (account) {
    await prisma.organizationStripeAccount.create({
      data: {
        organizationId: org.id,
        stripeAccountId: account,
        accountMode: "test",
        onboardingStatus: "PAYMENTS_ENABLED",
        chargesEnabled: true,
        detailsSubmitted: true,
        connectedAt: new Date(),
      },
    });
  }
  return { id: org.id, name, fundId: await ensureFund(org.id), account };
}

async function makeUser(label: string): Promise<UserFx> {
  const n = next();
  const email = `${label}-${RUN.toLowerCase()}-${n}@example.org`;
  const displayName = `${label[0].toUpperCase()}${label.slice(1)} Example ${RUN}-${n} (fictional)`;
  const phone = `+1555${String(Date.now()).slice(-5)}${String(n % 100).padStart(2, "0")}`; // 555 numbers are fictional
  const user = await prisma.user.create({
    data: { email, displayName, phone, passwordHash: "not-a-real-hash", emailVerified: true },
  });
  return { id: user.id, email, displayName, phone, firstName: `Qual${RUN}n${n}`, members: new Map() };
}

/** Membership + the organization's own roster record linked to the login. */
async function join(user: UserFx, org: OrgFx, role = "MEMBER") {
  const membership = await prisma.organizationMembership.create({ data: { userId: user.id, organizationId: org.id, role, status: "active" } });
  const member = await prisma.orgMember.create({
    data: { organizationId: org.id, userId: user.id, firstName: user.firstName, lastName: "Example", email: user.email, phone: user.phone },
  });
  user.members.set(org.id, member.id);
  return { membershipId: membership.id as string, memberId: member.id as string };
}

const scheduleRow = (id: string) => prisma.recurringContributionSchedule.findUnique({ where: { id } });
const scheduleState = async (id: string) => {
  const row = await scheduleRow(id);
  return { status: row.status, cancelReason: row.cancelReason, nextContributionDate: row.nextContributionDate, cancelledAt: row.cancelledAt ? "set" : null };
};
const CANCELLED_BY_DELETION = { status: "CANCELLED", cancelReason: "account_deleted", nextContributionDate: null, cancelledAt: "set" };

async function userState(user: Pick<UserFx, "id">) {
  const row = await prisma.user.findUnique({ where: { id: user.id } });
  return {
    deleted: Boolean(row.deletedAt),
    emailAnonymized: row.email === `deleted-${user.id}@deleted.getunestra.com`,
    displayNameCleared: row.displayName === null,
    phoneCleared: row.phone === null,
    memberships: await prisma.organizationMembership.count({ where: { userId: user.id } }),
    deletionTokens: await prisma.accountVerificationToken.count({ where: { userId: user.id } }),
  };
}
const ANONYMIZED = { deleted: true, emailAnonymized: true, displayNameCleared: true, phoneCleared: true, memberships: 0, deletionTokens: 0 };
const untouched = (state: Awaited<ReturnType<typeof userState>>) =>
  !state.deleted && !state.emailAnonymized && !state.displayNameCleared && !state.phoneCleared;

const auditCount = (action: string, resourceId: string) => prisma.auditEvent.count({ where: { action, resourceId } });

/**
 * Where does this text still appear? Every text-like column of every table,
 * straight from the database. Returns table/column/row-count only.
 */
async function scanDatabaseFor(needle: string): Promise<{ table: string; column: string; rows: number }[]> {
  const columns: { table_name: string; column_name: string }[] = await prisma.$queryRawUnsafe(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
        AND data_type IN ('text', 'character varying', 'character', 'jsonb', 'json', 'ARRAY')
      ORDER BY table_name, ordinal_position`
  );
  const byTable = new Map<string, string[]>();
  for (const c of columns) byTable.set(c.table_name, [...(byTable.get(c.table_name) ?? []), c.column_name]);
  const pattern = `%${needle.replace(/[\\%_]/g, "\\$&")}%`;
  const hits: { table: string; column: string; rows: number }[] = [];
  for (const [table, names] of byTable) {
    const select = names.map((name, i) => `count(*) FILTER (WHERE "${name}"::text ILIKE $1) AS c${i}`).join(", ");
    const [row]: Record<string, bigint | number>[] = await prisma.$queryRawUnsafe(`SELECT ${select} FROM "${table}"`, pattern);
    names.forEach((name, i) => {
      const rows = Number(row[`c${i}`] ?? 0);
      if (rows > 0) hits.push({ table, column: name, rows });
    });
  }
  return hits;
}

/**
 * Tables the code says it keeps on purpose after a deletion
 * (src/lib/account-deletion.ts, "UNLINK but preserve" and "RETAIN untouched").
 * The harness reports what is retained; whether that is right is policy.
 */
const DOCUMENTED_AS_RETAINED = new Set([
  "OrgMember",
  "PtaHouseholdAdult",
  "AuditEvent",
  "Contribution",
  "ContributionAdjustment",
  "ContributionStatement",
  "Pledge",
  "RecurringContributionSchedule",
  "ReimbursementRequest",
  "PaymentReport",
  "Message",
  "ConversationParticipant",
]);

async function retentionInventory(user: UserFx) {
  const needles: Record<string, string> = { email: user.email, displayName: user.displayName, phone: user.phone, rosterFirstName: user.firstName };
  const personalData: { what: string; table: string; column: string; rows: number; documentedAsRetained: boolean }[] = [];
  for (const [what, needle] of Object.entries(needles)) {
    for (const hit of await scanDatabaseFor(needle)) {
      personalData.push({ what, ...hit, documentedAsRetained: DOCUMENTED_AS_RETAINED.has(hit.table) });
    }
  }
  const rowsStillReferencingUserId = await scanDatabaseFor(user.id);
  const row = await prisma.user.findUnique({ where: { id: user.id } });
  const userRow = {
    exists: Boolean(row),
    email: row.email === `deleted-${user.id}@deleted.getunestra.com` ? "deleted-<id>@deleted.getunestra.com" : "NOT ANONYMIZED",
    displayName: row.displayName === null ? null : "PRESENT",
    phone: row.phone === null ? null : "PRESENT",
    passwordHash: String(row.passwordHash).startsWith("deleted:") ? "unusable placeholder" : "UNCHANGED",
    emailVerified: row.emailVerified,
    phoneVerified: row.phoneVerified,
    mfaEnabled: row.mfaEnabled,
    mfaSecret: row.mfaSecret === null ? null : "PRESENT",
    mfaBackupCodes: row.mfaBackupCodes.length,
    deletedAt: row.deletedAt ? "set" : null,
  };
  return { userRow, rowsStillReferencingUserId, personalData };
}

// ── Stripe side (real mode only) ───────────────────────────────────────────

let stripe: Stripe;
const created = {
  accounts: [] as string[],
  customers: [] as { id: string; account: string | null }[],
  subscriptions: [] as { id: string; account: string | null }[],
  products: [] as { id: string; account: string | null }[],
};
const customerCache = new Map<string, { id: string; paymentMethod: string }>();
const productCache = new Map<string, string>();
const TAG = { unestra_qual_run: RUN };
const at = (account: string | null): Stripe.RequestOptions | undefined => (account ? { stripeAccount: account } : undefined);

let orgA: OrgFx;
let orgB: OrgFx;
let connectBlocked: string | null = null;

function qs(): Stripe {
  if (DRY || !stripe) throw new Error("The harness's Stripe client is not available (dry run or guards not passed).");
  return stripe;
}
function needConnect() {
  if (connectBlocked) throw new Blocked(connectBlocked);
}
/** Every object Stripe hands back must be a test-mode object. */
function assertTestObject<T>(object: T): T {
  if (object && typeof object === "object" && "livemode" in object && (object as { livemode?: unknown }).livemode !== false) {
    aborted = "REFUSING TO CONTINUE: Stripe returned an object that is not test mode.";
    throw new Error(aborted);
  }
  return object;
}

async function createConnectedAccount(label: string): Promise<string> {
  const account = await qs().accounts.create({
    type: "custom",
    country: "US",
    email: `connected-${label.toLowerCase()}-${RUN.toLowerCase()}@example.org`,
    business_type: "individual",
    capabilities: { card_payments: { requested: true }, transfers: { requested: true } },
    business_profile: { mcc: "8398", url: "https://accessible.stripe.com", product_description: "Synthetic qualification account (fictional)" },
    individual: {
      first_name: "Qualification",
      last_name: `Example${label}`,
      email: `connected-${label.toLowerCase()}-${RUN.toLowerCase()}@example.org`,
      phone: "0000000000",
      dob: { day: 1, month: 1, year: 1901 },
      address: { line1: "address_full_match", city: "San Francisco", state: "CA", postal_code: "94107", country: "US" },
      id_number: "000000000",
      ssn_last_4: "0000",
    },
    external_account: "btok_us_verified",
    tos_acceptance: { date: Math.floor(Date.now() / 1000), ip: "198.51.100.1" },
    metadata: { ...TAG, purpose: `Organization ${label} (fictional)` },
  });
  created.accounts.push(account.id);
  const deadline = Date.now() + 120_000;
  let current: Stripe.Account = account;
  while (!current.charges_enabled && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 4000));
    current = await qs().accounts.retrieve(account.id);
  }
  if (!current.charges_enabled) {
    throw new Blocked(
      `Connected account ${account.id} did not reach charges_enabled within 120 s using test verification values ` +
        `(disabled_reason=${current.requirements?.disabled_reason ?? "none"}; currently_due=${(current.requirements?.currently_due ?? []).join(",") || "none"}). ` +
        "Supply two charges-enabled TEST accounts in QUAL_CONNECTED_ACCOUNT_IDS instead."
    );
  }
  return account.id;
}

async function productFor(account: string | null): Promise<string> {
  const key = account ?? "platform";
  const cached = productCache.get(key);
  if (cached) return cached;
  const product = assertTestObject(await qs().products.create({ name: "Recurring gift (fictional qualification)", metadata: TAG }, at(account)));
  created.products.push({ id: product.id, account });
  productCache.set(key, product.id);
  return product.id;
}

/** A customer with a working test card, on the given account. */
async function customerFor(owner: { key: string; email: string; name: string }, account: string | null, extraMetadata: Record<string, string> = {}) {
  const key = `${owner.key}:${account ?? "platform"}`;
  const cached = customerCache.get(key);
  if (cached) return cached;
  const customer = assertTestObject(
    await qs().customers.create({ email: owner.email, name: owner.name, metadata: { ...TAG, ...extraMetadata } }, at(account))
  );
  created.customers.push({ id: customer.id, account });
  const method = await qs().paymentMethods.attach("pm_card_visa", { customer: customer.id }, at(account));
  const entry = { id: customer.id, paymentMethod: method.id };
  customerCache.set(key, entry);
  return entry;
}

async function createSubscription(input: { customer: { id: string; paymentMethod: string }; account: string | null; metadata: Record<string, string> }) {
  const subscription = assertTestObject(
    await qs().subscriptions.create(
      {
        customer: input.customer.id,
        default_payment_method: input.customer.paymentMethod,
        items: [{ price_data: { currency: "usd", product: await productFor(input.account), recurring: { interval: "month" }, unit_amount: 2500 } }],
        payment_behavior: "error_if_incomplete",
        metadata: { ...input.metadata, ...TAG },
      },
      at(input.account)
    )
  );
  created.subscriptions.push({ id: subscription.id, account: input.account });
  if (subscription.status !== "active") throw new Blocked(`Subscription ${subscription.id} was created with status ${subscription.status}, not active.`);
  return subscription;
}

/**
 * A recurring gift as the application would have it after a completed
 * checkout: our schedule row plus a real, active test subscription carrying
 * the same metadata the checkout route sets (giving-recurring, scheduleId,
 * organizationId). `account: null` is a legacy gift on the platform account.
 */
async function makeGift(o: { user: UserFx; org: OrgFx; account?: string | null; paused?: boolean; withoutStripe?: boolean }): Promise<GiftFx> {
  const account = o.account === undefined ? o.org.account : o.account;
  const schedule = await prisma.recurringContributionSchedule.create({
    data: {
      organizationId: o.org.id,
      contributorUserId: o.user.id,
      memberId: o.user.members.get(o.org.id) ?? null,
      fundId: o.org.fundId,
      amount: "25.00",
      frequency: "MONTHLY",
      status: "PENDING_SETUP",
    },
  });
  if (DRY || o.withoutStripe) {
    const subId = o.withoutStripe ? null : `sub_dryrun${RUN}n${next()}`;
    await prisma.recurringContributionSchedule.update({
      where: { id: schedule.id },
      data: {
        status: "ACTIVE",
        providerSubscriptionId: subId,
        stripeConnectedAccountId: account,
        providerAccountContext: account ? "CONNECTED_ACCOUNT_PAYMENT" : null,
        nextContributionDate: new Date(Date.now() + 7 * 86400_000),
      },
    });
    return { scheduleId: schedule.id, subId, account, customerId: null, orgId: o.org.id };
  }

  const customer = await customerFor({ key: o.user.id, email: o.user.email, name: o.user.displayName }, account, {
    product: "Unestra Giving",
    organizationId: o.org.id,
    userId: o.user.id,
  });
  if (account) {
    await prisma.organizationMemberStripeCustomer.upsert({
      where: { organizationId_userId_stripeConnectedAccountId: { organizationId: o.org.id, userId: o.user.id, stripeConnectedAccountId: account } },
      create: { organizationId: o.org.id, userId: o.user.id, memberId: o.user.members.get(o.org.id) ?? null, stripeConnectedAccountId: account, stripeCustomerId: customer.id },
      update: {},
    });
  } else {
    await prisma.givingCustomer.upsert({
      where: { organizationId_userId: { organizationId: o.org.id, userId: o.user.id } },
      create: { organizationId: o.org.id, userId: o.user.id, stripeCustomerId: customer.id },
      update: {},
    });
  }
  const subscription = await createSubscription({
    customer,
    account,
    metadata: {
      product: "Unestra Giving",
      paymentType: "giving-recurring",
      organizationId: o.org.id,
      scheduleId: schedule.id,
      givingFundId: o.org.fundId,
      ...(account ? { stripeConnectedAccountId: account } : {}),
    },
  });
  if (o.paused) await qs().subscriptions.update(subscription.id, { pause_collection: { behavior: "void" } }, at(account));
  await prisma.recurringContributionSchedule.update({
    where: { id: schedule.id },
    data: {
      status: o.paused ? "PAUSED" : "ACTIVE",
      pausedAt: o.paused ? new Date() : null,
      providerSubscriptionId: subscription.id,
      providerCustomerId: customer.id,
      stripeConnectedAccountId: account,
      providerAccountContext: account ? "CONNECTED_ACCOUNT_PAYMENT" : null,
      nextContributionDate: new Date(Date.now() + 30 * 86400_000),
    },
  });
  return { scheduleId: schedule.id, subId: subscription.id, account, customerId: customer.id, orgId: o.org.id };
}

/** Stripe's own word on a subscription, re-read on the account it lives on. */
async function stripeStatus(subId: string, account: string | null): Promise<string> {
  try {
    return (await qs().subscriptions.retrieve(subId, {}, at(account))).status;
  } catch (error) {
    return `error:${h.codeOf(error)}`;
  }
}
const stripeStatuses = (gifts: GiftFx[]) => Promise.all(gifts.map((g) => stripeStatus(g.subId as string, g.account)));
const giftIds = (gifts: GiftFx[]) => gifts.map((g) => ({ subscription: g.subId, account: g.account ?? "platform", schedule: g.scheduleId }));
const callsSince = (from: number, op?: string) => h.providerCalls.slice(from).filter((c) => !op || c.op === op);
const sentTo = (calls: { id: string; account: string }[]) => calls.map((c) => `${c.id}@${c.account}`).sort();
const expectedTargets = (gifts: GiftFx[]) => gifts.map((g) => `${g.subId}@${g.account ?? "platform"}`).sort();

function eventSubscriptionId(event: Stripe.Event): string | null {
  const object = event.data.object as unknown as Record<string, any>;
  if (object.object === "subscription") return object.id;
  if (object.object === "invoice") {
    if (typeof object.subscription === "string") return object.subscription;
    const nested = object.parent?.subscription_details?.subscription;
    return typeof nested === "string" ? nested : null;
  }
  return null;
}

/** The REAL events Stripe generated for one subscription, by type. Waits
 * briefly: events are written a moment after the API call returns. */
async function fetchEvents(subId: string, account: string | null, types: string[], waitMs = 45_000) {
  const found = new Map<string, Stripe.Event>();
  const deadline = Date.now() + waitMs;
  for (;;) {
    const page = await qs().events.list({ types, created: { gte: RUN_STARTED_AT }, limit: 100 }, at(account));
    for (const event of page.data) {
      if (eventSubscriptionId(event) === subId && !found.has(event.type)) found.set(event.type, event);
    }
    if (types.every((t) => found.has(t)) || Date.now() > deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

/**
 * Hands one event to the application's real webhook route with a valid
 * signature made from the locally chosen secret. For the Connect endpoint
 * Stripe adds a top-level `account` to what it delivers; the API's event
 * object may not carry it, so it is added here when missing (recorded).
 */
async function deliver(endpoint: "connect" | "platform", event: Stripe.Event | Record<string, unknown>, account: string | null = null) {
  const hadAccount = typeof (event as { account?: unknown }).account === "string";
  const body = endpoint === "connect" && !hadAccount && account ? { ...event, account } : event;
  const payload = JSON.stringify(body);
  const secret = endpoint === "connect" ? process.env.STRIPE_CONNECT_WEBHOOK_SECRET : process.env.STRIPE_WEBHOOK_SECRET;
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret: secret as string });
  const response = await (endpoint === "connect" ? connectWebhookPOST : platformWebhookPOST)(
    new Request(`http://localhost/api/webhooks/${endpoint === "connect" ? "stripe-connect" : "stripe"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "stripe-signature": signature, "x-forwarded-for": freshIp() },
      body: payload,
    })
  );
  const json = (await response.json().catch(() => ({}))) as { ok?: boolean; duplicate?: boolean; error?: string };
  return {
    event: String((event as { id?: unknown }).id),
    type: String((event as { type?: unknown }).type),
    endpoint,
    http: response.status,
    ok: json.ok ?? null,
    duplicate: json.duplicate ?? false,
    accountFieldAddedByHarness: endpoint === "connect" && !hadAccount,
    delivery: "replayed locally",
  };
}

async function cleanupStripe() {
  const done: { kind: string; id: string; account: string; result: string }[] = [];
  const uncleaned: { kind: string; id: string; account: string; reason: string }[] = [];
  const attempt = async (kind: string, id: string, account: string | null, action: () => Promise<string>) => {
    try {
      done.push({ kind, id, account: account ?? "platform", result: await action() });
    } catch (error) {
      // An object on an account the harness deleted is gone with it.
      if (h.codeOf(error) === "resource_missing") done.push({ kind, id, account: account ?? "platform", result: "already gone" });
      else uncleaned.push({ kind, id, account: account ?? "platform", reason: describeError(error) });
    }
  };
  for (const sub of created.subscriptions) {
    await attempt("subscription", sub.id, sub.account, async () => {
      const current = await stripe.subscriptions.retrieve(sub.id, {}, at(sub.account));
      if (current.status === "canceled" || current.status === "incomplete_expired") return current.status;
      return `${(await stripe.subscriptions.cancel(sub.id, {}, at(sub.account))).status} (cancelled by cleanup; was ${current.status})`;
    });
  }
  for (const customer of created.customers) {
    await attempt("customer", customer.id, customer.account, async () => ((await stripe.customers.del(customer.id, {}, at(customer.account))).deleted ? "deleted" : "not deleted"));
  }
  for (const product of created.products) {
    // A product that has had a price cannot be deleted; it is archived.
    await attempt("product", product.id, product.account, async () => ((await stripe.products.update(product.id, { active: false }, at(product.account))).active ? "still active" : "archived"));
  }
  for (const account of created.accounts) {
    await attempt("connected_account", account, account, async () => ((await stripe.accounts.del(account)).deleted ? "deleted" : "not deleted"));
  }
  return {
    summary: `${done.length} object(s) cleaned, ${uncleaned.length} not cleaned`,
    subscriptionsCancelledByCleanup: done.filter((d) => d.kind === "subscription" && d.result.includes("cancelled by cleanup")).map((d) => d.id),
    done,
    uncleaned,
  };
}

function writeResults() {
  const out = process.env.QUAL_RESULTS_OUT;
  report.finishedAt = new Date().toISOString();
  report.scenarios = scenarios;
  report.totals = {
    PASS: scenarios.filter((s) => s.status === "PASS").length,
    FAIL: scenarios.filter((s) => s.status === "FAIL").length,
    BLOCKED: scenarios.filter((s) => s.status === "BLOCKED").length,
  };
  if (out) fs.writeFileSync(out, `${JSON.stringify(redactDeep(report), null, 2)}\n`);
}

const T = { timeout: 300_000 };

// ═══ REAL STRIPE TEST MODE ═════════════════════════════════════════════════

describe.skipIf(!REAL)("account deletion with recurring gifts — REAL Stripe SDK, TEST MODE, local database", () => {
  beforeAll(async () => {
    const key = process.env.STRIPE_TEST_SECRET_KEY as string;
    const candidate = new Stripe(key, { apiVersion: API_VERSION, maxNetworkRetries: 1, timeout: 30_000 });
    // Guard (b): the FIRST call is read-only and must report test mode.
    const mode = await confirmTestMode(async () => ({ livemode: (await candidate.balance.retrieve()).livemode }));
    if (!mode.ok) {
      aborted = `REFUSED TO START: ${mode.message}`;
      throw new Error(aborted);
    }
    stripe = candidate;
    report.platformAccount = (await stripe.accounts.retrieve()).id;
    console.log(`[qual] run ${RUN}: test mode confirmed (livemode === false) on ${String(report.platformAccount)}. ${REPLAY_NOTE}`);

    await loadApplication();

    const supplied = (process.env.QUAL_CONNECTED_ACCOUNT_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    let accounts: string[] = [];
    try {
      if (supplied.length >= 2) {
        for (const id of supplied.slice(0, 2)) {
          const account = await stripe.accounts.retrieve(id);
          if (!account.charges_enabled) throw new Blocked(`Supplied connected account ${id} is not charges-enabled.`);
          accounts.push(account.id);
        }
        report.connectedAccounts = accounts.map((id) => ({ id, origin: "supplied (not deleted by cleanup)" }));
      } else {
        accounts = [await createConnectedAccount("A"), await createConnectedAccount("B")];
        report.connectedAccounts = accounts.map((id) => ({ id, origin: "created by this run" }));
      }
    } catch (error) {
      connectBlocked =
        error instanceof Blocked
          ? error.message
          : `Test connected accounts could not be created through the API: ${describeError(error)}. Supply two charges-enabled TEST accounts in QUAL_CONNECTED_ACCOUNT_IDS.`;
      report.connectedAccounts = { blocked: redactSecrets(connectBlocked) };
      accounts = [];
    }
    orgA = await makeOrg("Demo Church", accounts[0] ?? null);
    orgB = await makeOrg("Demo Community", accounts[1] ?? null);
  }, 420_000);

  afterAll(async () => {
    if (stripe) {
      try {
        report.cleanup = await cleanupStripe();
      } catch (error) {
        report.cleanup = { summary: "cleanup itself failed", error: describeError(error), uncleaned: [...created.subscriptions, ...created.customers].map((o) => ({ kind: "unknown", id: o.id, account: o.account ?? "platform", reason: "cleanup did not finish" })) };
      }
    }
    writeResults();
    await prisma?.$disconnect();
  }, 420_000);

  it("1. several recurring gifts across two organizations on two connected accounts", T, (ctx) =>
    runScenario(
      ctx,
      "1",
      "Deletion cancels every recurring gift at Stripe, each in its own connected account, then anonymizes",
      [
        "POST /api/account/delete-preflight",
        "POST /api/account/delete-confirm",
        "deleteUserAccountDetailed (src/lib/account-deletion.ts)",
        "cancelRecurringGiftsForAccountDeletion / cancelSubscriptionAtProvider (src/lib/giving/recurring-account-deletion.ts)",
        "getStripeForSchedule (src/lib/giving/recurring-self-service.ts) -> getStripeForMode('test')",
      ],
      async (sc) => {
        needConnect();
        const user = await makeUser("giver");
        await join(user, orgA);
        await join(user, orgB);
        const gifts = [
          await makeGift({ user, org: orgA }),
          await makeGift({ user, org: orgB }),
          await makeGift({ user, org: orgA, paused: true }),
          await makeGift({ user, org: orgB }),
        ];
        sc.ids = { user: user.id, gifts: giftIds(gifts) };
        sc.observed.stripeBefore = await stripeStatuses(gifts);
        sc.check("all four subscriptions active at Stripe before", sc.observed.stripeBefore, ["active", "active", "active", "active"]);

        const token = await createAccountDeletionToken(user.id);
        const pre = await call(preflightPOST, { token });
        sc.check("preflight", { http: pre.status, canDelete: pre.body.canDelete, gifts: pre.body.recurringGifts?.length }, { http: 200, canDelete: true, gifts: 4 });

        const from = h.providerCalls.length;
        const res = await call(confirmPOST, { token });
        sc.observed.confirm = brief(res);
        sc.check("confirm", { http: res.status, result: res.body.result, cancelled: res.body.cancelledRecurringGifts?.length }, { http: 200, result: "DELETED", cancelled: 4 });

        sc.observed.stripeAfter = await stripeStatuses(gifts);
        sc.check("every subscription canceled at Stripe (re-read from Stripe)", sc.observed.stripeAfter, ["canceled", "canceled", "canceled", "canceled"]);
        sc.observed.schedules = await Promise.all(gifts.map((g) => scheduleState(g.scheduleId)));
        sc.check("every schedule CANCELLED / account_deleted", sc.observed.schedules, gifts.map(() => CANCELLED_BY_DELETION));
        sc.observed.providerCalls = callsSince(from);
        sc.check("each cancellation sent once, in the schedule's own account", sentTo(callsSince(from, "cancel")), expectedTargets(gifts));
        sc.observed.user = await userState(user);
        sc.check("account anonymized, memberships and tokens removed", sc.observed.user, ANONYMIZED);
        sc.check(
          "one giving.recurring_cancelled audit event per gift",
          await Promise.all(gifts.map((g) => auditCount("giving.recurring_cancelled", g.scheduleId))),
          [1, 1, 1, 1]
        );
        sc.check("the link no longer works after deletion", (await call(confirmPOST, { token })).status, 400);
      }
    ));

  it("2. member cancels own recurring gift (self-service)", T, (ctx) =>
    runScenario(
      ctx,
      "2",
      "Self-service cancellation cancels at Stripe and locally",
      [
        "PATCH /api/giving/my-recurring/[scheduleId] (action: cancel) — session supplied by the harness",
        "cancelSchedule / authorizeOwnSchedule (src/lib/giving/recurring-self-service.ts)",
      ],
      async (sc) => {
        needConnect();
        const user = await makeUser("selfservice");
        const other = await makeUser("bystander");
        const { memberId } = await join(user, orgA);
        const { memberId: otherMemberId } = await join(other, orgA);
        const gift = await makeGift({ user, org: orgA });
        sc.ids = { user: user.id, gifts: giftIds([gift]) };
        const context = { params: Promise.resolve({ scheduleId: gift.scheduleId }) };
        const body = { organizationId: orgA.id, action: "cancel", reason: "other" };

        h.memberSession = { userId: other.id, organizationId: orgA.id, memberId: otherMemberId };
        const foreign = await call(myRecurringPATCH, body, { method: "PATCH", context });
        sc.check("another member cannot cancel it", { http: foreign.status, stripe: await stripeStatus(gift.subId as string, gift.account) }, { http: 404, stripe: "active" });

        h.memberSession = { userId: user.id, organizationId: orgA.id, memberId };
        const emailsBefore = h.emails.length;
        const res = await call(myRecurringPATCH, body, { method: "PATCH", context });
        sc.observed.cancel = { http: res.status, ok: res.body.ok ?? null };
        sc.check("cancel HTTP status", res.status, 200);
        sc.check("canceled at Stripe (re-read from Stripe)", await stripeStatus(gift.subId as string, gift.account), "canceled");
        sc.observed.schedule = await scheduleState(gift.scheduleId);
        sc.check("schedule CANCELLED locally with the member's reason", sc.observed.schedule, { ...CANCELLED_BY_DELETION, cancelReason: "other" });
        sc.check("audit event written", await auditCount("giving.recurring_cancelled", gift.scheduleId), 1);
        sc.check("one notification to the member (recorded, not sent)", h.emails.slice(emailsBefore), [{ kind: "notification", to: user.email }]);
        const again = await call(myRecurringPATCH, body, { method: "PATCH", context });
        sc.check("cancelling again is a no-op", { http: again.status, emails: h.emails.length - emailsBefore }, { http: 200, emails: 1 });
        sc.check("the member's account is untouched", untouched(await userState(user)), true);
      }
    ));

  it("3. the organization's own platform subscription is untouched by a member's deletion", T, (ctx) =>
    runScenario(
      ctx,
      "3",
      "Organization's Unestra plan (platform account) survives a member's deletion",
      ["POST /api/account/delete-confirm", "deleteUserAccountDetailed", "cancelRecurringGiftsForAccountDeletion (keyed by contributorUserId only)"],
      async (sc) => {
        needConnect();
        const user = await makeUser("planmember");
        await join(user, orgA);
        const gift = await makeGift({ user, org: orgA });
        const planCustomer = await customerFor({ key: `plan-${orgA.id}`, email: `billing-${RUN.toLowerCase()}@example.org`, name: orgA.name }, null, { product: "Unestra", organizationId: orgA.id });
        const plan = await createSubscription({ customer: planCustomer, account: null, metadata: { product: "Unestra", organizationId: orgA.id } });
        const planRow = await prisma.subscription.create({
          data: { organizationId: orgA.id, stripeCustomerId: planCustomer.id, stripeSubscriptionId: plan.id, status: "active", plan: "essential" },
        });
        sc.ids = { user: user.id, gifts: giftIds([gift]), planSubscription: plan.id, planAccount: "platform" };

        const from = h.providerCalls.length;
        const res = await call(confirmPOST, { token: await createAccountDeletionToken(user.id) });
        sc.observed.confirm = brief(res);
        sc.check("member deleted", { http: res.status, user: await userState(user) }, { http: 200, user: ANONYMIZED });
        sc.check("member's gift canceled at Stripe", await stripeStatus(gift.subId as string, gift.account), "canceled");
        sc.check("organization plan still active at Stripe (re-read from Stripe)", await stripeStatus(plan.id, null), "active");
        sc.check("organization plan row unchanged", (await prisma.subscription.findUnique({ where: { id: planRow.id } })).status, "active");
        sc.check("the plan subscription was never sent to Stripe by the deletion", callsSince(from).filter((c) => c.id === plan.id).length, 0);
        sc.check("the organization still exists and is active", (await prisma.organization.findUnique({ where: { id: orgA.id } })).status, "active");
        // The row is the harness's own; cleanup cancels the subscription.
        await prisma.subscription.delete({ where: { id: planRow.id } });
      }
    ));

  it("4. another member's recurring gift in the same organization is untouched", T, (ctx) =>
    runScenario(
      ctx,
      "4",
      "Another member's gift, same organization and connected account, survives",
      ["POST /api/account/delete-confirm", "cancelRecurringGiftsForAccountDeletion"],
      async (sc) => {
        needConnect();
        const leaving = await makeUser("leaving");
        const staying = await makeUser("staying");
        await join(leaving, orgA);
        await join(staying, orgA);
        const mine = await makeGift({ user: leaving, org: orgA });
        const theirs = await makeGift({ user: staying, org: orgA });
        sc.ids = { leaving: leaving.id, staying: staying.id, gifts: giftIds([mine, theirs]) };

        const from = h.providerCalls.length;
        const res = await call(confirmPOST, { token: await createAccountDeletionToken(leaving.id) });
        sc.observed.confirm = brief(res);
        sc.check("leaving member deleted", { http: res.status, user: await userState(leaving) }, { http: 200, user: ANONYMIZED });
        sc.observed.stripeAfter = await stripeStatuses([mine, theirs]);
        sc.check("Stripe: leaving member's canceled, the other still active", sc.observed.stripeAfter, ["canceled", "active"]);
        sc.check("database: the other member's schedule still ACTIVE", (await scheduleRow(theirs.scheduleId)).status, "ACTIVE");
        sc.check("only the leaving member's subscription was sent to Stripe", sentTo(callsSince(from)), expectedTargets([mine]));
        sc.check("the other member's account is untouched", untouched(await userState(staying)), true);
      }
    ));

  it("5. sole owner of an organization, then ownership transferred", T, (ctx) =>
    runScenario(
      ctx,
      "5",
      "Sole owner: what the application does, then transfer and retry with the same link",
      [
        "POST /api/account/delete-preflight",
        "POST /api/account/delete-confirm",
        "findSoleOwnerOrganizations (src/lib/account-deletion.ts)",
        "PATCH /api/organization-memberships/[id] (role: ORG_OWNER) — session supplied by the harness",
      ],
      async (sc) => {
        needConnect();
        const owned = await makeOrg("Demo Owned");
        const owner = await makeUser("owner");
        const successor = await makeUser("successor");
        await join(owner, owned, "ORG_OWNER");
        const successorMembership = await join(successor, owned, "ORG_ADMIN");
        await join(owner, orgA);
        const gift = await makeGift({ user: owner, org: orgA });
        sc.ids = { owner: owner.id, successor: successor.id, organization: owned.id, gifts: giftIds([gift]) };
        const token = await createAccountDeletionToken(owner.id);

        const pre = await call(preflightPOST, { token });
        sc.observed.preflightWhileSoleOwner = { http: pre.status, canDelete: pre.body.canDelete, blockedByOrganizations: pre.body.blockedByOrganizations?.length, recurringGifts: pre.body.recurringGifts?.length };
        sc.check("preflight says deletion is blocked by one organization", sc.observed.preflightWhileSoleOwner, { http: 200, canDelete: false, blockedByOrganizations: 1, recurringGifts: 1 });

        const from = h.providerCalls.length;
        const blocked = [await call(confirmPOST, { token }), await call(confirmPOST, { token })];
        sc.observed.confirmWhileSoleOwner = blocked.map(brief);
        sc.check("confirm is refused, twice, with SOLE_ORG_OWNER", blocked.map((r) => [r.status, r.body.code]), [[409, "SOLE_ORG_OWNER"], [409, "SOLE_ORG_OWNER"]]);
        sc.check("nothing was sent to Stripe while blocked", callsSince(from).length, 0);
        sc.check("gift still active at Stripe and locally", [await stripeStatus(gift.subId as string, gift.account), (await scheduleRow(gift.scheduleId)).status], ["active", "ACTIVE"]);
        sc.check("owner's account untouched", untouched(await userState(owner)), true);

        h.orgSession = { userId: owner.id, userEmail: owner.email, organizationId: owned.id, role: "ORG_OWNER" };
        const transfer = await call(membershipPATCH, { role: "ORG_OWNER" }, { method: "PATCH", context: { params: Promise.resolve({ id: successorMembership.membershipId }) } });
        h.orgSession = null;
        sc.observed.transfer = { via: "PATCH /api/organization-memberships/[id]", http: transfer.status, ok: transfer.body.ok ?? null, code: transfer.body.code ?? null };
        sc.check("ownership given to the successor through the application route", transfer.status, 200);
        sc.note("The application does not require the leaving owner to step down first: a second active ORG_OWNER is what lifts the block.");

        const done = await call(confirmPOST, { token });
        sc.observed.confirmAfterTransfer = brief(done);
        sc.check("the same link now completes the deletion", { http: done.status, user: await userState(owner) }, { http: 200, user: ANONYMIZED });
        sc.check("gift canceled at Stripe and locally", [await stripeStatus(gift.subId as string, gift.account), await scheduleState(gift.scheduleId)], ["canceled", CANCELLED_BY_DELETION]);
        const org = await prisma.organization.findUnique({ where: { id: owned.id } });
        const owners = await prisma.organizationMembership.findMany({ where: { organizationId: owned.id, role: "ORG_OWNER", status: "active" }, select: { userId: true } });
        sc.check("organization still active, owned by the successor only", { status: org.status, owners: owners.map((o: { userId: string }) => o.userId) }, { status: "active", owners: [successor.id] });
      }
    ));

  it("6. outstanding financial obligations", T, (ctx) =>
    runScenario(
      ctx,
      "6",
      "Unpaid dues and an open pledge: what preflight reports and whether deletion proceeds",
      ["POST /api/account/delete-preflight", "getAccountDeletionPreflight (src/lib/account-deletion.ts)", "POST /api/account/delete-confirm"],
      async (sc) => {
        needConnect();
        const user = await makeUser("obligations");
        const { memberId } = await join(user, orgA);
        const gift = await makeGift({ user, org: orgA });
        const duesAccount = await prisma.duesAccount.create({ data: { organizationId: orgA.id, name: `Annual dues (fictional) ${RUN}-${next()}`, memberId } });
        const charge = await prisma.duesCharge.create({
          data: { organizationId: orgA.id, memberId, duesAccountId: duesAccount.id, amountDue: "40.00", dueDate: new Date(Date.now() - 30 * 86400_000), status: "PENDING" },
        });
        const pledge = await prisma.pledge.create({
          data: { organizationId: orgA.id, memberId, contributorUserId: user.id, fundId: orgA.fundId, pledgedAmount: "500.00", status: "ACTIVE" },
        });
        sc.ids = { user: user.id, gifts: giftIds([gift]), duesCharge: charge.id, pledge: pledge.id };

        const token = await createAccountDeletionToken(user.id);
        const pre = await call(preflightPOST, { token });
        sc.observed.preflight = { http: pre.status, fields: Object.keys(pre.body).sort(), canDelete: pre.body.canDelete, recurringGifts: pre.body.recurringGifts?.length };
        sc.check(
          "preflight reports only sole-owner blocks and recurring gifts — no field for dues, pledges or invoices",
          sc.observed.preflight,
          { http: 200, fields: ["blockedByOrganizations", "canDelete", "ok", "recurringGifts"], canDelete: true, recurringGifts: 1 }
        );
        const res = await call(confirmPOST, { token });
        sc.observed.confirm = brief(res);
        sc.check("deletion proceeds despite the unpaid dues charge and open pledge", { http: res.status, user: await userState(user) }, { http: 200, user: ANONYMIZED });
        sc.check("gift canceled at Stripe", await stripeStatus(gift.subId as string, gift.account), "canceled");
        const chargeAfter = await prisma.duesCharge.findUnique({ where: { id: charge.id } });
        const pledgeAfter = await prisma.pledge.findUnique({ where: { id: pledge.id } });
        const memberAfter = await prisma.orgMember.findUnique({ where: { id: memberId } });
        sc.observed.after = {
          duesCharge: { status: chargeAfter.status, amountDue: String(chargeAfter.amountDue), stillOnRosterRecord: chargeAfter.memberId === memberId },
          pledge: { status: pledgeAfter.status, stillAttributedToDeletedUserId: pledgeAfter.contributorUserId === user.id },
          rosterRecord: { exists: Boolean(memberAfter), unlinkedFromLogin: memberAfter.userId === null },
        };
        sc.check(
          "the obligations stay on the organization's books, unchanged",
          sc.observed.after,
          {
            duesCharge: { status: "PENDING", amountDue: "40", stillOnRosterRecord: true },
            pledge: { status: "ACTIVE", stillAttributedToDeletedUserId: true },
            rosterRecord: { exists: true, unlinkedFromLogin: true },
          }
        );
        sc.note("The deletion preflight checks sole ownership and recurring gifts only. Unpaid dues, open pledges and invoices neither block deletion nor appear in the preflight; the pledge stays ACTIVE for an anonymized person. Whether that is the intended policy is for the owner.");
      }
    ));

  it("7. duplicate requests", T, (ctx) =>
    runScenario(
      ctx,
      "7",
      "Two concurrent confirmations with one token, and repeated deletion requests",
      ["POST /api/account/delete-confirm (x2, concurrent)", "POST /api/account/delete-request (repeated)", "createAccountDeletionToken (src/lib/auth-tokens.ts)", "requireRateLimit"],
      async (sc) => {
        needConnect();
        const user = await makeUser("race");
        await join(user, orgA);
        const gift = await makeGift({ user, org: orgA });
        sc.ids = { user: user.id, gifts: giftIds([gift]) };
        const token = await createAccountDeletionToken(user.id);
        const from = h.providerCalls.length;
        const pair = await Promise.all([call(confirmPOST, { token }), call(confirmPOST, { token })]);
        sc.observed.concurrentConfirm = pair.map(brief);
        sc.observed.providerCalls = callsSince(from);
        const statuses = pair.map((r) => r.status).sort();
        sc.check("at least one confirmation succeeds", statuses[0], 200);
        sc.check("the other one is 200 or a clean 4xx — never a 5xx", [200, 400, 404, 409].includes(statuses[1]), true);
        sc.check("no Stripe error or provider id surfaced in either response", pair.map((r) => brief(r).mentionsProviderIds), [false, false]);
        sc.check("deleted once: anonymized, gift canceled at Stripe and locally", [await userState(user), await stripeStatus(gift.subId as string, gift.account), await scheduleState(gift.scheduleId)], [ANONYMIZED, "canceled", CANCELLED_BY_DELETION]);
        sc.observed.cancelAuditEvents = await auditCount("giving.recurring_cancelled", gift.scheduleId);
        sc.observed.cancelCallsToStripe = callsSince(from, "cancel").length;
        sc.note("cancelCallsToStripe and cancelAuditEvents may be 2 when both requests pass the not-yet-deleted check: the second cancel is answered by Stripe with an error, re-read as canceled and treated as success.");

        const requester = await makeUser("requester");
        const ip = freshIp();
        const emailsBefore = h.emails.length;
        const requests = [];
        for (let i = 0; i < 6; i++) requests.push((await call(requestPOST, { email: requester.email }, { ip })).status);
        const sent = h.emails.slice(emailsBefore).filter((e) => e.kind === "account_deletion_link" && e.to === requester.email).length;
        sc.observed.repeatedRequests = { http: requests, emailsRecorded: sent, liveTokens: await prisma.accountVerificationToken.count({ where: { userId: requester.id, type: "account_deletion", usedAt: null } }) };
        sc.check("six requests for one address: three accepted, then rate-limited; three e-mails; one live link", sc.observed.repeatedRequests, { http: [200, 200, 200, 429, 429, 429], emailsRecorded: 3, liveTokens: 1 });
        sc.check("requester's account untouched", untouched(await userState(requester)), true);

        const gone = await call(requestPOST, { email: user.email });
        sc.check("a request for the deleted person's old address: generic answer, no e-mail", { http: gone.status, emails: h.emails.slice(emailsBefore).filter((e) => e.to === user.email).length }, { http: 200, emails: 0 });
      }
    ));

  it("8. partial failure, then repair and retry", T, (ctx) =>
    runScenario(
      ctx,
      "8",
      "One gift cannot be cancelled from the application's side; the others; the retry",
      ["POST /api/account/delete-confirm", "POST /api/account/delete-preflight", "cancelRecurringGiftsForAccountDeletion", "cancelSubscriptionAtProvider", "AccountDeletionError RECURRING_CANCELLATION_FAILED (src/lib/api-route.ts)"],
      async (sc) => {
        needConnect();
        const user = await makeUser("partial");
        await join(user, orgA);
        await join(user, orgB);
        const ok1 = await makeGift({ user, org: orgA });
        const bad = await makeGift({ user, org: orgA });
        const ok2 = await makeGift({ user, org: orgB });
        // The schedule is pointed at a connected account this platform cannot
        // reach, so Stripe refuses both the cancel and the re-read.
        const unreachable = `acct_1Qual${RUN}NoAccess`.slice(0, 21);
        await prisma.recurringContributionSchedule.update({ where: { id: bad.scheduleId }, data: { stripeConnectedAccountId: unreachable } });
        sc.ids = { user: user.id, gifts: giftIds([ok1, bad, ok2]), uncancellable: bad.subId, unreachableAccount: unreachable };

        const token = await createAccountDeletionToken(user.id);
        const from = h.providerCalls.length;
        const first = await call(confirmPOST, { token });
        sc.observed.firstAttempt = brief(first);
        sc.observed.firstAttemptProviderCalls = callsSince(from);
        sc.check("first attempt held for review: 409 DELETION_PENDING_RESOLUTION naming one gift", [first.status, first.body.ok, first.body.code, first.body.failedRecurringGifts?.length], [409, false, "DELETION_PENDING_RESOLUTION", 1]);
        sc.observed.firstAttemptReview = await heldFor(user.id);
        sc.check("a review record is pending", (await heldFor(user.id))[0], "PENDING_RESOLUTION");
        sc.check("the response carries no provider id", brief(first).mentionsProviderIds, false);
        sc.check("nothing reports completion: account intact", untouched(await userState(user)), true);
        sc.check("Stripe: the two cancellable gifts are canceled, the third is still active", await stripeStatuses([ok1, bad, ok2]), ["canceled", "active", "canceled"]);
        sc.check("database tells the same story", [(await scheduleRow(ok1.scheduleId)).status, (await scheduleRow(bad.scheduleId)).status, (await scheduleRow(ok2.scheduleId)).status], ["CANCELLED", "ACTIVE", "CANCELLED"]);
        sc.check("failure audited", await auditCount("giving.recurring_cancel_failed", bad.scheduleId), 1);
        const pre = await call(preflightPOST, { token });
        sc.check("the link is still valid and now lists only the remaining gift", { http: pre.status, gifts: pre.body.recurringGifts?.length }, { http: 200, gifts: 1 });

        await prisma.recurringContributionSchedule.update({ where: { id: bad.scheduleId }, data: { stripeConnectedAccountId: bad.account } });
        const retryFrom = h.providerCalls.length;
        const second = await call(confirmPOST, { token });
        sc.observed.retry = brief(second);
        sc.observed.retryProviderCalls = callsSince(retryFrom);
        sc.check("retry with the same link completes", { http: second.status, user: await userState(user) }, { http: 200, user: ANONYMIZED });
        sc.check("the repaired gift is canceled at Stripe", await stripeStatus(bad.subId as string, bad.account), "canceled");
        sc.check("the retry sent only the remaining gift to Stripe", sentTo(callsSince(retryFrom)), expectedTargets([bad]));
        sc.observed.retryReports = { cancelledRecurringGifts: second.body.cancelledRecurringGifts?.length };
        sc.note("The final 200 lists only the gift cancelled by the retry (cancelledRecurringGifts=1), not the two cancelled by the first attempt.");
      }
    ));

  it("9. Stripe API failure: wrong key, then no network", T, (ctx) =>
    runScenario(
      ctx,
      "9",
      "Deletion is refused and nothing is anonymized when Stripe rejects the key or cannot be reached",
      ["POST /api/account/delete-confirm", "cancelSubscriptionAtProvider (error classification)", "getStripeForSchedule — replaced for this scenario by a real SDK client with a wrong key / unreachable host"],
      async (sc) => {
        needConnect();
        const user = await makeUser("outage");
        await join(user, orgA);
        const gift = await makeGift({ user, org: orgA });
        sc.ids = { user: user.id, gifts: giftIds([gift]) };
        const token = await createAccountDeletionToken(user.id);
        // Syntactically a test key; not a credential of any account.
        const wrongKey = `sk_test_00000000QualWrongKey${RUN}`;
        const variants: [string, () => Stripe][] = [
          ["wrong sk_test_ key (sent to Stripe, rejected)", () => new Stripe(wrongKey, { apiVersion: API_VERSION, maxNetworkRetries: 0, timeout: 20_000 })],
          ["connection refused (SDK host 127.0.0.1:9)", () => new Stripe(wrongKey, { apiVersion: API_VERSION, host: "127.0.0.1", port: 9, protocol: "http", maxNetworkRetries: 0, timeout: 5000 })],
          ["timeout (SDK host 10.255.255.1, 3 s)", () => new Stripe(wrongKey, { apiVersion: API_VERSION, host: "10.255.255.1", maxNetworkRetries: 0, timeout: 3000 })],
        ];
        const outcomes: Record<string, unknown> = {};
        for (const [label, factory] of variants) {
          h.clientOverride = factory;
          const from = h.providerCalls.length;
          const res = await call(confirmPOST, { token });
          h.clientOverride = null;
          outcomes[label] = { confirm: brief(res), providerCalls: callsSince(from).map((c) => `${c.op}:${c.outcome}`) };
          sc.check(`${label}: held for review with 409 DELETION_PENDING_RESOLUTION`, [res.status, res.body.code], [409, "DELETION_PENDING_RESOLUTION"]);
          (outcomes[label] as Record<string, unknown>).review = await heldFor(user.id);
          sc.check(`${label}: review pending`, (await heldFor(user.id))[0], "PENDING_RESOLUTION");
          sc.check(`${label}: account not anonymized`, untouched(await userState(user)), true);
          sc.check(`${label}: subscription still active at Stripe, schedule still ACTIVE`, [await stripeStatus(gift.subId as string, gift.account), (await scheduleRow(gift.scheduleId)).status], ["active", "ACTIVE"]);
          sc.check(`${label}: nothing secret-shaped or provider-specific in the response`, brief(res).mentionsProviderIds || /sk_|api key|ECONN|ETIMEDOUT/i.test(JSON.stringify(res.body)), false);
        }
        sc.observed.failures = outcomes;
        const audits = await prisma.auditEvent.findMany({ where: { action: "giving.recurring_cancel_failed", resourceId: gift.scheduleId }, select: { after: true }, orderBy: { createdAt: "asc" } });
        sc.observed.auditedReasons = audits.map((a: { after: { reason?: string } | null }) => a.after?.reason ?? null);

        const done = await call(confirmPOST, { token });
        sc.observed.afterRecovery = brief(done);
        sc.check("once Stripe is reachable again the same link completes", { http: done.status, user: await userState(user), stripe: await stripeStatus(gift.subId as string, gift.account) }, { http: 200, user: ANONYMIZED, stripe: "canceled" });
      }
    ));

  it("10. already canceled, non-existent, and looked up on the wrong connected account", T, (ctx) =>
    runScenario(
      ctx,
      "10",
      "Subscriptions Stripe says are gone — and one that only LOOKS gone because it is read on the wrong account",
      ["POST /api/account/delete-confirm", "cancelSubscriptionAtProvider — the 'already_cancelled' and 'not_found' branches (src/lib/giving/recurring-account-deletion.ts)"],
      async (sc) => {
        needConnect();
        const user = await makeUser("stale");
        await join(user, orgA);
        const already = await makeGift({ user, org: orgA });
        await qs().subscriptions.cancel(already.subId as string, {}, at(already.account)); // cancelled directly at Stripe, behind the application's back
        const gone = await makeGift({ user, org: orgA, withoutStripe: true });
        const missingId = `sub_1Qual${RUN}DoesNotExist`.slice(0, 28);
        await prisma.recurringContributionSchedule.update({ where: { id: gone.scheduleId }, data: { providerSubscriptionId: missingId, stripeConnectedAccountId: orgA.account, providerAccountContext: "CONNECTED_ACCOUNT_PAYMENT" } });
        sc.ids = { user: user.id, alreadyCanceled: giftIds([already]), nonExistentSubscription: missingId };

        let from = h.providerCalls.length;
        const res = await call(confirmPOST, { token: await createAccountDeletionToken(user.id) });
        sc.observed.staleSubscriptions = { confirm: brief(res), providerCalls: callsSince(from).map((c) => `${c.op}:${c.id === missingId ? "non-existent" : "already-canceled"}:${c.outcome}`) };
        sc.check("already-canceled and non-existent subscriptions do not block deletion", { http: res.status, user: await userState(user) }, { http: 200, user: ANONYMIZED });
        sc.check("both schedules closed locally", [(await scheduleRow(already.scheduleId)).status, (await scheduleRow(gone.scheduleId)).status], ["CANCELLED", "CANCELLED"]);
        sc.check("Stripe still says canceled for the one that existed", await stripeStatus(already.subId as string, already.account), "canceled");

        // The suspected weakness: a LIVE subscription on account A whose
        // schedule row names account B. Read on B, Stripe answers "no such
        // subscription" — which must not be taken to mean it is gone.
        const victim = await makeUser("wrongaccount");
        await join(victim, orgA);
        const live = await makeGift({ user: victim, org: orgA });
        await prisma.recurringContributionSchedule.update({ where: { id: live.scheduleId }, data: { stripeConnectedAccountId: orgB.account } });
        (sc.ids as Record<string, unknown>).wrongAccount = { user: victim.id, subscription: live.subId, livesOn: live.account, scheduleSays: orgB.account, schedule: live.scheduleId };
        from = h.providerCalls.length;
        const wrong = await call(confirmPOST, { token: await createAccountDeletionToken(victim.id) });
        const stripeAfter = await stripeStatus(live.subId as string, live.account);
        const victimState = await userState(victim);
        sc.observed.wrongAccount = {
          confirm: brief(wrong),
          providerCalls: callsSince(from).map((c) => `${c.op}@${c.account === live.account ? "right-account" : "wrong-account"}:${c.outcome}`),
          stripeStatusOnTheAccountItLivesOn: stripeAfter,
          schedule: (await scheduleRow(live.scheduleId)).status,
          accountDeleted: victimState.deleted,
        };
        sc.check(
          "a live subscription must not survive a completed deletion (either it is canceled at Stripe, or the deletion is refused)",
          stripeAfter === "canceled" || (!victimState.deleted && wrong.status !== 200),
          true
        );
        if (stripeAfter !== "canceled" && victimState.deleted) {
          sc.note(
            "DEFECT CONFIRMED AGAINST STRIPE: the subscription is still chargeable on its real connected account while the account is anonymized and the schedule says CANCELLED. " +
              "cancelSubscriptionAtProvider treats resource_missing from the re-read as 'not_found' = success; on the wrong account every subscription is resource_missing. The harness cleanup cancels this subscription."
          );
        }
      }
    ));

  it("11. late webhooks after cancellation and after anonymization", T, (ctx) =>
    runScenario(
      ctx,
      "11",
      "Real Stripe events replayed late to the application's webhook routes",
      [
        "POST /api/webhooks/stripe-connect (connected-account events)",
        "POST /api/webhooks/stripe (platform events; legacy platform-account gift)",
        "syncScheduleFromSubscription / recordRecurringInvoicePaid / linkScheduleFromCheckout (src/lib/giving/recurring.ts)",
        "cancelSubscriptionLinkedToCancelledSchedule (src/lib/giving/recurring-account-deletion.ts)",
        "cancelSchedule (self-service, called directly)",
      ],
      async (sc) => {
        needConnect();
        sc.note(REPLAY_NOTE);
        const user = await makeUser("latehooks");
        await join(user, orgA);
        await join(user, orgB);
        const connected = await makeGift({ user, org: orgA });
        const legacy = await makeGift({ user, org: orgB, account: null }); // legacy gift on the platform account
        sc.ids = { user: user.id, gifts: giftIds([connected, legacy]) };
        const deliveries: unknown[] = [];
        const record = async (phase: string, endpoint: "connect" | "platform", event: Stripe.Event | undefined, type: string, account: string | null) => {
          if (!event) {
            deliveries.push({ phase, type, endpoint, obtained: false });
            return null;
          }
          const result = { phase, ...(await deliver(endpoint, event, account)) };
          deliveries.push(result);
          return result;
        };
        const contributionsFor = (scheduleId: string) =>
          prisma.contribution.findMany({ where: { recurringScheduleId: scheduleId }, select: { id: true, contributorUserId: true, contributorName: true, guestEmail: true, providerInvoiceId: true } });

        // Phase 1 — the member cancels the connected gift; the account lives on.
        const { cancelSchedule } = await import("@/lib/giving/recurring-self-service");
        await cancelSchedule({ organizationId: orgA.id, contributorUserId: user.id, scheduleId: connected.scheduleId, reason: "other" });
        const types = ["customer.subscription.created", "invoice.paid", "invoice.payment_succeeded", "customer.subscription.deleted"];
        const connectedEvents = await fetchEvents(connected.subId as string, connected.account, types);
        sc.observed.connectedEventsObtained = Object.fromEntries(types.map((t) => [t, connectedEvents.get(t)?.id ?? null]));
        const phase1 = [];
        for (const type of ["invoice.paid", "invoice.payment_succeeded", "customer.subscription.created", "customer.subscription.deleted"]) {
          phase1.push(await record("after the schedule was CANCELLED (account still active)", "connect", connectedEvents.get(type), type, connected.account));
        }
        sc.check("connected: the real subscription.deleted and invoice.paid events were obtained", [Boolean(connectedEvents.get("customer.subscription.deleted")), Boolean(connectedEvents.get("invoice.paid"))], [true, true]);
        sc.check("connected: every late delivery answered 200", phase1.filter(Boolean).map((r) => r?.http), phase1.filter(Boolean).map(() => 200));
        sc.check("connected: schedule stays CANCELLED with no next date", await scheduleState(connected.scheduleId), { ...CANCELLED_BY_DELETION, cancelReason: "other" });
        sc.observed.contributionsAfterPhase1 = (await contributionsFor(connected.scheduleId)).length;

        // Phase 2 — the account is deleted (this cancels the legacy gift).
        const res = await call(confirmPOST, { token: await createAccountDeletionToken(user.id) });
        sc.check("account deleted", { http: res.status, user: await userState(user), legacyAtStripe: await stripeStatus(legacy.subId as string, null) }, { http: 200, user: ANONYMIZED, legacyAtStripe: "canceled" });
        const legacyEvents = await fetchEvents(legacy.subId as string, null, types);
        sc.observed.platformEventsObtained = Object.fromEntries(types.map((t) => [t, legacyEvents.get(t)?.id ?? null]));
        const phase2 = [];
        for (const type of ["customer.subscription.created", "invoice.paid", "invoice.payment_succeeded", "customer.subscription.deleted"]) {
          phase2.push(await record("after the account was anonymized", "platform", legacyEvents.get(type), type, null));
        }
        const redelivered = await record("after the account was anonymized (second delivery of an event already processed)", "connect", connectedEvents.get("customer.subscription.deleted"), "customer.subscription.deleted", connected.account);
        sc.check("platform: the real subscription.deleted and invoice.paid events were obtained", [Boolean(legacyEvents.get("customer.subscription.deleted")), Boolean(legacyEvents.get("invoice.paid"))], [true, true]);
        sc.check("platform: every late delivery answered 200", phase2.filter(Boolean).map((r) => r?.http), phase2.filter(Boolean).map(() => 200));
        sc.check("a second delivery of the same event is recognised as a duplicate", redelivered ? [redelivered.http, redelivered.duplicate] : null, [200, true]);
        sc.check("both schedules stay CANCELLED", [(await scheduleRow(connected.scheduleId)).status, await scheduleState(legacy.scheduleId)], ["CANCELLED", CANCELLED_BY_DELETION]);
        sc.check("the account stays anonymized — nothing restored personal data", await userState(user), ANONYMIZED);

        const contributions = [...(await contributionsFor(connected.scheduleId)), ...(await contributionsFor(legacy.scheduleId))];
        sc.observed.contributionsRecordedFromLateInvoices = contributions.map((c: any) => ({
          id: c.id,
          invoice: c.providerInvoiceId,
          attributedToDeletedUserId: c.contributorUserId === user.id,
          contributorName: c.contributorName === null ? null : "PRESENT",
          guestEmail: c.guestEmail === null ? null : "PRESENT",
        }));
        sc.check("contributions recorded from late invoices carry the user id only — no name, no e-mail", contributions.every((c: any) => c.contributorName === null && c.guestEmail === null), true);
        sc.check("the person's e-mail and name are nowhere in the User table", [(await scanDatabaseFor(user.email)).filter((x) => x.table === "User"), (await scanDatabaseFor(user.displayName)).filter((x) => x.table === "User")], [[], []]);

        // checkout.session.completed — a real one needs a hosted Checkout page
        // completed in a browser, which this harness does not have.
        deliveries.push({ phase: "after the account was anonymized", type: "checkout.session.completed", obtained: false, reason: "A real checkout.session.completed requires completing a hosted Checkout page in a browser." });
        // Instead: a REAL new subscription for the already-CANCELLED schedule
        // (what a checkout finished after deletion would create), announced
        // with a locally BUILT payload. The Stripe side is real; the event is not.
        const customer = customerCache.get(`${user.id}:${connected.account}`) as { id: string; paymentMethod: string };
        const lateSub = await createSubscription({ customer, account: connected.account, metadata: { product: "Unestra Giving", paymentType: "giving-recurring", organizationId: orgA.id, scheduleId: connected.scheduleId } });
        const synthetic = {
          id: `evt_qualsynthetic${RUN}`,
          object: "event",
          type: "checkout.session.completed",
          account: connected.account,
          livemode: false,
          created: Math.floor(Date.now() / 1000),
          data: {
            object: {
              id: `cs_test_qualsynthetic${RUN}`,
              object: "checkout.session",
              mode: "subscription",
              payment_status: "paid",
              livemode: false,
              customer: customer.id,
              subscription: lateSub.id,
              metadata: { paymentType: "giving-recurring", organizationId: orgA.id, scheduleId: connected.scheduleId },
            },
          },
        };
        const late = { phase: "after the account was anonymized — SYNTHETIC payload, real subscription", ...(await deliver("connect", synthetic, connected.account)), syntheticPayload: true };
        deliveries.push(late);
        (sc.ids as Record<string, unknown>).lateCheckoutSubscription = lateSub.id;
        sc.check(
          "late checkout on a cancelled schedule (synthetic payload): handler 200, the new subscription is canceled at Stripe, schedule stays CANCELLED",
          [late.http, await stripeStatus(lateSub.id, connected.account), (await scheduleRow(connected.scheduleId)).status],
          [200, "canceled", "CANCELLED"]
        );
        sc.observed.deliveries = deliveries;
      }
    ));

  it("12. data retention after deletion", T, (ctx) =>
    runScenario(
      ctx,
      "12",
      "What remains for the deleted person, straight from the database",
      ["POST /api/account/delete-confirm", "deleteUserAccountDetailed — the anonymization transaction (src/lib/account-deletion.ts)", "POST /api/webhooks/stripe-connect (invoice.paid, to create a real financial record first)"],
      async (sc) => {
        needConnect();
        const user = await makeUser("retention");
        const { memberId } = await join(user, orgA);
        const gift = await makeGift({ user, org: orgA });
        sc.ids = { user: user.id, rosterRecord: memberId, gifts: giftIds([gift]), stripeCustomer: gift.customerId };
        // A financial record created the way production creates it.
        const events = await fetchEvents(gift.subId as string, gift.account, ["invoice.paid"]);
        const paid = events.get("invoice.paid");
        if (paid) sc.observed.invoicePaidDelivery = await deliver("connect", paid, gift.account);
        await prisma.pledge.create({ data: { organizationId: orgA.id, memberId, contributorUserId: user.id, fundId: orgA.fundId, pledgedAmount: "120.00", status: "ACTIVE" } });
        // An audit event of the kind every signed-in action writes (carries the e-mail).
        await createAuditEvent({ organizationId: orgA.id, actorUserId: user.id, actorEmail: user.email, action: "update", entityType: "profile", entityId: user.id, metadata: { qualification: RUN } });
        await createAccountDeletionToken(user.id);

        const before = await retentionInventory(user);
        sc.observed.personalDataBeforeDeletion = before.personalData;
        const res = await call(confirmPOST, { token: await createAccountDeletionToken(user.id) });
        sc.check("deleted", { http: res.status, user: await userState(user) }, { http: 200, user: ANONYMIZED });

        const after = await retentionInventory(user);
        sc.observed.userRowAfterDeletion = after.userRow;
        sc.observed.rowsStillReferencingTheUserId = after.rowsStillReferencingUserId;
        sc.observed.personalDataStillPresent = after.personalData;
        sc.check(
          "personal fields on the User row are cleared",
          after.userRow,
          { exists: true, email: "deleted-<id>@deleted.getunestra.com", displayName: null, phone: null, passwordHash: "unusable placeholder", emailVerified: false, phoneVerified: false, mfaEnabled: false, mfaSecret: null, mfaBackupCodes: 0, deletedAt: "set" }
        );
        sc.check(
          "no e-mail, name or phone of the person outside the tables the code documents as retained",
          after.personalData.filter((p) => !p.documentedAsRetained),
          []
        );
        const roster = await prisma.orgMember.findUnique({ where: { id: memberId } });
        sc.observed.rosterRecord = {
          unlinkedFromLogin: roster.userId === null,
          firstNameKept: roster.firstName === user.firstName,
          emailKept: roster.email === user.email,
          phoneKept: roster.phone === user.phone,
        };
        const customer = (await qs().customers.retrieve(gift.customerId as string, {}, at(gift.account))) as Stripe.Customer | Stripe.DeletedCustomer;
        sc.observed.stripeCustomerAfterDeletion = {
          id: customer.id,
          account: gift.account,
          deletedAtStripe: Boolean((customer as Stripe.DeletedCustomer).deleted),
          emailStillSet: Boolean((customer as Stripe.Customer).email),
          nameStillSet: Boolean((customer as Stripe.Customer).name),
        };
        sc.note("RETAINED BY DESIGN (reported, not judged): the organization's roster record (OrgMember) keeps the person's name, e-mail and phone with userId cleared; AuditEvent.actorEmail keeps the e-mail on events written before deletion; financial rows keep the anonymized user id. See observed.personalDataStillPresent for the exact table/column list.");
        sc.note("The application does not delete or scrub the Stripe customer: observed.stripeCustomerAfterDeletion says whether the e-mail and name are still held at Stripe on the connected account (the harness deletes its test customers in cleanup).");
      }
    ));
});

// ═══ DRY RUN — database half only; no key, no network ══════════════════════

describe.skipIf(!DRY)("account deletion qualification harness — DRY RUN (local database only, no Stripe, no network)", () => {
  beforeAll(async () => {
    await loadApplication();
    orgA = await makeOrg("Demo Church", `acct_dryrun${RUN}A`);
    orgB = await makeOrg("Demo Community", `acct_dryrun${RUN}B`);
  }, 120_000);

  afterAll(async () => {
    report.note = "DRY RUN. Nothing here is Stripe evidence: no key was read and no network call was made. It shows that the harness's database fixtures, session substitutes, e-mail recorder, webhook signing and results file work.";
    writeResults();
    await prisma?.$disconnect();
  });

  it("D1. seed helpers create the rows the scenarios rely on; preflight reads them", T, (ctx) =>
    runScenario(ctx, "D1", "Seed helpers and preflight", ["POST /api/account/delete-preflight", "harness fixtures"], async (sc) => {
      const user = await makeUser("giver");
      const a = await join(user, orgA);
      await join(user, orgB);
      const gifts = [await makeGift({ user, org: orgA }), await makeGift({ user, org: orgB })];
      const duesAccount = await prisma.duesAccount.create({ data: { organizationId: orgA.id, name: `Annual dues (fictional) ${RUN}-${next()}`, memberId: a.memberId } });
      await prisma.duesCharge.create({ data: { organizationId: orgA.id, memberId: a.memberId, duesAccountId: duesAccount.id, amountDue: "40.00", dueDate: new Date(), status: "PENDING" } });
      await prisma.pledge.create({ data: { organizationId: orgA.id, memberId: a.memberId, contributorUserId: user.id, fundId: orgA.fundId, pledgedAmount: "500.00", status: "ACTIVE" } });
      const plan = await prisma.subscription.create({ data: { organizationId: orgA.id, stripeCustomerId: `cus_dryrun${RUN}`, stripeSubscriptionId: `sub_dryrunplan${RUN}`, status: "active", plan: "essential" } });
      sc.ids = { user: user.id, organizations: [orgA.id, orgB.id], schedules: gifts.map((g) => g.scheduleId) };
      sc.check("organization rows carry their connected account in test mode", (await prisma.organizationStripeAccount.findMany({ where: { organizationId: { in: [orgA.id, orgB.id] } }, select: { accountMode: true, chargesEnabled: true } })), [{ accountMode: "test", chargesEnabled: true }, { accountMode: "test", chargesEnabled: true }]);
      sc.check("schedules are ACTIVE and attributed to their accounts", (await Promise.all(gifts.map((g) => scheduleRow(g.scheduleId)))).map((r) => [r.status, r.stripeConnectedAccountId]), [["ACTIVE", orgA.account], ["ACTIVE", orgB.account]]);
      const pre = await call(preflightPOST, { token: await createAccountDeletionToken(user.id) });
      sc.check("preflight", { http: pre.status, fields: Object.keys(pre.body).sort(), canDelete: pre.body.canDelete, gifts: pre.body.recurringGifts?.length }, { http: 200, fields: ["blockedByOrganizations", "canDelete", "ok", "recurringGifts"], canDelete: true, gifts: 2 });
      await prisma.subscription.delete({ where: { id: plan.id } });
    }));

  it("D2. with gifts and no Stripe client, deletion is refused and the account stays intact", T, (ctx) =>
    runScenario(ctx, "D2", "Refusal path without a provider", ["POST /api/account/delete-confirm", "cancelSubscriptionAtProvider (provider_unavailable)"], async (sc) => {
      const user = await makeUser("refused");
      await join(user, orgA);
      const gift = await makeGift({ user, org: orgA });
      const token = await createAccountDeletionToken(user.id);
      const res = await call(confirmPOST, { token });
      sc.observed.confirm = brief(res);
      sc.check("409 DELETION_PENDING_RESOLUTION", [res.status, res.body.code, res.body.failedRecurringGifts?.length], [409, "DELETION_PENDING_RESOLUTION", 1]);
      sc.observed.review = await heldFor(user.id);
      sc.check("account intact, schedule still ACTIVE, link still valid", [untouched(await userState(user)), (await scheduleRow(gift.scheduleId)).status, (await call(preflightPOST, { token })).status], [true, "ACTIVE", 200]);
      sc.check("no call reached a Stripe client", h.providerCalls.length, 0);
    }));

  it("D3. sole owner refused; ownership transferred through the application route; same link completes; retention inventory runs", T, (ctx) =>
    runScenario(ctx, "D3", "Sole owner, transfer, deletion without gifts, retention inventory", ["POST /api/account/delete-confirm", "PATCH /api/organization-memberships/[id]", "retention inventory (harness)"], async (sc) => {
      const owned = await makeOrg("Demo Owned");
      const owner = await makeUser("owner");
      const successor = await makeUser("successor");
      const ownerJoin = await join(owner, owned, "ORG_OWNER");
      const successorJoin = await join(successor, owned, "ORG_ADMIN");
      await createAuditEvent({ organizationId: owned.id, actorUserId: owner.id, actorEmail: owner.email, action: "update", entityType: "profile", entityId: owner.id, metadata: { qualification: RUN } });
      const token = await createAccountDeletionToken(owner.id);
      const blocked = await call(confirmPOST, { token });
      sc.check("refused while sole owner", [blocked.status, blocked.body.code, blocked.body.blockedByOrganizations?.length], [409, "SOLE_ORG_OWNER", 1]);
      h.orgSession = { userId: owner.id, userEmail: owner.email, organizationId: owned.id, role: "ORG_OWNER" };
      const transfer = await call(membershipPATCH, { role: "ORG_OWNER" }, { method: "PATCH", context: { params: Promise.resolve({ id: successorJoin.membershipId }) } });
      h.orgSession = null;
      sc.observed.transfer = { http: transfer.status, ok: transfer.body.ok ?? null, code: transfer.body.code ?? null };
      sc.check("transfer through the application route", transfer.status, 200);
      const done = await call(confirmPOST, { token });
      sc.check("same link completes", { http: done.status, user: await userState(owner) }, { http: 200, user: ANONYMIZED });
      const inventory = await retentionInventory(owner);
      sc.observed.userRowAfterDeletion = inventory.userRow;
      sc.observed.rowsStillReferencingTheUserId = inventory.rowsStillReferencingUserId;
      sc.observed.personalDataStillPresent = inventory.personalData;
      sc.check("nothing personal outside the documented tables", inventory.personalData.filter((p) => !p.documentedAsRetained), []);
      sc.check("the inventory finds what is known to be kept (roster record, audit e-mail)", [...new Set(inventory.personalData.map((p) => `${p.table}.${p.column}`))].sort(), ["AuditEvent.actorEmail", "OrgMember.email", "OrgMember.firstName", "OrgMember.phone"]);
      sc.check("roster record kept, unlinked", (await prisma.orgMember.findUnique({ where: { id: ownerJoin.memberId } })).userId, null);
    }));

  it("D4. repeated deletion requests: rate limit and e-mail recorder", T, (ctx) =>
    runScenario(ctx, "D4", "Repeated requests", ["POST /api/account/delete-request"], async (sc) => {
      const user = await makeUser("requester");
      const ip = freshIp();
      const before = h.emails.length;
      const statuses = [];
      for (let i = 0; i < 6; i++) statuses.push((await call(requestPOST, { email: user.email }, { ip })).status);
      sc.observed.http = statuses;
      sc.check("three accepted then rate-limited; three e-mails recorded (none sent); one live link", [statuses, h.emails.slice(before).filter((e) => e.to === user.email).length, await prisma.accountVerificationToken.count({ where: { userId: user.id, usedAt: null } })], [[200, 200, 200, 429, 429, 429], 3, 1]);
    }));

  it("D5. self-service route with a harness session (schedule without a provider subscription)", T, (ctx) =>
    runScenario(ctx, "D5", "Self-service route plumbing", ["PATCH /api/giving/my-recurring/[scheduleId]"], async (sc) => {
      const user = await makeUser("selfservice");
      const other = await makeUser("bystander");
      const mine = await join(user, orgA);
      const theirs = await join(other, orgA);
      const gift = await makeGift({ user, org: orgA, withoutStripe: true });
      const context = { params: Promise.resolve({ scheduleId: gift.scheduleId }) };
      const body = { organizationId: orgA.id, action: "cancel", reason: "other" };
      sc.check("no session: refused", (await call(myRecurringPATCH, body, { method: "PATCH", context })).status, 401);
      h.memberSession = { userId: other.id, organizationId: orgA.id, memberId: theirs.memberId };
      sc.check("someone else's session: 404", (await call(myRecurringPATCH, body, { method: "PATCH", context })).status, 404);
      h.memberSession = { userId: user.id, organizationId: orgA.id, memberId: mine.memberId };
      sc.check("own session, but Stripe can't confirm: never shown as cancelled", [(await call(myRecurringPATCH, body, { method: "PATCH", context })).status, (await scheduleRow(gift.scheduleId)).status], [503, "ACTIVE"]);
    }));

  it("D6. webhook signing and delivery plumbing with locally BUILT events (not Stripe events)", T, (ctx) =>
    runScenario(ctx, "D6", "Webhook route plumbing — synthetic payloads", ["POST /api/webhooks/stripe-connect", "POST /api/webhooks/stripe", "syncScheduleFromSubscription"], async (sc) => {
      const user = await makeUser("hooks");
      await join(user, orgA);
      await join(user, orgB);
      const connected = await makeGift({ user, org: orgA });
      const legacy = await makeGift({ user, org: orgB, account: null });
      const built = (n: string, subId: string | null) => ({
        id: `evt_dryrun${RUN}${n}`,
        object: "event",
        type: "customer.subscription.deleted",
        livemode: false,
        data: { object: { id: subId, object: "subscription", status: "canceled", metadata: { paymentType: "giving-recurring" } } },
      });
      const c = await deliver("connect", built("c", connected.subId), connected.account);
      const p = await deliver("platform", built("p", legacy.subId));
      const again = await deliver("connect", built("c", connected.subId), connected.account);
      sc.observed.deliveries = [c, p, again].map((d) => ({ ...d, syntheticPayload: true }));
      sc.check("signed deliveries accepted by both routes", [c.http, p.http], [200, 200]);
      sc.check("the Connect delivery needed the account field added", c.accountFieldAddedByHarness, true);
      sc.check("second delivery is a duplicate", [again.http, again.duplicate], [200, true]);
      sc.check("both schedules CANCELLED by the handlers", [(await scheduleRow(connected.scheduleId)).status, (await scheduleRow(legacy.scheduleId)).status], ["CANCELLED", "CANCELLED"]);
      // A late invoice for a cancelled schedule: recorded, never re-activated.
      const invoice = (n: string, subId: string | null) => ({
        id: `evt_dryrun${RUN}inv${n}`,
        object: "event",
        type: "invoice.paid",
        created: Math.floor(Date.now() / 1000),
        livemode: false,
        data: { object: { id: `in_dryrun${RUN}${n}`, object: "invoice", subscription: subId, amount_paid: 2500, currency: "usd", billing_reason: "subscription_create", lines: { data: [{ period: { end: Math.floor(Date.now() / 1000) + 30 * 86400 } }] } } },
      });
      const ci = await deliver("connect", invoice("c", connected.subId), connected.account);
      const pi = await deliver("platform", invoice("p", legacy.subId));
      const recorded = await prisma.contribution.findMany({ where: { recurringScheduleId: { in: [connected.scheduleId, legacy.scheduleId] } }, select: { contributorUserId: true, contributorName: true, guestEmail: true } });
      // Recorded, and Stripe is asked to come back: without a Stripe client nobody can see that the gift has stopped.
      sc.check("late invoice.paid: both routes ask for it again", [ci.http, pi.http], [500, 500]);
      sc.check("recorded against the user id only; schedules stay CANCELLED with no next date", [recorded, (await scheduleRow(connected.scheduleId)).status, (await scheduleRow(legacy.scheduleId)).nextContributionDate], [[1, 2].map(() => ({ contributorUserId: user.id, contributorName: null, guestEmail: null })), "CANCELLED", null]);
      const unsigned = await connectWebhookPOST(new Request("http://localhost/api/webhooks/stripe-connect", { method: "POST", headers: { "stripe-signature": "t=1,v1=00", "x-forwarded-for": freshIp() }, body: "{}" }));
      sc.check("a bad signature is rejected", unsigned.status, 400);
    }));

  it("D7. the harness's own Stripe client is unavailable in a dry run", () => {
    expect(() => qs()).toThrow(/not available/);
    expect(process.env.STRIPE_TEST_SECRET_KEY).toBeUndefined();
  });
});

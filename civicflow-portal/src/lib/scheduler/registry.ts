import type { JobHandler } from "./runner";

/**
 * The scheduled jobs. Handlers are imported lazily so that registering the
 * timer at start-up does not load every job's dependencies, and so that a
 * broken import in one job cannot stop the others.
 *
 * `communicates`: the job can send e-mail, SMS, push or WhatsApp messages.
 * Those jobs carry an age limit (`maxItemAgeHours`) so that enabling one can
 * never deliver a backlog that built up while nothing was running it.
 */
export interface JobDefinition {
  key: string;
  title: string;
  purpose: string;
  intervalSeconds: number;
  timeoutSeconds: number;
  maxAttempts: number;
  maxItemAgeHours: number | null;
  communicates: boolean;
  /** Irreversible effects other than communications (deletion, paid vendor calls). */
  caution: string | null;
  handler: JobHandler;
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const REPORT_EXPORT_BATCH_SIZE = 10;
export const REPORT_EXPORT_CLEANUP_BATCH_SIZE = 25;

export const JOB_DEFINITIONS: readonly JobDefinition[] = [
  {
    key: "reports",
    title: "Report exports",
    purpose: "Builds queued report exports and removes expired export files.",
    intervalSeconds: 5 * MINUTE,
    timeoutSeconds: 4 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: false,
    caution: null,
    handler: async () => {
      const { processQueuedReportExports } = await import("@/lib/reports");
      return processQueuedReportExports(REPORT_EXPORT_BATCH_SIZE, REPORT_EXPORT_CLEANUP_BATCH_SIZE);
    },
  },
  {
    key: "imports",
    title: "Member imports",
    purpose: "Analyses uploaded import files and continues imports larger than the first batch.",
    intervalSeconds: 2 * MINUTE,
    timeoutSeconds: 5 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: false,
    caution: "Continues import batches that are already waiting, whatever their age.",
    handler: async () => {
      const { processImportQueue } = await import("@/lib/imports/engine");
      return processImportQueue();
    },
  },
  {
    key: "reminders",
    title: "E-mail reminders and receipts",
    purpose: "Sends the e-mail reminders and receipts staff have queued.",
    intervalSeconds: 10 * MINUTE,
    timeoutSeconds: 5 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: 24,
    communicates: true,
    caution: null,
    handler: async ({ maxItemAgeHours }) => {
      const { processPendingReminderLogs } = await import("@/lib/reminders");
      return processPendingReminderLogs(100, { maxItemAgeHours });
    },
  },
  {
    key: "campaigns",
    title: "Scheduled campaigns",
    purpose: "Sends campaigns at their scheduled time and continues campaigns larger than one batch.",
    intervalSeconds: 5 * MINUTE,
    timeoutSeconds: 10 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: 24,
    communicates: true,
    caution: null,
    handler: async ({ maxItemAgeHours }) => {
      const { processScheduledCampaigns } = await import("@/lib/communication-campaigns");
      return processScheduledCampaigns(100, { maxItemAgeHours });
    },
  },
  {
    key: "sms-queue",
    title: "SMS retries",
    purpose: "Retries text messages marked for retry and parks attempts that expired.",
    intervalSeconds: 5 * MINUTE,
    timeoutSeconds: 4 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: true,
    caution: "Has no age limit of its own: review waiting retries before enabling.",
    handler: async () => {
      const { processRetryableSmsMessages } = await import("@/lib/sms-queue");
      return processRetryableSmsMessages();
    },
  },
  {
    key: "sms-usage-notifications",
    title: "SMS allowance warnings",
    purpose: "E-mails administrators when an organization reaches 50, 80, 90 or 100% of its SMS allowance.",
    intervalSeconds: HOUR,
    timeoutSeconds: 5 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: true,
    caution: "The first run e-mails every organization already past a threshold.",
    handler: async () => {
      const { notifyOrgAdminsOfSmsUsageThresholds } = await import("@/lib/sms-usage-notifications");
      return notifyOrgAdminsOfSmsUsageThresholds();
    },
  },
  {
    key: "hoa-violation-reminders",
    title: "HOA violation deadline reminders",
    purpose: "Reminds residents of a cure-by date in the next three days.",
    intervalSeconds: DAY,
    timeoutSeconds: 10 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: true,
    caution: null,
    handler: async () => {
      const { sendDeadlineReminders } = await import("@/lib/hoa/violations");
      return sendDeadlineReminders();
    },
  },
  {
    key: "union-case-deadline-reminders",
    title: "Union case deadline reminders",
    purpose: "Reminds the steward or representative of case deadlines that are near or recently passed.",
    intervalSeconds: DAY,
    timeoutSeconds: 10 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: 7 * 24,
    communicates: true,
    caution: null,
    handler: async ({ maxItemAgeHours }) => {
      const { sendUnionCaseDeadlineReminders } = await import("@/lib/union/cases");
      return sendUnionCaseDeadlineReminders(3, { maxItemAgeHours });
    },
  },
  {
    key: "volunteer-reminders",
    title: "PTA volunteer shift reminders",
    purpose: "E-mails volunteers about a shift in the next 48 hours.",
    intervalSeconds: HOUR,
    timeoutSeconds: 10 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: true,
    caution: null,
    handler: async () => {
      const { sendVolunteerRemindersAllOrganizations } = await import("@/lib/labs/pta/volunteer-reminders");
      return sendVolunteerRemindersAllOrganizations();
    },
  },
  {
    key: "volunteer-hours-notifications",
    title: "PTA volunteer-hours notices",
    purpose: "Deadline and rate-change notices for organizations that turned them on.",
    intervalSeconds: DAY,
    timeoutSeconds: 10 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: true,
    caution: "Part of a pilot programme: enable only with that programme's own roll-out decision.",
    handler: async () => {
      const { sendVolunteerHoursNotificationsAllOrganizations } = await import(
        "@/lib/labs/pta/volunteer-hours/notifications"
      );
      return sendVolunteerHoursNotificationsAllOrganizations();
    },
  },
  {
    key: "volunteer-payment-check",
    title: "PTA volunteer payments: check with Stripe",
    purpose: "Compares unfinished volunteer-hour payments with Stripe and credits any that were paid.",
    intervalSeconds: DAY,
    timeoutSeconds: 10 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: false,
    caution: "Never charges or refunds. A payment it finds is credited to the family.",
    handler: async () => {
      const { checkVolunteerPayments } = await import("@/lib/labs/pta/volunteer-hours/payment-check");
      return checkVolunteerPayments();
    },
  },
  {
    key: "meeting-intelligence",
    title: "Meeting recordings: transcription",
    purpose: "Submits queued recordings for transcription and collects finished transcripts.",
    intervalSeconds: 5 * MINUTE,
    timeoutSeconds: 5 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: false,
    caution: "Each submitted recording is a paid request to the transcription provider.",
    handler: async () => {
      const { processMeetingIntelligenceQueue } = await import("@/lib/labs/meeting-intelligence/worker");
      return processMeetingIntelligenceQueue();
    },
  },
  {
    key: "meeting-intelligence-retention",
    title: "Meeting recordings: 30-day deletion",
    purpose: "Deletes meeting recordings older than 30 days.",
    intervalSeconds: DAY,
    timeoutSeconds: 10 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: false,
    caution: "Deletes recordings permanently, up to 100 per run.",
    handler: async () => {
      const { runMeetingIntelligenceRetentionCleanup } = await import("@/lib/labs/meeting-intelligence/retention");
      return runMeetingIntelligenceRetentionCleanup();
    },
  },
  {
    key: "stripe-events",
    title: "Stripe event recovery",
    purpose: "Retries Stripe events that failed and picks up any from the last three days that never arrived, on Unestra's account and on each organization's connected account.",
    intervalSeconds: 15 * MINUTE,
    timeoutSeconds: 5 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: true,
    caution: "Records payments and updates plans from the events it recovers, and can send what those events send (receipts). Billing e-mails are only planned here; the billing-notices job sends them. Reads from Stripe; changes nothing there.",
    handler: async () => {
      const { retryFailedStripeEvents, recoverMissedPlatformEvents, recoverMissedConnectEvents } = await import("@/lib/stripe-webhooks/recovery");
      return { failed: await retryFailedStripeEvents(), missed: await recoverMissedPlatformEvents(), missedConnected: await recoverMissedConnectEvents() };
    },
  },
  {
    key: "billing-notices",
    title: "Subscription billing e-mails",
    purpose: "Sends the e-mails a failed subscription renewal leads to (failure, day 3, day 6, suspension, payment received) to owners and billing administrators, after checking the subscription with Stripe again.",
    intervalSeconds: 15 * MINUTE,
    timeoutSeconds: 5 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: 24,
    communicates: true,
    caution: "E-mails customers. Also needs BILLING_NOTICES_ENABLED=true; without it the job sends nothing. Reads from Stripe; changes nothing there.",
    handler: async () => {
      const { processDueBillingNotices } = await import("@/lib/billing/notices");
      return processDueBillingNotices();
    },
  },
  {
    key: "stripe-drift",
    title: "Stripe subscription check",
    purpose: "Compares every subscription with Stripe and reports differences. Changes nothing.",
    intervalSeconds: DAY,
    timeoutSeconds: 10 * MINUTE,
    maxAttempts: 3,
    maxItemAgeHours: null,
    communicates: false,
    caution: null,
    handler: async () => {
      const { reportSubscriptionDrift } = await import("@/lib/stripe-webhooks/recovery");
      return reportSubscriptionDrift();
    },
  },
];

export type JobKey = (typeof JOB_DEFINITIONS)[number]["key"];

export function getJobDefinition(key: string): JobDefinition | undefined {
  return JOB_DEFINITIONS.find((job) => job.key === key);
}

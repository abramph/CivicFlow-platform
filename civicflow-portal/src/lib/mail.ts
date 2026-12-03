import nodemailer from "nodemailer";
import { getServerEnv, isEmailSendEnabled } from "@/lib/env";
import { SUPPORT_EMAIL } from "@/lib/brand";
import { assertSafeEmailAddress, assertSafeHeaderValue, MailHeaderValidationError } from "@/lib/mail-header-safety";

/** Never log a complete recipient address — just enough to correlate log
 * lines with a support ticket without exposing PII in shared logs/Sentry. */
function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return "***";
  const maskedLocal = local.length <= 2 ? local[0] + "*" : local.slice(0, 2) + "***";
  return `${maskedLocal}@${domain}`;
}

type SendEmailInput = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: Array<{
    filename: string;
    content: Buffer | string;
    contentType?: string;
  }>;
};

let cachedTransporter: nodemailer.Transporter | null = null;

function getTransporter() {
  if (cachedTransporter) return cachedTransporter;
  const env = getServerEnv();

  cachedTransporter = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT),
    secure: Number(env.SMTP_PORT) === 465,
    auth: {
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
    },
  });

  return cachedTransporter;
}

export async function sendEmail(input: SendEmailInput) {
  // Security Patch A -- validated before anything else in this function
  // touches input.* (including the "safe dev mode" log line below), so no
  // caller can construct a message -- or even a log line -- carrying a
  // header-injection payload. See mail-header-safety.ts's module comment
  // for the advisories this addresses. Malicious input itself is never
  // logged; only that validation failed.
  try {
    assertSafeEmailAddress("to", input.to);
    assertSafeHeaderValue("subject", input.subject);
    if (input.attachments) {
      for (const attachment of input.attachments) {
        assertSafeHeaderValue("attachment filename", attachment.filename);
        if (attachment.contentType) {
          assertSafeHeaderValue("attachment content type", attachment.contentType);
        }
      }
    }
  } catch (error) {
    if (error instanceof MailHeaderValidationError) {
      console.error(JSON.stringify({ event: "brevo_request_rejected_invalid_header", reason: error.message }));
    }
    throw error;
  }

  const env = getServerEnv();
  const maskedTo = maskEmail(input.to);

  // Safe dev mode: never send emails unless explicitly enabled.
  if (!isEmailSendEnabled()) {
    console.log(JSON.stringify({ event: "brevo_request_skipped", to: maskedTo, reason: "ENABLE_EMAIL_SEND is not enabled" }));
    return {
      sent: false,
      skipped: true,
      reason: "ENABLE_EMAIL_SEND is not enabled",
    };
  }

  console.log(JSON.stringify({ event: "brevo_request_started", to: maskedTo, subject: input.subject }));

  const transporter = getTransporter();
  try {
    const result = await transporter.sendMail({
      from: env.FROM_EMAIL,
      // Every automated send shares one Reply-To so a member replying to a
      // notification (which sends FROM a no-reply-style address) lands in the
      // monitored support inbox instead of bouncing or going nowhere.
      replyTo: SUPPORT_EMAIL,
      to: input.to,
      subject: input.subject,
      text: input.text,
      html: input.html,
      attachments: input.attachments,
    } as nodemailer.SendMailOptions);

    const messageId = (result as { messageId?: string }).messageId;
    const accepted = (result as { accepted?: string[] }).accepted?.length ?? 0;
    const rejected = (result as { rejected?: string[] }).rejected?.length ?? 0;
    console.log(JSON.stringify({ event: "brevo_request_accepted", to: maskedTo, messageId, accepted, rejected }));

    return { sent: true, skipped: false, messageId };
  } catch (error) {
    const err = error as { code?: string; responseCode?: number; response?: string; command?: string };
    console.error(JSON.stringify({
      event: "brevo_request_rejected",
      to: maskedTo,
      code: err.code,
      responseCode: err.responseCode,
      command: err.command,
      // SMTP response text from the provider — safe to log (never contains
      // secrets), and is exactly what tells us *why* Brevo rejected the send.
      response: err.response?.slice(0, 300),
    }));
    throw error;
  }
}

export async function sendReceiptEmail(params: {
  to: string;
  receiptNumber: string;
  amount: string;
  date: string;
  downloadUrl?: string;
}) {
  const subject = `Your Unestra Receipt ${params.receiptNumber}`;
  const text = [
    `Receipt Number: ${params.receiptNumber}`,
    `Amount: ${params.amount}`,
    `Date: ${params.date}`,
    params.downloadUrl ? `Download: ${params.downloadUrl}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return sendEmail({
    to: params.to,
    subject,
    text,
  });
}

export async function sendReminderEmail(params: {
  to: string;
  reminderType: string;
  subject?: string;
  body: string;
}) {
  return sendEmail({
    to: params.to,
    subject: params.subject ?? `Unestra Reminder: ${params.reminderType}`,
    text: params.body,
  });
}

export async function sendVerificationEmail(params: { to: string; verifyUrl: string }) {
  const subject = "Verify your Unestra email address";
  const text = [
    "Welcome to Unestra!",
    "",
    "Click the link below to verify your email address. The link expires in 24 hours.",
    "",
    params.verifyUrl,
    "",
    "If you did not create a Unestra account, you can safely ignore this email.",
  ].join("\n");
  const html = `
    <p>Welcome to <strong>Unestra</strong>!</p>
    <p>Click the button below to verify your email address. The link expires in 24 hours.</p>
    <p style="margin:24px 0">
      <a href="${params.verifyUrl}" style="background:#059669;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;font-weight:600">
        Verify Email Address
      </a>
    </p>
    <p style="color:#6b7280;font-size:13px">Or copy this link: ${params.verifyUrl}</p>
    <p style="color:#6b7280;font-size:13px">If you did not create a Unestra account, you can safely ignore this email.</p>
  `.trim();
  return sendEmail({ to: params.to, subject, text, html });
}

export async function sendAccountDeletionEmail(params: { to: string; confirmUrl: string }) {
  const subject = "Confirm account deletion — Unestra";
  const text = [
    "You (or someone with access to this email address) requested to permanently delete your Unestra account.",
    "",
    "This does not delete any organization you belong to, or its records — only your own personal login and profile data.",
    "",
    "If you have set up recurring gifts through Unestra, they will be cancelled when you confirm. Payments already made are not refunded. The confirmation page lists any recurring gifts before anything is deleted.",
    "",
    "Click the link below to confirm. The link expires in 30 minutes.",
    "",
    params.confirmUrl,
    "",
    "If you did not request this, you can safely ignore this email — your account will not be affected.",
  ].join("\n");
  const html = `
    <p>You (or someone with access to this email address) requested to permanently delete your <strong>Unestra</strong> account.</p>
    <p>This does not delete any organization you belong to, or its records — only your own personal login and profile data.</p>
    <p>If you have set up recurring gifts through Unestra, they will be cancelled when you confirm. Payments already made are not refunded. The confirmation page lists any recurring gifts before anything is deleted.</p>
    <p>Click the button below to confirm. The link expires in 30 minutes.</p>
    <p style="margin:24px 0">
      <a href="${params.confirmUrl}" style="background:#dc2626;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;font-weight:600">
        Confirm Account Deletion
      </a>
    </p>
    <p style="color:#6b7280;font-size:13px">Or copy this link: ${params.confirmUrl}</p>
    <p style="color:#6b7280;font-size:13px">If you did not request this, you can safely ignore this email — your account will not be affected.</p>
  `.trim();
  return sendEmail({ to: params.to, subject, text, html });
}

export async function sendPasswordResetEmail(params: { to: string; resetUrl: string }) {
  const subject = "Reset your Unestra password";
  const text = [
    "You requested a password reset for your Unestra account.",
    "",
    "Click the link below to set a new password. The link expires in 30 minutes.",
    "",
    params.resetUrl,
    "",
    "If you did not request a password reset, you can safely ignore this email.",
  ].join("\n");
  const html = `
    <p>You requested a password reset for your <strong>Unestra</strong> account.</p>
    <p>Click the button below to set a new password. The link expires in 30 minutes.</p>
    <p style="margin:24px 0">
      <a href="${params.resetUrl}" style="background:#059669;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;font-weight:600">
        Reset Password
      </a>
    </p>
    <p style="color:#6b7280;font-size:13px">Or copy this link: ${params.resetUrl}</p>
    <p style="color:#6b7280;font-size:13px">If you did not request a password reset, you can safely ignore this email.</p>
  `.trim();
  return sendEmail({ to: params.to, subject, text, html });
}

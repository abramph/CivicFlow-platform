/**
 * Every page that works without signing in. Anything not listed sends a
 * signed-out visitor to the sign-in page before the page itself runs. A new
 * public page must be added here and to the list in `proxy.test.ts`, so opening
 * one to the world is always a deliberate, reviewed change.
 */
const EXACT = new Set([
  "/",
  "/login",
  "/login/mfa",
  "/signup",
  "/verify-email",
  "/forgot-password",
  "/reset-password",
  "/accept-invite",
  "/accept-pta-invite",
  "/delete-account",
  "/delete-account/confirm",
  "/pricing",
  "/buy",
  "/sms-opt-in",
  "/privacy",
  "/terms",
  "/subscription-required",
  "/giving/checkout-complete",
  // Address the phone app's universal links use; rewritten to /m/*.
  "/report-payment",
]);

const PREFIXES = [
  "/give/", // an organization's public giving page
  "/pay/", // a payment link
  "/f/", // a membership form
  "/m/", // members' pages: signed-out visitors are offered the app
];

/**
 * A path spelled with "." or ".." segments, empty segments, a backslash or
 * an encoded separator or dot is never public, so no other spelling of a
 * private page can match a public entry.
 */
function isUnusualSpelling(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  if (pathname.includes("\\") || lower.includes("%2f") || lower.includes("%5c") || lower.includes("%2e")) return true;
  const segments = pathname.split("/").slice(1);
  return segments.some((segment, index) => segment === "." || segment === ".." || (segment === "" && index !== segments.length - 1));
}

export function isPublicPage(pathname: string): boolean {
  if (isUnusualSpelling(pathname)) return false;
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  return EXACT.has(path) || PREFIXES.some((prefix) => path.startsWith(prefix));
}

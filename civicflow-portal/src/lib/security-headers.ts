/**
 * Security headers for every response that passes through src/proxy.ts. A
 * plain function so it can be tested without a server.
 *
 * Scripts: only files from this site that carry this response's one-time
 * number (nonce), and what those load. Next.js writes small inline scripts
 * into each page and stamps them with the number it finds in the request's
 * own policy header, so pages must be rendered per request (the root layout
 * reads the request headers to guarantee that). Injected script has no
 * number and does not run.
 *
 * Pictures may also come from DigitalOcean Spaces (signed links) and data:
 * addresses (QR codes). There is no third-party script, and Stripe checkout
 * is a page the browser navigates to, not something embedded.
 */
/** Where the browser error reporter sends reports, when one is configured. */
function errorReportOrigin(dsn = process.env.NEXT_PUBLIC_SENTRY_DSN): string | null {
  if (!dsn) return null;
  try {
    return new URL(dsn).origin;
  } catch {
    return null;
  }
}

export function contentSecurityPolicy(options: { nonce: string; development?: boolean; https?: boolean; errorReportDsn?: string }): string {
  const reportOrigin = errorReportOrigin(options.errorReportDsn ?? process.env.NEXT_PUBLIC_SENTRY_DSN);
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${options.nonce}' 'strict-dynamic'${options.development ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https://*.digitaloceanspaces.com",
    "font-src 'self' data:",
    `connect-src 'self'${reportOrigin ? ` ${reportOrigin}` : ""}${options.development ? " ws:" : ""}`,
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ...(options.https === false ? [] : ["upgrade-insecure-requests"]),
  ].join("; ");
}

// Takes a NextResponse or a plain Response (what requireRateLimit() returns).
export function applySecurityHeaders<T extends Response>(response: T, policy: string): T {
  // includeSubDomains covers the host that serves this header and those below
  // it, not its siblings. `preload` is left out on purpose: joining browsers'
  // preload list is close to irreversible and should be its own decision.
  response.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  response.headers.set("Content-Security-Policy", policy);
  return response;
}

import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every API route decides for itself who may call it, so a route that forgets
 * is open to the world. Each handler must call one of the checks below, or be
 * on the short list of routes that are public on purpose.
 */

const API = join(process.cwd(), "src/app/api");

/** Open on purpose. The reason is what a reviewer should still find true. */
const PUBLIC: Record<string, string> = {
  "account/delete-confirm": "the e-mailed single-use link is the proof",
  "account/delete-request": "only sends an e-mail to the address itself",
  "auth/[...nextauth]": "signing in",
  "auth/accept-invite": "the invitation link is the proof",
  "auth/accept-pta-household-invite": "the invitation link is the proof",
  "auth/forgot-password": "only sends an e-mail to the address itself",
  "auth/resend-verification": "only sends an e-mail to the address itself",
  "auth/reset-password": "the e-mailed single-use link is the proof",
  "auth/signup": "signing up",
  "auth/verify-email": "the e-mailed single-use link is the proof",
  health: "says only whether the site is up; details need a key",
  "member-portal/session": "answers 'signed out' to anyone who is",
  "mobile/auth/accept-invite": "the invitation link is the proof",
  "mobile/auth/accept-pta-household-invite": "the invitation link is the proof",
  "mobile/auth/login": "signing in",
  "mobile/auth/mfa/challenge": "the pending sign-in is the proof",
  "mobile/auth/mfa/send-sms": "the pending sign-in is the proof",
  "mobile/auth/refresh": "the refresh token is the proof",
  "pay/[slug]/checkout": "paying an organization's public payment link",
  "pay/[slug]/offline-report": "a payer reporting a payment made to a public link; staff review it",
  "public/give": "giving on an organization's public page",
  "public/member-intake/[token]/submit": "filling in an organization's public form",
  "public/member-intake/[token]/verify/confirm": "filling in an organization's public form",
  "public/member-intake/[token]/verify/request": "filling in an organization's public form",
  "store/checkout": "buying the desktop app",
};

const CHECK = /\b(?:auditedExport|require(?!RateLimit|Env\b|AbsoluteHttpUrl|PlanFeature)[A-Z]\w*|validateCronSecret|validateReportExportCronSecret|getServerSession|constructEvent|verifyTwilioWebhookRequest|listMy(?:ResidentPropertyIds|ArchitecturalRequests|UnionCases))\(/;

function routes(directory = API): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? routes(join(directory, entry.name)) : entry.name === "route.ts" ? [join(directory, entry.name)] : []
  );
}

/** The file's handlers with their text, plus shared code above the first one. */
function handlers(source: string) {
  const starts = [...source.matchAll(/^export (?:async function|function|const) (GET|POST|PUT|PATCH|DELETE)\b/gm)];
  return starts.map((match, i) => ({ method: match[1], text: source.slice(match.index, starts[i + 1]?.index ?? source.length) }));
}

/** Local helpers in the same file that perform a check, so `const context = await load(...)` counts. */
function checkingHelpers(source: string) {
  return [...source.matchAll(/^(?:async function|function|const) (\w+)[\s\S]*?^\}/gm)].filter((match) => CHECK.test(match[0])).map((match) => match[1]);
}

describe("API routes", () => {
  const files = routes();
  const name = (file: string) => relative(API, file).split(sep).join("/").replace(/\/route\.ts$/, "");

  it("all check who is calling, unless they are public on purpose", () => {
    expect(files.length).toBeGreaterThan(400);
    const open: string[] = [];
    let checked = 0;
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const helpers = checkingHelpers(source);
      for (const handler of handlers(source)) {
        checked += 1;
        const ok = CHECK.test(handler.text) || helpers.some((helper) => new RegExp(`\\b${helper}\\(`).test(handler.text));
        if (!ok && !(name(file) in PUBLIC)) open.push(`${handler.method} ${name(file)}`);
      }
    }
    expect(open).toEqual([]);
    expect(checked).toBeGreaterThan(700);
  });

  it("have no stale entry in the public list", () => {
    const names = new Set(files.map(name));
    expect(Object.keys(PUBLIC).filter((entry) => !names.has(entry))).toEqual([]);
  });

  it("no longer include the sign-in that trusted a key typed into the browser", () => {
    const source = readFileSync(join(process.cwd(), "src/lib/authOptions.ts"), "utf8");
    expect(source).not.toMatch(/org-api-key|api_base|api_key/);
  });
});

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Next.js loads the target of a <Link> as soon as it is in view. For an /api/
 * address that runs the handler: opening the member list exported every member
 * and wrote audit entries for exports nobody had asked for (December 2026).
 */
const root = path.resolve(__dirname, "../..");
const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx") && !f.includes("__tests__"));

export function earlyDownloads(source: string): string[] {
  const found: string[] = [];
  const leadsToApi = (text: string) => /["'`]\/api\//.test(text);
  for (const [, href] of source.matchAll(/<Link\b[^>]*?\bhref=("[^"]*"|\{(?:[^{}]|\{[^{}]*\})*\})/g)) {
    const names = href.startsWith("{") ? (href.match(/\b[A-Za-z_]\w*\b/g) ?? []) : [];
    const definitions = names.map((name) => source.match(new RegExp(`\\b(?:const|let)\\s+${name}\\s*=[^;]*`))?.[0] ?? "");
    if ([href, ...definitions].some(leadsToApi)) found.push(href);
  }
  for (const [call] of source.matchAll(/router\.(?:push|replace|prefetch)\([^)]*\)/g)) if (leadsToApi(call)) found.push(call);
  return found;
}

describe("pages don't fetch downloads before anybody asks", () => {
  it("recognizes the three ways it went wrong", () => {
    expect(earlyDownloads('<Link href="/api/x/export">')).toHaveLength(1);
    expect(earlyDownloads("<Link className='a' href={`/api/attachments/${report.receipt.id}/download`}>")).toHaveLength(1);
    expect(earlyDownloads('const csv = `/api/members/export?${q({ a: "b" })}`; <Link href={csv}>')).toHaveLength(1);
    expect(earlyDownloads('<a href="/api/x/export"><Link href="/members">')).toHaveLength(0);
  });

  it("has no <Link> or router call to an /api/ address", () => {
    expect(files.length).toBeGreaterThan(200);
    const wrong = files.flatMap((f) => earlyDownloads(readFileSync(path.join(root, f), "utf8")).map((href) => `${f}: ${href}`));
    expect(wrong).toEqual([]);
  });
});

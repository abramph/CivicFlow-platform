import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: string }) => createElement("a", { href, "data-loads-early": "yes" }, children) }));

import { PageHeader } from "@/components/app/PageChrome";

/**
 * Next.js loads the target of a <Link> as soon as it is in view. For an /api/
 * address that runs the handler: opening the member list exported every member
 * and wrote audit entries for exports nobody had asked for (December 2026).
 */
const root = path.resolve(__dirname, "../..");
const files = readdirSync(root, { recursive: true, encoding: "utf8" }).map((f) => f.replaceAll("\\", "/")).filter((f) => f.endsWith(".tsx") && !f.includes("__tests__"));

export function earlyDownloads(source: string): string[] {
  const found: string[] = [];
  const leadsToApi = (text: string) => /["'`]\/api\//.test(text);
  for (const [, href] of source.matchAll(/<Link\b(?:(?!<\/|<Link\b)[\s\S])*?\bhref=("[^"]*"|\{(?:[^{}]|\{[^{}]*\})*\})/g)) {
    const names = href.startsWith("{") ? (href.match(/\b[A-Za-z_]\w*\b/g) ?? []) : [];
    const definitions = names.map((name) => source.match(new RegExp(`\\b(?:const|let)\\s+${name}\\s*=[^;]*`))?.[0] ?? "");
    if ([href, ...definitions].some(leadsToApi)) found.push(href);
  }
  for (const [call] of source.matchAll(/router\.(?:push|replace|prefetch)\([^)]*\)/g)) if (leadsToApi(call)) found.push(call);
  return found;
}

/** Addresses handed to another component, as in actions={[{ href: "/api/..." }]}. */
export function handedOver(source: string): boolean {
  return [...source.matchAll(/\bhref:\s*("[^"]*"|`[^`]*`|\w+)/g)].some(([, value]) => {
    const definition = /^\w+$/.test(value) ? (source.match(new RegExp(`\\b(?:const|let)\\s+${value}\\s*=[^;]*`))?.[0] ?? "") : value;
    return /["'`]\/api\//.test(definition);
  });
}

describe("pages don't fetch downloads before anybody asks", () => {
  it("recognizes the three ways it went wrong", () => {
    expect(earlyDownloads('<Link href="/api/x/export">')).toHaveLength(1);
    expect(earlyDownloads("<Link className='a' href={`/api/attachments/${report.receipt.id}/download`}>")).toHaveLength(1);
    expect(earlyDownloads('const csv = `/api/members/export?${q({ a: "b" })}`; <Link href={csv}>')).toHaveLength(1);
    expect(earlyDownloads('<a href="/api/x/export"><Link href="/members">')).toHaveLength(0);
    expect(earlyDownloads('<Link onClick={() => go()} href="/api/x/export">')).toHaveLength(1);
  });

  it("has no <Link> or router call to an /api/ address", () => {
    expect(files.length).toBeGreaterThan(200);
    const wrong = files.flatMap((f) => earlyDownloads(readFileSync(path.join(root, f), "utf8")).map((href) => `${f}: ${href}`));
    expect(wrong).toEqual([]);
  });

  it("doesn't load early what somebody typed as a receipt's address", () => {
    expect(files.filter((f) => /<Link\b(?:(?!<\/|<Link\b)[\s\S])*?\bhref=\{[\w.]*receiptUrl/.test(readFileSync(path.join(root, f), "utf8")))).toEqual([]);
  });

  it("page headers use a plain link for files", () => {
    const html = renderToStaticMarkup(createElement(PageHeader, { title: "Logs", actions: [{ href: "/api/x/export", label: "Export" }, { href: "/members", label: "Members" }] }));
    expect(html).toMatch(/<a href="\/api\/x\/export" class/);
    expect(html).toMatch(/<a href="\/members" data-loads-early="yes"/);
  });

  it("only page headers are handed /api/ addresses", () => {
    // Before adding a file: does the component that receives it use a plain link?
    expect(files.filter((f) => handedOver(readFileSync(path.join(root, f), "utf8"))).sort()).toEqual([
      "app/admin/platform/data-health/page.tsx",
      "app/admin/platform/sms/logs/page.tsx",
      "app/admin/platform/whatsapp/logs/page.tsx",
    ]);
  });
});

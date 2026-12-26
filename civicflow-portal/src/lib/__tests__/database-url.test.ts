import { afterEach, describe, expect, it, vi } from "vitest";
import { databaseUrl } from "@/lib/database-url";

const url = "postgresql://app:p%40ss@db.example.org:25060/app?sslmode=require";
afterEach(() => vi.restoreAllMocks());

describe("how many database connections one copy of the app may open", () => {
  it("changes nothing until it is set", () => {
    expect(databaseUrl({ DATABASE_URL: url })).toBe(url);
    expect(databaseUrl({ DATABASE_URL: url, DATABASE_CONNECTION_LIMIT: "" })).toBe(url);
    expect(databaseUrl({})).toBeUndefined();
  });

  it("adds the limit and leaves the rest of the address as it is", () => {
    expect(databaseUrl({ DATABASE_URL: url, DATABASE_CONNECTION_LIMIT: "8" })).toBe(`${url}&connection_limit=8`);
    expect(databaseUrl({ DATABASE_URL: "postgresql://a@h/app", DATABASE_CONNECTION_LIMIT: " 8 " })).toBe("postgresql://a@h/app?connection_limit=8");
  });

  it("replaces a limit that is already in the address", () => {
    expect(databaseUrl({ DATABASE_URL: "postgresql://a@h/app?connection_limit=17&sslmode=require", DATABASE_CONNECTION_LIMIT: "8" })).toBe("postgresql://a@h/app?connection_limit=8&sslmode=require");
  });

  it("applies to the pooled address when that is the one in use", () => {
    expect(databaseUrl({ DATABASE_URL: url, DATABASE_POOL_URL: "postgresql://a@pool/app", DATABASE_CONNECTION_LIMIT: "8" })).toBe("postgresql://a@pool/app?connection_limit=8");
  });

  it.each(["0", "1", "51", "-8", "8.5", "eight", "1e1"])("ignores %s and says so without the address, rather than keep the site from starting", (value) => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(databaseUrl({ DATABASE_URL: url, DATABASE_CONNECTION_LIMIT: value })).toBe(url);
    expect(said).toHaveBeenCalledTimes(1);
    expect(String(said.mock.calls[0])).not.toContain("p%40ss");
  });
});

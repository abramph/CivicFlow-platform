import { afterEach, describe, expect, it, vi } from "vitest";
import { connectionLimit, databaseUrl, reportConnectionLimit } from "@/lib/database-url";

const url = "postgresql://app:p%40ss@db.example.org:25060/app?sslmode=require";
const production = { NODE_ENV: "production", DATABASE_URL: url };
afterEach(() => vi.restoreAllMocks());

describe("how many database connections one copy of the app may open", () => {
  it.each([undefined, "", "  "])("missing (%j): 8 in production, unchanged elsewhere", (value) => {
    expect(databaseUrl({ ...production, DATABASE_CONNECTION_LIMIT: value })).toBe(`${url}&connection_limit=8`);
    expect(connectionLimit({ ...production, DATABASE_CONNECTION_LIMIT: value })).toEqual({ limit: 8, source: "safe_default", problem: "missing" });
    expect(databaseUrl({ NODE_ENV: "test", DATABASE_URL: url, DATABASE_CONNECTION_LIMIT: value })).toBe(url);
  });

  it.each([["eight", "not_a_whole_number"], ["8.5", "not_a_whole_number"], ["-8", "not_a_whole_number"], ["1e1", "not_a_whole_number"], ["0", "too_low"], ["1", "too_low"], ["11", "too_high"], ["17", "too_high"], ["50", "too_high"], ["999999", "too_high"]])(
    "wrong (%s): 8 as well, never the 17 Prisma would take, and the site still starts",
    (value, problem) => {
      for (const NODE_ENV of ["production", "test"]) {
        const env = { NODE_ENV, DATABASE_URL: url, DATABASE_CONNECTION_LIMIT: value };
        expect(connectionLimit(env)).toEqual({ limit: 8, source: "safe_default", problem });
        expect(databaseUrl(env)).toBe(`${url}&connection_limit=8`);
      }
    }
  );

  it.each(["2", "8", "10", " 8 "])("correct (%s): as set, the rest of the address as it is", (value) => {
    expect(connectionLimit({ ...production, DATABASE_CONNECTION_LIMIT: value })).toEqual({ limit: Number(value), source: "setting" });
    expect(databaseUrl({ ...production, DATABASE_CONNECTION_LIMIT: value })).toBe(`${url}&connection_limit=${value.trim()}`);
  });

  it("replaces a limit that is already in the address, also when the setting is missing", () => {
    const DATABASE_URL = "postgresql://a@h/app?connection_limit=17&sslmode=require";
    expect(databaseUrl({ DATABASE_URL, DATABASE_CONNECTION_LIMIT: "3" })).toBe("postgresql://a@h/app?connection_limit=3&sslmode=require");
    expect(databaseUrl({ ...production, DATABASE_URL })).toBe("postgresql://a@h/app?connection_limit=8&sslmode=require");
  });

  it("applies to the pooled address when that is the one in use, and to one without parameters", () => {
    expect(databaseUrl({ ...production, DATABASE_POOL_URL: "postgresql://a@pool/app", DATABASE_CONNECTION_LIMIT: "8" })).toBe("postgresql://a@pool/app?connection_limit=8");
  });

  it("without an address there is nothing to limit", () => {
    expect(databaseUrl({ NODE_ENV: "production" })).toBeUndefined();
  });

  it("two copies, the monitoring and one spare fit what the database allows", () => {
    expect(2 * connectionLimit({ ...production, DATABASE_CONNECTION_LIMIT: "10" }).limit! + 1).toBeLessThan(25 - 3);
  });
});

describe("the entry at every start", () => {
  const said = (env: Record<string, string | undefined>) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    reportConnectionLimit(env);
    return { errors: error.mock.calls.map(([line]) => JSON.parse(line)), lines: log.mock.calls.map(([line]) => JSON.parse(line)), all: JSON.stringify([error.mock.calls, log.mock.calls]) };
  };

  it("names the limit in use", () => {
    expect(said({ ...production, DATABASE_CONNECTION_LIMIT: "8" })).toMatchObject({ errors: [], lines: [{ event: "database_connection_limit", limit: 8, source: "setting" }] });
  });

  it.each([[undefined, "missing"], ["eight", "not_a_whole_number"], ["17", "too_high"]])("is an error when the setting is %s", (value, problem) => {
    const { errors, lines } = said({ ...production, DATABASE_CONNECTION_LIMIT: value });
    expect(errors).toEqual([{ event: "database_connection_limit_problem", setting: "DATABASE_CONNECTION_LIMIT", problem, allowed: "2 to 10", using: 8 }]);
    expect(lines).toEqual([{ event: "database_connection_limit", limit: 8, source: "safe_default" }]);
  });

  it("never shows the address, not even when somebody put it in the wrong setting", () => {
    expect(said({ ...production, DATABASE_CONNECTION_LIMIT: url }).all).not.toMatch(/postgres|p%40ss|example\.org/);
  });
});

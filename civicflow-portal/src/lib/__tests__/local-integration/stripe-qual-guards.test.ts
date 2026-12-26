import { describe, expect, it, vi } from "vitest";
import {
  checkDryRunGuards,
  checkStaticGuards,
  confirmTestMode,
  containsSecret,
  databaseNameOf,
  evaluateGuards,
  isLocalDatabaseUrl,
  parseEnvFile,
  redactDeep,
  redactSecrets,
  withDatabaseName,
} from "../../../../scripts/lib/stripe-qual-guards.mjs";

/**
 * The start-up guards of the Stripe test-mode qualification harness. No
 * Stripe call is made here: the mode probe is injected. Every key-shaped
 * value below is a made-up string, not a credential.
 */

const TEST_KEY = `sk_test_${"a1B2c3D4".repeat(3)}`;
const LIVE_KEY = `sk_live_${"z9Y8x7W6".repeat(3)}`;
const LOCAL_DB = "postgresql://someone:not-a-password@localhost:5544/unestra_stripe_qual";

const goodEnv = { STRIPE_TEST_QUAL: "1", STRIPE_TEST_SECRET_KEY: TEST_KEY, DATABASE_URL: LOCAL_DB };
const codes = (result: { failures: { code: string }[] }) => result.failures.map((f) => f.code);

describe("Stripe qualification harness — start-up guards", () => {
  it("accepts a test key, a local database and the explicit flag", () => {
    expect(checkStaticGuards(goodEnv)).toEqual({ ok: true, failures: [] });
    expect(checkStaticGuards({ ...goodEnv, DATABASE_URL: LOCAL_DB.replace("localhost", "127.0.0.1") }).ok).toBe(true);
    expect(checkStaticGuards({ ...goodEnv, STRIPE_SECRET_KEY: TEST_KEY }).ok).toBe(true);
  });

  it("refuses a live key, wherever it is", () => {
    expect(codes(checkStaticGuards({ ...goodEnv, STRIPE_TEST_SECRET_KEY: LIVE_KEY }))).toEqual(
      expect.arrayContaining(["KEY_NOT_TEST_MODE", "LIVE_KEY_PRESENT"])
    );
    expect(codes(checkStaticGuards({ ...goodEnv, STRIPE_SECRET_KEY: LIVE_KEY }))).toEqual(
      expect.arrayContaining(["LIVE_KEY_PRESENT", "PLATFORM_KEY_MISMATCH"])
    );
    expect(codes(checkStaticGuards({ ...goodEnv, STRIPE_SECRET_KEY: LIVE_KEY.replace("sk_", "rk_") }))).toContain("LIVE_KEY_PRESENT");
  });

  it("refuses a missing key, a restricted or publishable key, and a key that only contains sk_test_", () => {
    expect(codes(checkStaticGuards({ ...goodEnv, STRIPE_TEST_SECRET_KEY: undefined }))).toEqual(["KEY_MISSING"]);
    expect(codes(checkStaticGuards({ ...goodEnv, STRIPE_TEST_SECRET_KEY: "" }))).toEqual(["KEY_MISSING"]);
    for (const key of [TEST_KEY.replace("sk_", "rk_"), TEST_KEY.replace("sk_", "pk_"), ` ${TEST_KEY}`, `x${TEST_KEY}`, "sk_test_"]) {
      expect(codes(checkStaticGuards({ ...goodEnv, STRIPE_TEST_SECRET_KEY: key }))).toContain("KEY_NOT_TEST_MODE");
    }
  });

  it("refuses a database that is not on this machine", () => {
    for (const url of [
      "postgresql://u:p@db.example.org:5432/app",
      "postgresql://u:p@10.0.0.5:5432/app",
      "postgresql://u:p@localhost.example.org:5432/app",
      "postgresql://u:p@localhost:5432/app?host=db.example.org",
      "mysql://u:p@localhost:3306/app",
      "not a url",
      "",
    ]) {
      expect(isLocalDatabaseUrl(url)).toBe(false);
      expect(checkStaticGuards({ ...goodEnv, DATABASE_URL: url }).ok).toBe(false);
    }
    expect(codes(checkStaticGuards({ ...goodEnv, DATABASE_URL: undefined }))).toEqual(["DATABASE_URL_MISSING"]);
    expect(codes(checkStaticGuards({ ...goodEnv, DATABASE_POOL_URL: "postgresql://u:p@db.example.org:5432/app" }))).toEqual([
      "DATABASE_POOL_NOT_LOCAL",
    ]);
  });

  it("refuses without the explicit STRIPE_TEST_QUAL=1", () => {
    expect(codes(checkStaticGuards({ ...goodEnv, STRIPE_TEST_QUAL: undefined }))).toEqual(["QUAL_FLAG_MISSING"]);
    expect(codes(checkStaticGuards({ ...goodEnv, STRIPE_TEST_QUAL: "true" }))).toEqual(["QUAL_FLAG_MISSING"]);
  });

  it("refuses when the mode probe reports live mode, no mode, or fails", async () => {
    expect((await confirmTestMode(async () => ({ object: "balance", livemode: false }))).ok).toBe(true);
    expect(await confirmTestMode(async () => ({ object: "balance", livemode: true }))).toMatchObject({ ok: false, code: "LIVE_MODE" });
    expect(await confirmTestMode(async () => ({ object: "account", id: "acct_x" }))).toMatchObject({ ok: false, code: "MODE_UNKNOWN" });
    expect(await confirmTestMode(async () => ({ livemode: "false" }))).toMatchObject({ ok: false, code: "LIVE_MODE" });
    expect(await confirmTestMode(async () => null)).toMatchObject({ ok: false, code: "MODE_UNKNOWN" });

    const failed = await confirmTestMode(async () => {
      throw Object.assign(new Error(`Invalid API Key provided: ${TEST_KEY}`), { type: "StripeAuthenticationError" });
    });
    expect(failed).toMatchObject({ ok: false, code: "MODE_PROBE_FAILED" });
    expect(failed.message).not.toContain(TEST_KEY);
    expect(failed.message).toContain("sk_[REDACTED]");
  });

  it("never calls the probe when a static guard has failed", async () => {
    const probe = vi.fn(async () => ({ livemode: false }));
    for (const env of [
      { ...goodEnv, STRIPE_TEST_SECRET_KEY: LIVE_KEY },
      { ...goodEnv, STRIPE_TEST_SECRET_KEY: undefined },
      { ...goodEnv, DATABASE_URL: "postgresql://u:p@db.example.org:5432/app" },
      { ...goodEnv, STRIPE_TEST_QUAL: undefined },
    ]) {
      expect((await evaluateGuards(env, probe)).ok).toBe(false);
    }
    expect(probe).not.toHaveBeenCalled();

    expect(await evaluateGuards(goodEnv, probe)).toEqual({ ok: true, failures: [] });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(codes(await evaluateGuards(goodEnv, async () => ({ livemode: true })))).toEqual(["LIVE_MODE"]);
  });

  it("failure messages never contain a key or a connection string", () => {
    const result = checkStaticGuards({ STRIPE_TEST_QUAL: "1", STRIPE_TEST_SECRET_KEY: LIVE_KEY, STRIPE_SECRET_KEY: LIVE_KEY, DATABASE_URL: "postgresql://u:hunter2@db.example.org/app" });
    const text = JSON.stringify(result);
    expect(text).not.toContain(LIVE_KEY);
    expect(text).not.toContain("hunter2");
    expect(containsSecret(text)).toBe(false);
  });

  it("redacts keys, webhook secrets and URL credentials", () => {
    const text = `key ${TEST_KEY}, live ${LIVE_KEY}, rk_live_abcd1234, whsec_abcDEF123456, db ${LOCAL_DB}, id sub_1AbCdEf and acct_1XyZ`;
    const redacted = redactSecrets(text);
    expect(redacted).not.toContain(TEST_KEY);
    expect(redacted).not.toContain(LIVE_KEY);
    expect(redacted).not.toMatch(/abcd1234|abcDEF123456|not-a-password/);
    expect(redacted).toContain("sub_1AbCdEf"); // ids are not secrets and stay readable
    expect(redacted).toContain("acct_1XyZ");
    expect(redactSecrets("risk_level task_force")).toBe("risk_level task_force"); // unrelated words are untouched
    expect(containsSecret(text)).toBe(true);
    expect(containsSecret(redacted)).toBe(false);
    expect(redactDeep({ a: [{ b: `Bearer ${TEST_KEY}` }], id: "sub_1" })).toEqual({ a: [{ b: "Bearer sk_[REDACTED]" }], id: "sub_1" });
  });

  it("parses the local env file format and swaps only the database name", () => {
    const env = parseEnvFile(`# comment\nSTRIPE_TEST_SECRET_KEY="${TEST_KEY}"\nexport STRIPE_TEST_QUAL=1 # inline\n\nBROKEN LINE\nEMPTY=\n`);
    expect(env).toEqual({ STRIPE_TEST_SECRET_KEY: TEST_KEY, STRIPE_TEST_QUAL: "1", EMPTY: "" });

    const swapped = withDatabaseName("postgresql://someone:not-a-password@localhost:5544/other_db?schema=public", "unestra_stripe_qual");
    expect(databaseNameOf(swapped)).toBe("unestra_stripe_qual");
    expect(swapped).toContain("someone:not-a-password@localhost:5544");
    expect(swapped).toContain("schema=public");
    expect(() => withDatabaseName(LOCAL_DB, 'x"; DROP DATABASE y; --')).toThrow();
  });

  it("the dry run needs its own flag and a local database, and no key", () => {
    expect(checkDryRunGuards({ QUAL_DRY_RUN: "1", DATABASE_URL: LOCAL_DB }).ok).toBe(true);
    expect(codes(checkDryRunGuards({ DATABASE_URL: LOCAL_DB }))).toEqual(["DRY_RUN_FLAG_MISSING"]);
    expect(codes(checkDryRunGuards({ QUAL_DRY_RUN: "1", DATABASE_URL: "postgresql://u:p@db.example.org/app" }))).toEqual(["DATABASE_NOT_LOCAL"]);
  });
});

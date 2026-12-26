/**
 * Safety guards for the Stripe TEST-MODE qualification harness
 * (scripts/qualify-account-deletion-stripe.mjs and
 * src/lib/__tests__/local-integration/account-deletion-stripe.stripetest.test.ts).
 *
 * Pure functions, no dependencies, no network, no file access — so they can
 * be unit-tested without a key and shared by the runner (plain Node) and the
 * vitest file. Nothing here ever returns, logs or throws a key or a webhook
 * secret: every message goes through redactSecrets().
 *
 * The harness may start only when ALL of these hold:
 *  (a) the secret key begins with sk_test_ (and no Stripe key variable in the
 *      environment holds a live key);
 *  (b) a first read-only call confirms test mode: an object returned by
 *      Stripe carries livemode === false (strictly — a missing field refuses);
 *  (c) DATABASE_URL (and DATABASE_POOL_URL, which the app prefers when set)
 *      points at localhost / 127.0.0.1;
 *  (d) STRIPE_TEST_QUAL=1 was set explicitly.
 */

/** Variables that carry a Stripe secret key anywhere in the application. */
export const STRIPE_KEY_VARIABLES = ["STRIPE_TEST_SECRET_KEY", "STRIPE_SECRET_KEY"];

const SECRET_PATTERN = /\b(sk|rk|pk|whsec)_[A-Za-z0-9_]{4,}/g;
const URL_CREDENTIALS_PATTERN = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi;

/** Replaces anything that looks like a Stripe key / webhook secret, and any
 * user:password pair inside a URL, with a fixed marker. */
export function redactSecrets(value) {
  const text = typeof value === "string" ? value : String(value);
  return text.replace(SECRET_PATTERN, "$1_[REDACTED]").replace(URL_CREDENTIALS_PATTERN, "$1[REDACTED]@");
}

/** True when the text still contains something shaped like a secret. */
export function containsSecret(value) {
  const text = typeof value === "string" ? value : String(value);
  SECRET_PATTERN.lastIndex = 0;
  const hit = SECRET_PATTERN.test(text.replace(/\b(sk|rk|pk|whsec)_\[REDACTED\]/g, ""));
  SECRET_PATTERN.lastIndex = 0;
  return hit;
}

/** Minimal KEY=VALUE parser (comments, blank lines, optional quotes,
 * optional `export `). Never logs. */
export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    else value = value.replace(/\s+#.*$/, "");
    out[match[1]] = value;
  }
  return out;
}

/** Guard (c): only a database on this machine. */
export function isLocalDatabaseUrl(url) {
  if (typeof url !== "string" || !url) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) return false;
  // A `host=` query parameter overrides the URL host for libpq-style clients.
  if (parsed.searchParams.has("host")) return false;
  return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
}

/** Same server and credentials, different database name. */
export function withDatabaseName(url, databaseName) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(databaseName)) throw new Error("Invalid database name.");
  const parsed = new URL(url);
  parsed.pathname = `/${databaseName}`;
  return parsed.toString();
}

/** Database name only — safe to print. */
export function databaseNameOf(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    return "";
  }
}

/** Guard (a) on its own. */
export function isTestSecretKey(key) {
  return typeof key === "string" && /^sk_test_[A-Za-z0-9]{8,}$/.test(key);
}

/**
 * Guards (a), (c) and (d) — everything that can be decided without a
 * network call. Returns codes and fixed messages only; never a value.
 */
export function checkStaticGuards(env) {
  const failures = [];
  const key = env.STRIPE_TEST_SECRET_KEY;

  if (env.STRIPE_TEST_QUAL !== "1") {
    failures.push({ code: "QUAL_FLAG_MISSING", message: "STRIPE_TEST_QUAL=1 is not set." });
  }
  if (!key) {
    failures.push({ code: "KEY_MISSING", message: "STRIPE_TEST_SECRET_KEY is not set." });
  } else if (!isTestSecretKey(key)) {
    failures.push({ code: "KEY_NOT_TEST_MODE", message: "STRIPE_TEST_SECRET_KEY is not a test-mode secret key (wrong prefix)." });
  }
  for (const name of STRIPE_KEY_VARIABLES) {
    const value = env[name];
    if (value && /^(sk|rk)_live_/.test(value)) {
      failures.push({ code: "LIVE_KEY_PRESENT", message: `${name} holds a live-mode key.` });
    }
  }
  // The application's platform client reads STRIPE_SECRET_KEY. The harness
  // sets it to the test key; anything else already there must be that key.
  if (env.STRIPE_SECRET_KEY && key && env.STRIPE_SECRET_KEY !== key) {
    failures.push({ code: "PLATFORM_KEY_MISMATCH", message: "STRIPE_SECRET_KEY is set to something other than the test key." });
  }
  if (!env.DATABASE_URL) {
    failures.push({ code: "DATABASE_URL_MISSING", message: "DATABASE_URL is not set." });
  } else if (!isLocalDatabaseUrl(env.DATABASE_URL)) {
    failures.push({ code: "DATABASE_NOT_LOCAL", message: "DATABASE_URL does not point at localhost / 127.0.0.1." });
  }
  if (env.DATABASE_POOL_URL && !isLocalDatabaseUrl(env.DATABASE_POOL_URL)) {
    failures.push({ code: "DATABASE_POOL_NOT_LOCAL", message: "DATABASE_POOL_URL does not point at localhost / 127.0.0.1." });
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Guard (b). `probe` performs ONE read-only Stripe call and returns the
 * object (the harness uses balance.retrieve, whose result carries
 * `livemode`). Injected so the decision can be tested without Stripe.
 */
export async function confirmTestMode(probe) {
  let result;
  try {
    result = await probe();
  } catch (error) {
    const type = error && typeof error === "object" && typeof error.type === "string" ? error.type : "error";
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: "MODE_PROBE_FAILED", message: redactSecrets(`Mode probe failed (${type}): ${message}`) };
  }
  if (!result || typeof result !== "object" || !("livemode" in result)) {
    return { ok: false, code: "MODE_UNKNOWN", message: "Mode probe returned no livemode field." };
  }
  if (result.livemode !== false) {
    return { ok: false, code: "LIVE_MODE", message: "Mode probe did not report livemode === false." };
  }
  return { ok: true, code: "TEST_MODE", message: "Stripe confirmed test mode (livemode === false)." };
}

/** All four guards. Never resolves ok unless every one passed. */
export async function evaluateGuards(env, probe) {
  const staticResult = checkStaticGuards(env);
  // The probe is NOT attempted when a static guard failed: no call is ever
  // made with a key that is missing, live, or not confirmed as a test key.
  if (!staticResult.ok) return { ok: false, failures: staticResult.failures };
  const mode = await confirmTestMode(probe);
  if (!mode.ok) return { ok: false, failures: [{ code: mode.code, message: mode.message }] };
  return { ok: true, failures: [] };
}

/** Dry run: database work only, no key, no network. Needs a local database. */
export function checkDryRunGuards(env) {
  const failures = [];
  if (env.QUAL_DRY_RUN !== "1") failures.push({ code: "DRY_RUN_FLAG_MISSING", message: "QUAL_DRY_RUN=1 is not set." });
  if (!env.DATABASE_URL) failures.push({ code: "DATABASE_URL_MISSING", message: "DATABASE_URL is not set." });
  else if (!isLocalDatabaseUrl(env.DATABASE_URL)) failures.push({ code: "DATABASE_NOT_LOCAL", message: "DATABASE_URL does not point at localhost / 127.0.0.1." });
  if (env.DATABASE_POOL_URL && !isLocalDatabaseUrl(env.DATABASE_POOL_URL)) {
    failures.push({ code: "DATABASE_POOL_NOT_LOCAL", message: "DATABASE_POOL_URL does not point at localhost / 127.0.0.1." });
  }
  return { ok: failures.length === 0, failures };
}

/** Deep-redacts a JSON-serialisable value (results file, log lines). */
export function redactDeep(value) {
  return JSON.parse(redactSecrets(JSON.stringify(value ?? null)));
}

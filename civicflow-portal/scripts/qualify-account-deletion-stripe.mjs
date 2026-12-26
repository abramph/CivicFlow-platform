/**
 * Stripe TEST-MODE qualification of account deletion with recurring gifts
 * (PR #210). Runner for
 * src/lib/__tests__/local-integration/account-deletion-stripe.stripetest.test.ts.
 *
 * What it does, in order:
 *  1. reads .env.stripe-test.local (git-ignored) — only the names it knows;
 *  2. resolves a LOCAL DATABASE_URL and forces the database name to
 *     `unestra_stripe_qual` (or --db-name), so it can never run against a
 *     development or production database;
 *  3. enforces the guards in scripts/lib/stripe-qual-guards.mjs — sk_test_
 *     key, STRIPE_TEST_QUAL=1, local database, and one read-only Stripe call
 *     (balance.retrieve) that must report livemode === false. If any guard
 *     fails, nothing else happens;
 *  4. creates the database if it does not exist and applies migrations
 *     (prisma migrate deploy);
 *  5. runs vitest for the one harness file, with locally chosen webhook
 *     secrets (generated here, never printed);
 *  6. checks the results JSON the harness wrote to --out and prints a
 *     summary: ids, statuses, PASS / FAIL / BLOCKED. Never a key, a webhook
 *     secret, a connection string or a full Stripe object.
 *
 * Usage (from civicflow-portal/):
 *   STRIPE_TEST_QUAL=1 node scripts/qualify-account-deletion-stripe.mjs --out <results.json> [--db-env-file <path>]
 *   node scripts/qualify-account-deletion-stripe.mjs --dry-run --out <results.json> [--db-env-file <path>]
 *
 *   --out <path>          where the results JSON goes (required)
 *   --dry-run             database set-up and seed helpers only; needs no key
 *                         and makes NO network call
 *   --db-env-file <path>  an env file to take DATABASE_URL from when it is
 *                         neither in the environment nor in .env.stripe-test.local
 *   --db-name <name>      database name on that server (default unestra_stripe_qual)
 *   --skip-migrate        do not run prisma migrate deploy
 *
 * .env.stripe-test.local — names read: STRIPE_TEST_SECRET_KEY (required for
 * a real run), STRIPE_TEST_QUAL, DATABASE_URL, QUAL_CONNECTED_ACCOUNT_IDS
 * (optional: two existing charges-enabled TEST connected accounts,
 * comma-separated, used instead of creating accounts; never deleted).
 *
 * Exit code: 0 = no FAIL, 2 = at least one scenario FAIL, 1 = refused to
 * start or the run itself broke.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  checkDryRunGuards,
  containsSecret,
  databaseNameOf,
  evaluateGuards,
  isLocalDatabaseUrl,
  parseEnvFile,
  redactDeep,
  redactSecrets,
  withDatabaseName,
} from "./lib/stripe-qual-guards.mjs";

const PORTAL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENV_FILE = path.join(PORTAL_ROOT, ".env.stripe-test.local");
const TEST_FILE = "src/lib/__tests__/local-integration/account-deletion-stripe.stripetest.test.ts";
const ENV_FILE_NAMES = ["STRIPE_TEST_SECRET_KEY", "STRIPE_TEST_QUAL", "DATABASE_URL", "QUAL_CONNECTED_ACCOUNT_IDS"];

const say = (line) => console.log(redactSecrets(line));
const fail = (line) => {
  console.error(redactSecrets(`REFUSED: ${line}`));
  process.exit(1);
};

function parseArgs(argv) {
  const args = { dryRun: false, skipMigrate: false, out: null, dbEnvFile: null, dbName: "unestra_stripe_qual" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--skip-migrate") args.skipMigrate = true;
    else if (arg === "--out") args.out = argv[++i] ?? null;
    else if (arg === "--db-env-file") args.dbEnvFile = argv[++i] ?? null;
    else if (arg === "--db-name") args.dbName = argv[++i] ?? "";
    else fail(`unknown argument ${arg}`);
  }
  if (!args.out) fail("--out <results.json> is required.");
  return args;
}

/** Only the names this runner knows are taken from a file; everything else
 * in it is ignored and never enters the child environment. */
function readEnvFile(file) {
  try {
    const parsed = parseEnvFile(fs.readFileSync(file, "utf8"));
    return Object.fromEntries(ENV_FILE_NAMES.filter((name) => parsed[name]).map((name) => [name, parsed[name]]));
  } catch {
    return null;
  }
}

/** Runs a child process, forwarding its output line by line through the
 * redactor. Resolves with the exit code. */
function run(command, commandArgs, env) {
  return new Promise((resolve) => {
    const child = spawn(command, commandArgs, { cwd: PORTAL_ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    for (const [stream, sink] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ]) {
      readline.createInterface({ input: stream }).on("line", (line) => sink.write(`${redactSecrets(line)}\n`));
    }
    child.on("error", (error) => {
      console.error(redactSecrets(`could not start ${path.basename(command)}: ${error.message}`));
      resolve(1);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function ensureDatabase(serverUrl, databaseName) {
  const { PrismaClient } = await import("@prisma/client");
  const admin = new PrismaClient({ datasources: { db: { url: withDatabaseName(serverUrl, "postgres") } }, log: [] });
  try {
    const rows = await admin.$queryRawUnsafe("SELECT 1 AS present FROM pg_database WHERE datname = $1", databaseName);
    if (rows.length > 0) return "existing";
    // databaseName was validated by withDatabaseName (identifier characters only).
    await admin.$executeRawUnsafe(`CREATE DATABASE "${databaseName}"`);
    return "created";
  } finally {
    await admin.$disconnect();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outPath = path.resolve(args.out);
  const fileEnv = readEnvFile(ENV_FILE) ?? {};
  const runId = `q${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;

  // ── database: local only, always our own database name ─────────────────
  let databaseUrl = process.env.DATABASE_URL || fileEnv.DATABASE_URL || "";
  if (!databaseUrl && args.dbEnvFile) {
    const other = readEnvFile(path.resolve(args.dbEnvFile));
    if (!other) fail("--db-env-file could not be read.");
    databaseUrl = other.DATABASE_URL || "";
  }
  if (!databaseUrl) fail("no DATABASE_URL (environment, .env.stripe-test.local or --db-env-file).");
  if (!isLocalDatabaseUrl(databaseUrl)) fail("DATABASE_URL does not point at localhost / 127.0.0.1.");
  try {
    databaseUrl = withDatabaseName(databaseUrl, args.dbName);
  } catch {
    fail("--db-name must be a plain lower-case identifier.");
  }

  // ── child environment: nothing Stripe- or mail-related is inherited ────
  const childEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(STRIPE_|DATABASE_|SMTP_|BREVO_|SENTRY_|NEXT_PUBLIC_SENTRY|ENABLE_EMAIL_SEND|RATE_LIMIT_REDIS|QUAL_)/.test(name)) continue;
    childEnv[name] = value;
  }
  Object.assign(childEnv, {
    NODE_ENV: "test",
    DATABASE_URL: databaseUrl,
    NEXTAUTH_URL: "http://localhost:3000",
    CIVICFLOW_USE_MEMORY_RATE_LIMITER: "1",
    QUAL_RESULTS_OUT: outPath,
    QUAL_RUN_ID: runId,
    // Locally chosen, random, used only to sign and verify the replayed
    // webhook deliveries inside this one process. Not Stripe's secrets.
    STRIPE_WEBHOOK_SECRET: `whsec_${crypto.randomBytes(24).toString("hex")}`,
    STRIPE_CONNECT_WEBHOOK_SECRET: `whsec_${crypto.randomBytes(24).toString("hex")}`,
  });

  if (args.dryRun) {
    childEnv.QUAL_DRY_RUN = "1";
    const guard = checkDryRunGuards(childEnv);
    if (!guard.ok) fail(guard.failures.map((f) => f.message).join(" "));
    say("DRY RUN: database set-up and seed helpers only. No Stripe key is read and no network call is made.");
  } else {
    const key = fileEnv.STRIPE_TEST_SECRET_KEY || process.env.STRIPE_TEST_SECRET_KEY || "";
    const guardEnv = {
      STRIPE_TEST_QUAL: process.env.STRIPE_TEST_QUAL || fileEnv.STRIPE_TEST_QUAL,
      STRIPE_TEST_SECRET_KEY: key,
      // Whatever the invoking shell holds is checked too, so a live key
      // sitting in the environment refuses the run even though the child
      // would never receive it.
      STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY && process.env.STRIPE_SECRET_KEY !== key ? process.env.STRIPE_SECRET_KEY : undefined,
      DATABASE_URL: databaseUrl,
    };
    const { default: Stripe } = await import("stripe");
    const guard = await evaluateGuards(guardEnv, async () => {
      const stripe = new Stripe(key, { apiVersion: "2024-06-20", maxNetworkRetries: 0, timeout: 20_000 });
      const balance = await stripe.balance.retrieve();
      return { livemode: balance.livemode };
    });
    if (!guard.ok) {
      fail(`${guard.failures.map((f) => `[${f.code}] ${f.message}`).join(" ")}${fs.existsSync(ENV_FILE) ? "" : " (.env.stripe-test.local was not found.)"}`);
    }
    say("Guards passed: test-mode secret key, STRIPE_TEST_QUAL=1, local database, and Stripe reported livemode === false.");
    Object.assign(childEnv, {
      STRIPE_TEST_QUAL: "1",
      STRIPE_TEST_SECRET_KEY: key,
      STRIPE_SECRET_KEY: key, // the application's platform client — the same TEST key
      ...(fileEnv.QUAL_CONNECTED_ACCOUNT_IDS ? { QUAL_CONNECTED_ACCOUNT_IDS: fileEnv.QUAL_CONNECTED_ACCOUNT_IDS } : {}),
    });
  }

  say(`Run ${runId} — database "${databaseNameOf(databaseUrl)}" on the local server.`);
  try {
    say(`Database: ${await ensureDatabase(databaseUrl, args.dbName)}.`);
  } catch (error) {
    fail(`could not reach or create the local database: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!args.skipMigrate) {
    const code = await run(process.execPath, [path.join("node_modules", "prisma", "build", "index.js"), "migrate", "deploy"], childEnv);
    if (code !== 0) fail(`prisma migrate deploy exited with ${code}.`);
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.rmSync(outPath, { force: true });
  const vitestCode = await run(
    process.execPath,
    [path.join("node_modules", "vitest", "vitest.mjs"), "run", TEST_FILE, "--reporter=verbose", "--no-file-parallelism"],
    childEnv
  );

  if (!fs.existsSync(outPath)) {
    console.error(`The harness wrote no results file (vitest exit ${vitestCode}).`);
    process.exit(1);
  }
  // Belt and braces: the harness redacts before writing; check and redact
  // again so a secret can never survive in the file.
  const raw = fs.readFileSync(outPath, "utf8");
  const leaked = containsSecret(raw);
  const results = redactDeep(JSON.parse(raw));
  if (leaked) results.redactionApplied = true;
  fs.writeFileSync(outPath, `${JSON.stringify(results, null, 2)}\n`);

  say("");
  say(`Mode: ${results.mode}${results.mode === "stripe-test" ? " (real Stripe SDK, test mode; webhooks REPLAYED LOCALLY, not pushed by Stripe)" : " (no Stripe)"}`);
  let failed = 0;
  for (const scenario of results.scenarios ?? []) {
    if (scenario.status === "FAIL") failed++;
    say(`  ${String(scenario.status).padEnd(7)} ${scenario.id}  ${scenario.title}${scenario.blockedReason ? ` — ${scenario.blockedReason}` : ""}`);
    for (const check of scenario.checks ?? []) {
      if (!check.ok) say(`            x ${check.name}: expected ${JSON.stringify(check.expected)}, observed ${JSON.stringify(check.actual)}`);
    }
  }
  const uncleaned = results.cleanup?.uncleaned ?? [];
  if (results.cleanup) say(`Cleanup: ${results.cleanup.summary ?? "see results file"}${uncleaned.length ? ` — NOT cleaned: ${uncleaned.map((u) => u.id).join(", ")}` : ""}`);
  if (leaked) say("WARNING: a secret-shaped value reached the results file and was redacted.");
  say(`Results: ${outPath}`);
  process.exit(failed > 0 ? 2 : vitestCode === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(redactSecrets(`Runner failed: ${error instanceof Error ? error.message : String(error)}`));
  process.exit(1);
});

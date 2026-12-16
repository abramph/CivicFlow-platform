/**
 * Reads an uploaded SQLite database and prints JSON. Started by
 * src/lib/imports/desktop-database.ts as a short-lived process of its own.
 *
 * Usage: node read-desktop-database.cjs <file> export
 *        node read-desktop-database.cjs <file> tables
 *        node read-desktop-database.cjs <file> rows <table>
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CommonJS on purpose: it is started directly by node.
const Database = require("better-sqlite3");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { Worker } = require("node:worker_threads");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { writeFileSync } = require("node:fs");

/** Large real files need about 150 MB. It can be passed for a moment, by up to a half. */
const MAX_PROCESS_BYTES = 256 * 1024 * 1024;

const MAX_ROWS = 200_000;
const MAX_PICKED_ROWS = 5_000;
const MAX_TABLES = 2_000;
const MAX_COLUMNS = 200;
const MAX_NAME = 200;
const MAX_VALUE_BYTES = 256 * 1024;
const MAX_TOTAL_CHARACTERS = 16 * 1024 * 1024;
const TABLES = {
  members: ["id", "first_name", "last_name", "email", "phone", "address", "status", "join_date", "city", "state", "zip", "dob", "category_id"],
  categories: ["id", "name", "monthly_dues_cents"],
  events: ["id", "name", "date", "location", "notes"],
  campaigns: ["id", "name", "start_date", "end_date", "goal_amount_cents", "notes"],
  meetings: ["id", "title", "meeting_date"],
  attendance: ["member_id", "meeting_id", "attended"],
  transactions: ["id", "type", "amount_cents", "occurred_on", "member_id", "campaign_id", "event_id", "note", "contributor_name", "is_deleted"],
  expenditures: ["id", "date", "amount", "category", "description", "payment_method"],
};
const FINANCIAL = ["id", "member_id", "membership_period_id", "txn_type", "amount", "txn_date", "reference", "notes", "campaign_id", "event_id"];

class Refused extends Error {}
/** Stands in for a text that is too long to load. */
const TOO_LONG = Buffer.from("unestra:too-long");
const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;

let db;
let total = 0;

/** The text of a value, or null for a file such as a photo. */
function textOf(bytes) {
  if (bytes.equals(TOO_LONG)) throw new Refused("size");
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/** Rows of `sql`, one at a time, up to `max`. Past `max`: refuse, or stop if `cut`. */
function collect(sql, max, cut) {
  const rows = [];
  for (const row of db.prepare(sql).iterate()) {
    if (rows.length >= max) {
      if (cut) break;
      throw new Refused("rows");
    }
    for (const [name, value] of Object.entries(row)) {
      if (Buffer.isBuffer(value)) row[name] = textOf(value);
      total += name.length + (typeof row[name] === "string" ? row[name].length : 8) + 8;
    }
    if (total > MAX_TOTAL_CHARACTERS) throw new Refused("size");
    rows.push(row);
  }
  return rows;
}

/** Names of the real tables, not views. */
function tables() {
  return collect(
    `SELECT substr(name, 1, 200) AS name, substr(sql, 1, 200) AS sql, rootpage FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`,
    MAX_TABLES
  );
}

/** Columns that hold stored values, or null when there is no such table. */
function columnsOf(table) {
  const found = definitions.find((d) => d.name.toLowerCase() === table.toLowerCase());
  if (!found) return null;
  if (!found.rootpage || /^\s*create\s+virtual/i.test(String(found.sql))) throw new Refused("virtual");
  const columns = collect(`PRAGMA table_xinfo(${quote(found.name)})`, 10 * MAX_COLUMNS);
  if (columns.some((c) => c.name.length > MAX_NAME)) throw new Refused("columns");
  return columns;
}

/** Large files are left out, and a text that is too long is reported. */
const stored = (column) =>
  `CASE WHEN octet_length(${quote(column)}) <= ${MAX_VALUE_BYTES} THEN ${quote(column)} WHEN typeof(${quote(column)}) = 'text' THEN x'${TOO_LONG.toString("hex")}' END AS ${quote(column)}`;

function exportTable(table, wanted, where = "") {
  const columns = columnsOf(table);
  if (!columns) return [];
  if (columns.some((c) => c.hidden !== 0)) throw new Refused("columns");
  const present = new Set(columns.map((c) => c.name));
  const usable = wanted.filter((c) => present.has(c));
  // Same as before: a table missing a column it needs is skipped.
  if (usable.length === 0 || (table !== "financial_transactions" && usable.length !== wanted.length)) return [];
  return collect(`SELECT ${usable.map((c) => stored(c)).join(", ")} FROM ${quote(table)} ${where}`, MAX_ROWS);
}

function pickedTable(table) {
  const exact = definitions.find((d) => d.name === table);
  if (!exact) throw new Refused("table_not_found");
  const columns = columnsOf(table).filter((c) => c.hidden === 0);
  if (columns.length > MAX_COLUMNS) throw new Refused("columns");
  return collect(`SELECT ${columns.map((c) => stored(c.name)).join(", ")} FROM ${quote(table)}`, MAX_PICKED_ROWS, true);
}

let definitions = [];

function read() {
  let answer;
  try {
    const [, , file, mode, table] = process.argv;
    db = new Database(file, { readonly: true, fileMustExist: true });
    db.pragma("trusted_schema = OFF");
    db.pragma("cell_size_check = ON");
    db.pragma("mmap_size = 0");
    db.pragma("cache_size = -8000");
    definitions = tables();
    if (mode === "tables") {
      answer = { ok: true, tables: definitions.map((d) => d.name) };
    } else if (mode === "rows") {
      answer = { ok: true, rows: pickedTable(String(table)) };
    } else {
      const result = {};
      for (const [name, columns] of Object.entries(TABLES)) result[name] = exportTable(name, columns);
      const hasStatus = columnsOf("financial_transactions")?.some((c) => c.name === "status");
      result.financialTransactions = exportTable("financial_transactions", FINANCIAL, hasStatus ? "WHERE COALESCE(status,'POSTED')='POSTED'" : "");
      answer = { ok: true, export: result };
    }
  } catch (error) {
    // Never the original text: it could quote the file.
    answer = { ok: false, reason: error instanceof Refused ? error.message : "unreadable" };
  } finally {
    db?.close();
  }
  process.stdout.write(JSON.stringify(answer), () => process.exit(0));
}

// If the server runs short of memory, Linux should end this process, not the web server.
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // Not Linux.
}

// SQLite's memory isn't covered by --max-old-space-size and its own limit is
// compiled out. Its calls also block this thread, so another one keeps watch.
const guard = new Worker(
  `const { parentPort } = require("node:worker_threads");
   setInterval(() => {
     if (process.memoryUsage.rss() > ${MAX_PROCESS_BYTES}) process.kill(process.pid, "SIGKILL");
   }, 10);
   parentPort.postMessage("watching");`,
  { eval: true, resourceLimits: { maxOldGenerationSizeMb: 16 } }
);
guard.once("message", read);
guard.once("error", () => process.exit(1));

import { writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { parseSpreadsheetBuffer, SpreadsheetValidationError } from "./spreadsheet-parser";

/**
 * Reads one uploaded spreadsheet in a short-lived process of its own, started
 * by spreadsheet-parser-worker-client.ts. Compiled by scripts/build-worker.mjs,
 * so it must not import anything through "@/".
 *
 * A worker thread isn't enough: when V8 can't get memory for one large object
 * it ends the whole process, not just the thread.
 *
 * In:  the file on stdin; as arguments its extension, how many rows to send
 *      back (0 for all), and "1" to send all the rows of a small file anyway.
 * Out: { ok: true, columns: string[], rows: string[][], totalRows: number, small: boolean }
 *      { ok: false, reason: string, message: string }
 */

const MAX_PROCESS_BYTES = 768 * 1024 * 1024;

async function readInput(): Promise<Buffer> {
  const pieces: Buffer[] = [];
  for await (const piece of process.stdin) pieces.push(piece as Buffer);
  return Buffer.concat(pieces);
}

async function run(): Promise<void> {
  let answer: string;
  try {
    const { rows } = await parseSpreadsheetBuffer(await readInput(), process.argv[2] ?? "");
    const columns = rows.length > 0 ? Object.keys(rows[0]) : [];
    // Column names are sent once, not with every row.
    let text = columns.join("").length;
    for (const row of rows) for (const column of columns) text += row[column].length;
    const small = rows.length * columns.length <= 100_000 && text <= 2_000_000;
    const wanted = (small && process.argv[4] === "1") || !Number(process.argv[3]) ? rows.length : Number(process.argv[3]);
    answer = JSON.stringify({ ok: true, totalRows: rows.length, small, columns, rows: rows.slice(0, wanted).map((row) => columns.map((column) => row[column])) });
  } catch (error) {
    // Never the original text of another error: it could quote the file.
    answer = JSON.stringify(
      error instanceof SpreadsheetValidationError
        ? { ok: false, reason: error.reason, message: error.message }
        : { ok: false, reason: "MALFORMED_WORKBOOK", message: "This file could not be processed." }
    );
  }
  process.stdout.write(answer, () => process.exit(0));
}

// If the server runs short of memory, Linux should end this process, not the web server.
try {
  writeFileSync("/proc/self/oom_score_adj", "1000");
} catch {
  // Not Linux.
}

// Buffers aren't covered by --max-old-space-size, and parsing blocks this
// thread, so another one keeps watch.
const guard = new Worker(
  `const { parentPort } = require("node:worker_threads");
   setInterval(() => {
     if (process.memoryUsage.rss() > ${MAX_PROCESS_BYTES}) process.kill(process.pid, "SIGKILL");
   }, 10);
   parentPort.postMessage("watching");`,
  { eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 16 } }
);
guard.once("message", () => void run());
guard.once("error", () => process.exit(1));

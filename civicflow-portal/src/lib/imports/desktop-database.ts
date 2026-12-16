import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopExport } from "@/lib/migration-import";
import { withParseAdmission } from "@/lib/imports/parse-admission";
import { checkSqliteSchema } from "@/lib/imports/sqlite-schema-check";
import { ValidationError } from "@/lib/validation";

/** A real desktop database is read in well under a second. */
const TIME_LIMIT_MS = 20_000;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0");

type Answer = { ok: boolean; reason?: string; export?: Partial<DesktopExport>; tables?: string[]; rows?: Record<string, unknown>[] };
export type ReadOptions = { timeLimitMs?: number };

/**
 * Reads an uploaded SQLite database in a separate process, a few at a time
 * (parse-admission.ts). Every upload of such a file must go through here.
 */
async function ask(organizationId: string, buffer: Buffer, request: string[], options: ReadOptions): Promise<Answer> {
  if (!buffer.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) {
    throw new ValidationError("This isn't a SQLite database.");
  }
  // Before anything is written to disk or started.
  const verdict = checkSqliteSchema(buffer);
  if (verdict !== "ok") throw problem({ ok: false, reason: verdict === "damaged" ? "unreadable" : "size" });
  return withParseAdmission(organizationId, async () => {
    // A folder of its own, because SQLite may put files beside the database.
    const folder = await mkdtemp(join(tmpdir(), "unestra-database-"));
    try {
      const file = join(folder, "upload.db");
      await writeFile(file, buffer, { mode: 0o600 });
      return JSON.parse(await run([file, ...request], options)) as Answer;
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  });
}

function run(args: string[], options: ReadOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ["--max-old-space-size=256", join(process.cwd(), "workers", "read-desktop-database.cjs"), ...args],
      {
        timeout: options.timeLimitMs ?? TIME_LIMIT_MS,
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT_BYTES,
        env: { NODE_ENV: "production" } as NodeJS.ProcessEnv,
      },
      (error, stdout) => {
        if (!error) return resolve(stdout);
        // SIGKILL also comes from the reader's own memory guard.
        const limit = error.killed || error.signal === "SIGKILL" || (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        reject(new ValidationError(limit ? "This database took too long to read or is too large, so it was not imported." : "This database could not be read."));
      }
    );
  });
}

function problem(answer: Answer): ValidationError {
  if (answer.reason === "table_not_found") return new ValidationError("That table doesn't exist in the uploaded file.");
  if (answer.reason === "unreadable") return new ValidationError("This database could not be read.");
  if (answer.reason === "rows" || answer.reason === "size") return new ValidationError("This database is too large to import here. Contact support for help.");
  return new ValidationError("This doesn't look like a database made by the Unestra desktop app.");
}

/** Everything the desktop app stores, for the migration page. */
export async function readDesktopDatabase(organizationId: string, buffer: Buffer, options: ReadOptions = {}): Promise<DesktopExport> {
  const answer = await ask(organizationId, buffer, ["export"], options);
  if (!answer.ok || !answer.export) throw problem(answer);
  return { version: 1, schema: "civicflow-desktop-export", exportedAt: new Date().toISOString(), ...answer.export } as DesktopExport;
}

/** The tables to choose from, for the import page. */
export async function listDatabaseTables(organizationId: string, buffer: Buffer, options: ReadOptions = {}): Promise<string[]> {
  const answer = await ask(organizationId, buffer, ["tables"], options);
  if (!answer.ok || !answer.tables) throw problem(answer);
  return answer.tables;
}

/** Up to 5,000 rows of one table, as text, for the import page. */
export async function readDatabaseTable(organizationId: string, buffer: Buffer, table: string, options: ReadOptions = {}): Promise<Record<string, string>[]> {
  if (table.length > 200 || table.includes("\0")) throw problem({ ok: false, reason: "table_not_found" });
  const answer = await ask(organizationId, buffer, ["rows", table], options);
  if (answer.reason === "virtual" || answer.reason === "columns") {
    throw new ValidationError("That table can't be read here. Save it as a CSV file and upload that instead.");
  }
  if (!answer.ok || !answer.rows) throw problem(answer);
  return answer.rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, String(value ?? "")])));
}

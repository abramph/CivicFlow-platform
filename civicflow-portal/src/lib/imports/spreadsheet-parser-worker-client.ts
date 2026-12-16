import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  SpreadsheetValidationError,
  SPREADSHEET_LIMITS,
  type ParsedSpreadsheet,
  type SpreadsheetRejectionReason,
} from "./spreadsheet-parser";

/**
 * Reads an uploaded spreadsheet in a process of its own
 * (spreadsheet-parser-worker-entry.ts), so that a file that needs too much
 * memory or time can only end that process. The parent's timer keeps working
 * while the file is read, and everything that comes back is checked again and
 * rebuilt on objects without a prototype.
 */

const WORKER_RESULT_LIMITS = {
  /** Defense in depth on top of the worker's own SPREADSHEET_LIMITS
   * enforcement -- re-checked here in case a compromised or buggy worker
   * ever returned something out of bounds. */
  maxRows: SPREADSHEET_LIMITS.maxRows,
  maxColumns: SPREADSHEET_LIMITS.maxColumns,
  maxCells: SPREADSHEET_LIMITS.maxCells,
  maxFieldLength: SPREADSHEET_LIMITS.maxCellLength,
  /** All text together. The reader has a lower limit of its own. */
  maxSerializedBytes: 100 * 1024 * 1024,
};

export interface WorkerParseOptions {
  /** Only the first rows are sent back; the whole file is still checked. 0 means all. */
  previewRows?: number;
  /** Send all the rows of a small file, whatever previewRows says. */
  allIfSmall?: boolean;
  /** Hard wall-clock ceiling; the process is ended if this elapses. */
  timeoutMs?: number;
  /** V8 heap ceiling for the process. */
  maxOldGenerationSizeMb?: number;
  maxYoungGenerationSizeMb?: number;
}

const DEFAULT_OPTIONS: Required<WorkerParseOptions> = {
  previewRows: 0,
  allIfSmall: false,
  timeoutMs: SPREADSHEET_LIMITS.parseTimeoutMs,
  // The largest file allowed (50,000 rows, 13 columns) needs about 350 MB.
  maxOldGenerationSizeMb: 384,
  maxYoungGenerationSizeMb: 64,
};

const COMPILED_WORKER_PATH = join(process.cwd(), "dist-workers", "spreadsheet-parser-worker-entry.js");
const SOURCE_WORKER_PATH = join(__dirname, "spreadsheet-parser-worker-entry.ts");

/** Resolves which worker script to load, or `null` if none is safely
 * usable -- always prefers the precompiled, dependency-free CommonJS
 * artifact emitted by scripts/build-worker.mjs during `npm run build`.
 * This is the "demonstrated" path the build actually produces, not an
 * assumption that a source .ts file happens to be executable at
 * runtime.
 *
 * Fail-closed in production, deployment-review follow-up: under
 * `NODE_ENV=production`, the source .ts + tsx fallback is never used,
 * full stop -- `tsx` is a devDependency (may not even be installed in a
 * production container) and silently falling back to a dev-only
 * TypeScript loader for untrusted-file parsing in production is exactly
 * the kind of "pretend the boundary exists" behavior this review warned
 * against. If the compiled artifact is missing in production, this
 * returns `null` and the caller rejects the request outright (no worker
 * is created, no parse is attempted) rather than silently degrading to
 * an unverified code path. The source-fallback stays available in
 * every other NODE_ENV (dev / test / unset -- e.g. Vitest, which does
 * not set NODE_ENV=production) precisely because `tsx` is genuinely
 * present there. */
function resolveWorkerScript(): { path: string; execArgv: string[] } | null {
  if (existsSync(COMPILED_WORKER_PATH)) {
    return { path: COMPILED_WORKER_PATH, execArgv: [] };
  }
  if (process.env.NODE_ENV === "production") {
    return null;
  }
  return { path: SOURCE_WORKER_PATH, execArgv: ["--require", "tsx/cjs"] };
}

interface WorkerSuccessResponse {
  ok: true;
  /** Names for the values in each row, in order. */
  columns: string[];
  rows: string[][];
  totalRows: number;
  small: boolean;
}
interface WorkerFailureResponse {
  ok: false;
  reason: string;
  message: string;
}
type WorkerResponse = WorkerSuccessResponse | WorkerFailureResponse;

function isWorkerResponse(value: unknown): value is WorkerResponse {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.ok !== "boolean") return false;
  if (v.ok === true) return Array.isArray(v.rows);
  return typeof v.reason === "string" && typeof v.message === "string";
}

function isKnownReason(reason: string): reason is SpreadsheetRejectionReason {
  // Every reason the worker can legitimately produce is a literal from
  // SpreadsheetValidationError's own reason union, or one of the
  // isolation-boundary reasons added alongside it -- this function exists
  // to fail closed if a future worker-side change ever emits something
  // outside that contract, rather than silently forwarding an arbitrary
  // string as if it were a validated rejection reason.
  const known: Set<string> = new Set([
    "EMPTY_FILE", "UNSUPPORTED_FORMAT", "FORMAT_MISMATCH", "NOT_A_ZIP_CONTAINER",
    "ENCRYPTED_ARCHIVE", "MACRO_WORKBOOK", "EXTERNAL_LINKS", "PATH_TRAVERSAL_ENTRY",
    "TOO_MANY_ZIP_ENTRIES", "UNCOMPRESSED_SIZE_BUDGET_EXCEEDED", "MALFORMED_ZIP",
    "NO_DATA_ROWS", "TOO_MANY_SHEETS", "TOO_MANY_ROWS", "TOO_MANY_COLUMNS",
    "TOO_MANY_CELLS", "CELL_TOO_LONG", "DUPLICATE_HEADER", "UNSAFE_HEADER_NAME",
    "PARSE_TIMEOUT", "MALFORMED_WORKBOOK", "WORKER_TIMEOUT", "WORKER_CRASHED",
    "WORKER_RESULT_INVALID",
    // ZIP-robustness follow-up reasons -- thrown from inside the worker
    // (readZipCentralDirectory, called via parseSpreadsheetBuffer), so
    // they must round-trip through this allowlist too. Previously
    // missing here: a worker rejecting with one of these would have had
    // its specific reason silently collapsed to WORKER_CRASHED by the
    // fallback branch below, losing the actual cause.
    "ZIP64_UNSUPPORTED", "DUPLICATE_ZIP_ENTRY", "UNSUPPORTED_COMPRESSION_METHOD",
    "EXCESSIVE_COMPRESSION_RATIO",
    // Production-path follow-up -- thrown by the PARENT before worker
    // creation (resolveWorkerScript returned null), never by the worker
    // itself, but included here for completeness/consistency since it's
    // part of the same SpreadsheetRejectionReason union.
    "PARSER_UNAVAILABLE",
    // Auth-ordering follow-up (.xls message unification) -- thrown inside
    // the worker's parseSpreadsheetBuffer() for a claimed .xls extension.
    "LEGACY_XLS_UNSUPPORTED",
  ]);
  return known.has(reason);
}

/** Rebuilds a worker-returned row onto a fresh null-prototype object and
 * re-enforces field/column limits -- structured clone does not preserve
 * Object.create(null) (verified directly), so this re-establishes the
 * same safety property spreadsheet-parser.ts's own createSafeRow()
 * provides, rather than trusting the clone to have carried it across the
 * boundary. */
function rebuildRowSafely(row: unknown): Record<string, string> {
  const safe = Object.create(null) as Record<string, string>;
  if (typeof row !== "object" || row === null) return safe;
  const entries = Object.entries(row as Record<string, unknown>);
  if (entries.length > WORKER_RESULT_LIMITS.maxColumns) {
    throw new SpreadsheetValidationError("WORKER_RESULT_INVALID", "The parsed file's structure could not be validated.");
  }
  for (const [key, value] of entries) {
    if (typeof value !== "string" || value.length > WORKER_RESULT_LIMITS.maxFieldLength) {
      throw new SpreadsheetValidationError("WORKER_RESULT_INVALID", "The parsed file's structure could not be validated.");
    }
    safe[key] = value;
  }
  return safe;
}

/** Validates and rebuilds an entire worker-returned row array in one
 * pass: re-enforces the total cell-count budget (defense in depth,
 * matching the worker's own check) and a total serialized-byte budget
 * (maxSerializedBytes) -- bounding the total structured-clone payload
 * size, independent of the row/column/cell counts checked elsewhere, in
 * case a pathological shape passes those individually while still
 * producing an enormous result. Throws SpreadsheetValidationError
 * ("WORKER_RESULT_INVALID") on any violation. */
function validateAndRebuildRows(rows: unknown[]): Record<string, string>[] {
  let totalCells = 0;
  let totalBytes = 0;
  return rows.map((row) => {
    totalCells += Object.keys(row as object).length;
    if (totalCells > WORKER_RESULT_LIMITS.maxCells) {
      throw new SpreadsheetValidationError("WORKER_RESULT_INVALID", "The parsed file's structure could not be validated.");
    }
    const safeRow = rebuildRowSafely(row);
    // Real UTF-8 byte length (not just JS string .length, which
    // undercounts multi-byte characters) of each field, summed as a
    // cheap running proxy for the eventual serialized/structured-clone
    // size. Doesn't add JSON's own quote/comma/key overhead, so this
    // slightly underestimates true serialized bytes, but catching it
    // here (incrementally, during the same pass rebuildRowSafely
    // already makes) is far cheaper than a separate full
    // JSON.stringify(...).length pass over already-validated output
    // just to measure it.
    for (const value of Object.values(safeRow)) {
      totalBytes += Buffer.byteLength(value, "utf-8");
      if (totalBytes > WORKER_RESULT_LIMITS.maxSerializedBytes) {
        throw new SpreadsheetValidationError("WORKER_RESULT_INVALID", "The parsed file's structure could not be validated.");
      }
    }
    return safeRow;
  });
}

/** Gives each row its column names. Anything unexpected is refused. */
function nameColumns(response: WorkerSuccessResponse): Record<string, string>[] {
  const { columns, rows } = response;
  if (!Array.isArray(columns) || !columns.every((c) => typeof c === "string") || !rows.every((r) => Array.isArray(r) && r.length === columns.length)) {
    throw invalidResult();
  }
  return rows.map((values) => {
    const row = Object.create(null) as Record<string, string>;
    columns.forEach((column, i) => {
      row[column] = values[i];
    });
    return row;
  });
}

const invalidResult = () => new SpreadsheetValidationError("WORKER_RESULT_INVALID", "The parsed file's structure could not be validated.");
const crashed = () => new SpreadsheetValidationError("WORKER_CRASHED", "This file is too complex to import. Copy the rows to a new workbook, or save it as a CSV file, and try again.");

/**
 * Same contract as parseSpreadsheetBuffer(): throws SpreadsheetValidationError
 * for every rejection, including a reader that ran out of time or memory.
 */
export async function parseSpreadsheetBufferIsolated(
  buffer: Buffer,
  claimedExtension: string,
  options: WorkerParseOptions = {}
): Promise<ParsedSpreadsheet> {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const extension = claimedExtension.toLowerCase().replace(/^\./, "");
  const resolved = resolveWorkerScript();
  if (!resolved) {
    // Fail closed: nothing is started and nothing is read.
    throw new SpreadsheetValidationError(
      "PARSER_UNAVAILABLE",
      "The file import service is temporarily unavailable. Please try again shortly."
    );
  }

  const output = await new Promise<Buffer>((resolve, reject) => {
    const reader = spawn(
      process.execPath,
      [
        `--max-old-space-size=${opts.maxOldGenerationSizeMb}`,
        `--max-semi-space-size=${Math.max(1, Math.floor(opts.maxYoungGenerationSizeMb / 3))}`,
        ...resolved.execArgv,
        resolved.path,
        extension.slice(0, 20),
        String(opts.previewRows),
        opts.allIfSmall ? "1" : "",
      ],
      // No secrets: the reader gets none of the server's environment.
      { stdio: ["pipe", "pipe", "ignore"], env: { NODE_ENV: process.env.NODE_ENV ?? "development" } }
    );
    const pieces: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reader.kill("SIGKILL");
      if (error) reject(error);
      else resolve(Buffer.concat(pieces));
    };
    const timer = setTimeout(
      () => finish(new SpreadsheetValidationError("WORKER_TIMEOUT", "This file took too long to process and was rejected.")),
      opts.timeoutMs
    );

    reader.once("error", () => finish(crashed()));
    reader.once("close", (code) => finish(code === 0 ? null : crashed()));
    reader.stdout.on("data", (piece: Buffer) => {
      if (settled) return;
      size += piece.length;
      if (size > WORKER_RESULT_LIMITS.maxSerializedBytes) return finish(invalidResult());
      pieces.push(piece);
    });
    reader.stdout.on("error", () => {});
    // The reader may end before it has taken the whole file.
    reader.stdin.on("error", () => {});
    reader.stdin.end(buffer);
  });

  let answer: unknown;
  try {
    answer = JSON.parse(output.toString("utf-8"));
  } catch {
    throw invalidResult();
  }
  if (!isWorkerResponse(answer)) throw invalidResult();
  if (answer.ok === false) {
    throw new SpreadsheetValidationError(isKnownReason(answer.reason) ? answer.reason : "WORKER_CRASHED", answer.message);
  }
  if (answer.rows.length > WORKER_RESULT_LIMITS.maxRows) throw invalidResult();
  if (!Number.isSafeInteger(answer.totalRows) || answer.totalRows < answer.rows.length) throw invalidResult();
  return { format: extension === "csv" ? "csv" : "xlsx", rows: validateAndRebuildRows(nameColumns(answer)), totalRows: answer.totalRows, small: answer.small === true };
}

/** Test-only access to this module's internal validation helpers -- the
 * parent-side re-validation of a worker's response (malformed shape,
 * oversized result, non-string field values) is a real security
 * boundary worth testing directly, not just indirectly through a real
 * worker's (well-behaved) output. */
export const __testables = { isWorkerResponse, isKnownReason, rebuildRowSafely, validateAndRebuildRows, WORKER_RESULT_LIMITS };

import type { DesktopExport } from "@/lib/migration-import";
import { ValidationError } from "@/lib/validation";

/** Parsing blocks the server and can take many times the file's size in memory. */
export const MAX_JSON_BYTES = 10 * 1024 * 1024;
export const MAX_JSON_PARTS = 1_000_000;

const LISTS = ["members", "categories", "events", "campaigns", "meetings", "attendance", "transactions", "financialTransactions", "expenditures"] as const;
const TOO_LARGE = "This export is too large to import here. Contact support for help.";

/** The desktop app's own export file, checked before and after it is parsed. */
export function readDesktopExportJson(buffer: Buffer): DesktopExport {
  if (buffer.length > MAX_JSON_BYTES) throw new ValidationError(TOO_LARGE);
  let parts = 0;
  for (const byte of buffer) {
    if ((byte === 0x2c || byte === 0x5b || byte === 0x7b) && ++parts > MAX_JSON_PARTS) throw new ValidationError(TOO_LARGE);
  }

  let data: DesktopExport;
  try {
    data = JSON.parse(buffer.toString("utf-8")) as DesktopExport;
  } catch {
    throw new ValidationError("Invalid JSON file");
  }
  if (data?.schema !== "civicflow-desktop-export") {
    throw new ValidationError(
      "Unrecognized export format. Export the file from Unestra desktop (Settings → Export for Cloud Migration)."
    );
  }
  for (const list of LISTS) {
    const rows: unknown = data[list];
    if (rows != null && (!Array.isArray(rows) || rows.some((row) => row === null || typeof row !== "object"))) {
      throw new ValidationError("This export file is damaged. Export it again from Unestra desktop.");
    }
  }
  return data;
}

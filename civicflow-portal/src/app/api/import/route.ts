import { withApiErrorHandling } from "@/lib/api-route";
import { requirePermission } from "@/lib/auth-guards";
import { prisma } from "@/lib/prisma";
import { importMembers, buildFieldGetter, parseDate } from "@/lib/member-import";
import { importPtaHouseholds, importHoaProperties } from "@/lib/vertical-import";
import { requirePtaAccess } from "@/lib/labs/pta/guard";
import { requireHoaPropertyWrite, requireHoaResidentWrite } from "@/lib/hoa/guard";
import { PERMISSIONS } from "@/lib/rbac";
import { FUTURE_PAYMENT_MESSAGE, isFutureDay, paymentTimeZone } from "@/lib/payments/payment-day";
import { requireRateLimit } from "@/lib/rate-limit";
import { SpreadsheetValidationError, LEGACY_XLS_MESSAGE } from "@/lib/imports/spreadsheet-parser";
import { withImportTurn } from "@/lib/imports/import-turn";
import { readIfSmall, parseUploadedSpreadsheet, ParseAdmissionDeniedError } from "@/lib/imports/parse-spreadsheet-isolated";
import { withUpload } from "@/lib/uploads/read-upload";
import { readMapping } from "@/lib/imports/column-mapping";
import { listDatabaseTables, readDatabaseTable } from "@/lib/imports/desktop-database";

export const runtime = "nodejs";

// An upload takes about four times its size in memory.
const MAX_BYTES = 20 * 1024 * 1024;

// ── helpers ───────────────────────────────────────────────────────────────────

/** Security Patch A -- routes through the hardened shared parser.
 * Worker-isolation follow-up -- now via parseUploadedSpreadsheet(),
 * which runs the actual parse in an isolated, heap-bounded worker
 * thread behind organization-scoped admission control, rather than
 * directly in this request's own event loop. Rejections surface as the
 * caller's existing plain-message convention. */
async function parseSpreadsheet(buffer: Buffer, extension: string, organizationId: string, previewRows: number): Promise<ParsedFile> {
  const { rows, totalRows } = await parseUploadedSpreadsheet(buffer, extension, organizationId, { previewRows });
  return { rows, totalRows: totalRows ?? rows.length };
}

/** The answer for a file that could not be read. */
function readFailure(err: unknown): Response {
  if (err instanceof ParseAdmissionDeniedError) {
    return Response.json(
      { ok: false, error: err.message, retryAfterSeconds: err.retryAfterSeconds },
      { status: 429, headers: { "Retry-After": String(err.retryAfterSeconds) } }
    );
  }
  if (err instanceof SpreadsheetValidationError) {
    return Response.json({ error: err.message }, { status: 400 });
  }
  if (String(err).includes("table_required")) {
    return Response.json({ error: "Please select a table from the SQLite file." }, { status: 400 });
  }
  throw err;
}

const PREVIEW_ROWS = 5;
type ParsedFile = { rows: Record<string, string>[]; totalRows: number };

async function parseFile(buffer: Buffer, filename: string, organizationId: string, previewRows: number, table?: string): Promise<ParsedFile> {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (ext === "db" || ext === "sqlite") {
    if (!table) throw new Error("table_required");
    const rows = await readDatabaseTable(organizationId, buffer, table);
    return { rows, totalRows: rows.length };
  }
  // Security Patch A -- previously any extension other than .db/.sqlite
  // fell through to the spreadsheet parser unconditionally (a file named
  // "malicious.exe" would have been handed straight to XLSX.read()).
  // Legacy binary .xls is no longer accepted -- see
  // docs/security/spreadsheet-import-hardening.md for the removal
  // rationale; users are asked to re-save as .xlsx or .csv. Decided
  // purely from the claimed extension, before parseSpreadsheet() (and
  // therefore detectFormat()/the worker) ever runs -- a .xls-claimed file
  // is never given the chance to be treated as a valid workbook.
  if (ext === "xls") {
    throw new SpreadsheetValidationError("LEGACY_XLS_UNSUPPORTED", LEGACY_XLS_MESSAGE);
  }
  if (ext !== "csv" && ext !== "xlsx") {
    throw new SpreadsheetValidationError("UNSUPPORTED_FORMAT", "Unsupported file type. Please upload a .csv or .xlsx file (or a .db/.sqlite export).");
  }
  return parseSpreadsheet(buffer, ext, organizationId, previewRows);
}

function parseMoney(val: string): number | null {
  const n = parseFloat(String(val).replace(/[^0-9.\-]/g, ""));
  return isNaN(n) ? null : n;
}

// ── importers ─────────────────────────────────────────────────────────────────
// importMembers lives in src/lib/member-import.ts (imported above) — Next.js's
// App Router route type-checking only permits a fixed set of exports from a
// route.ts file, so shared/testable logic can't be exported from here directly.

async function importContributions(
  rows: Record<string, string>[],
  mapping: Record<string, string>,
  organizationId: string,
  preview: boolean
) {
  const results: { row: number; status: "ok" | "error"; message?: string }[] = [];
  const getField = buildFieldGetter(mapping);
  const timeZone = await paymentTimeZone(organizationId);

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const get = (field: string) => getField(row, field);

    const amount = parseMoney(get("amount"));
    const date = parseDate(get("contributionDate"));

    if (!amount || amount <= 0) {
      results.push({ row: i + 2, status: "error", message: "Invalid or missing amount" });
      continue;
    }
    if (!date) {
      results.push({ row: i + 2, status: "error", message: "Invalid or missing date" });
      continue;
    }
    if (isFutureDay(date, timeZone)) {
      results.push({ row: i + 2, status: "error", message: FUTURE_PAYMENT_MESSAGE });
      continue;
    }

    if (preview) {
      results.push({ row: i + 2, status: "ok" });
      continue;
    }

    try {
      const memberEmail = get("memberEmail");
      let memberId: string | null = null;
      if (memberEmail) {
        const member = await prisma.orgMember.findFirst({
          where: { organizationId, email: memberEmail },
          select: { id: true },
        });
        memberId = member?.id ?? null;
      }

      const rawMethod = get("paymentMethod").toUpperCase().replace(/\s+/g, "_");
      const validMethods = [
        "CASH", "CHECK", "CREDIT_CARD", "DEBIT_CARD", "CARD", "ACH",
        "ZELLE", "CASH_APP", "VENMO", "PAYPAL", "STRIPE", "ZEFFY", "OTHER",
      ];
      const paymentMethod = validMethods.includes(rawMethod) ? rawMethod : "OTHER";

      await prisma.contribution.create({
        data: {
          organizationId,
          memberId,
          amount,
          contributionDate: date,
          paymentMethod: paymentMethod as never,
          notes: get("notes") || null,
          source: "IMPORT",
        },
      });
      results.push({ row: i + 2, status: "ok" });
    } catch (err) {
      results.push({ row: i + 2, status: "error", message: String(err) });
    }
  }

  return results;
}

// ── route ─────────────────────────────────────────────────────────────────────

const IMPORT_TYPES = ["members", "contributions", "pta-households", "hoa-properties"] as const;
type ImportTypeValue = (typeof IMPORT_TYPES)[number];

/**
 * Permission gating is branched by import type rather than a single fixed
 * permission, since "members:write" isn't the right gate for PTA households
 * or HOA properties — those go through requirePtaAccess/requireHoaProperty*
 * (which also check the organization's actual vertical, not just an RBAC
 * permission string) so a Community-vertical org whose STAFF role happens to
 * technically hold pta:households:manage can't use this to create PTA data.
 */
async function requireImportPermission(
  importType: ImportTypeValue
): Promise<{ organizationId: string; actorUserId: string; actorEmail: string | null }> {
  if (importType === "pta-households") {
    const { organizationId, session } = await requirePtaAccess(PERMISSIONS.PTA_HOUSEHOLDS_MANAGE);
    return { organizationId, actorUserId: session.userId, actorEmail: session.userEmail ?? null };
  }
  if (importType === "hoa-properties") {
    const { organizationId, session } = await requireHoaPropertyWrite();
    await requireHoaResidentWrite();
    return { organizationId, actorUserId: session.userId, actorEmail: session.userEmail ?? null };
  }
  const { organizationId, session } = await requirePermission("members:write", "throw");
  return { organizationId, actorUserId: session.userId, actorEmail: session.userEmail ?? null };
}

export async function POST(request: Request) {
  return withApiErrorHandling(async () => {
    // Auth-ordering follow-up -- everything in this block runs before a
    // single byte of the request body is read. `type` used to live in
    // the multipart body itself, which made that structurally
    // impossible (the type-specific permission check below needs to
    // know which permission to check before it can run). Moving it to a
    // query parameter is what makes the ordering below possible at all
    // -- see ImportPageClient.tsx's three call sites, updated to match.
    const importTypeRaw = new URL(request.url).searchParams.get("type") ?? "";
    if (!IMPORT_TYPES.includes(importTypeRaw as ImportTypeValue)) {
      return Response.json({ error: "Invalid import type" }, { status: 400 });
    }
    const importType = importTypeRaw as ImportTypeValue;

    // Authentication, organization/subscription resolution, and the
    // type-specific import permission -- requireImportPermission's own
    // dispatch (requirePermission/requirePtaAccess/requireHoaProperty*)
    // bottoms out in requireOrganization(), which checks session
    // authentication, then organization membership, then the
    // subscription/entitlement gate, in that order, before this
    // function's own permission check runs on top. All of it happens
    // before any request-body access.
    const { organizationId, actorUserId, actorEmail } = await requireImportPermission(importType);

    // Organization-scoped (not IP-scoped): keyed by organizationId,
    // already resolved from the just-verified session above, so one
    // organization's usage can never exhaust another's allowance
    // regardless of which IP a given staff member's request comes from.
    // Runs after authorization (so an unauthorized caller is rejected on
    // its own merits, not confused with a rate-limit response) but still
    // before any request-body access.
    const limited = await requireRateLimit({
      scope: "api:import:legacy",
      request,
      limit: 20,
      windowMs: 60_000,
      key: organizationId,
    });
    if (limited) return limited;

    // Everything above runs before any of the body is read.
    return withUpload(request, { maxFileBytes: MAX_BYTES, caller: organizationId }, async (form) => {
      const file = form.get("file") as File | null;
      const mappingRaw = String(form.get("mapping") ?? "{}");
      const preview = form.get("preview") === "1";
      const table = form.get("table") ? String(form.get("table")) : undefined;
      const listTables = form.get("listTables") === "1";

      if (!file) return Response.json({ error: "No file uploaded" }, { status: 400 });

      const buffer = Buffer.from(await file.arrayBuffer());
      const ext = file.name.toLowerCase().split(".").pop();
      const isSqlite = ext === "db" || ext === "sqlite";
      let ready: ParsedFile | null = null;
      const work = async (): Promise<Response> => {
        let rows: Record<string, string>[];
        let totalRows: number;
        try {
          // SQLite: list available tables before requiring a type selection
          if (isSqlite && listTables) {
            return Response.json({ ok: true, tables: await listDatabaseTables(organizationId, buffer) });
          }
          ({ rows, totalRows } = ready ?? await parseFile(buffer, file.name, organizationId, preview ? PREVIEW_ROWS : 0, table));
        } catch (err) {
          return readFailure(err);
        }

        if (rows.length === 0) {
          return Response.json({ error: "File is empty or has no data rows" }, { status: 400 });
        }

        const mapping = readMapping(mappingRaw);
        if (!mapping) return Response.json({ error: "The column choices could not be read. Please try again." }, { status: 400 });
        const headers = Object.keys(rows[0]);

        if (preview) {
          return Response.json({
            ok: true,
            headers,
            preview: rows.slice(0, PREVIEW_ROWS),
            totalRows,
          });
        }

        let results;
        if (importType === "members") {
          results = await importMembers(rows, mapping, organizationId, false);
        } else if (importType === "contributions") {
          results = await importContributions(rows, mapping, organizationId, false);
        } else if (importType === "pta-households") {
          results = await importPtaHouseholds(rows, mapping, organizationId, actorUserId, actorEmail, false);
        } else {
          results = await importHoaProperties(rows, mapping, organizationId, actorUserId, actorEmail, false);
        }

        const imported = results.filter((r) => r.status === "ok").length;
        const errors = results.filter((r) => r.status === "error");

        return Response.json({ ok: true, imported, errors, total: rows.length });
      };
      const isSpreadsheet = ext === "csv" || ext === "xlsx";
      // A list of tables exists only for a database, and other kinds of files
      // are refused without being read.
      if (preview || (isSqlite ? listTables : !isSpreadsheet)) return work();
      if (isSpreadsheet) {
        try {
          const parsed = await readIfSmall(buffer, ext, organizationId);
          if (parsed) ready = { rows: parsed.rows, totalRows: parsed.rows.length };
        } catch (err) {
          return readFailure(err);
        }
      }
      return withImportTurn(organizationId, work, ready !== null);
    });
  });
}

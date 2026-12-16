import { BodyError, boundedStream, declaredLength } from "@/lib/uploads/bounded-body";

/**
 * Reads a multipart upload. It is kept in memory while it is parsed, in several
 * copies, so the size of one upload and of all uploads together is bounded.
 *
 * The totals belong to this process, like those in parse-admission.ts.
 */
const MEGABYTE = 1024 * 1024;
/** Room for the parts of a form around the file itself. */
const FORM_OVERHEAD = 256 * 1024;
/** Our forms have ten fields at most. Each part costs far more memory than its bytes. */
const MAX_PARTS = 40;
/** A part's name, file name and type. They are copied many times while parsing. */
const MAX_PART_HEADERS = 16 * 1024;

/** Counted in received bytes. Memory in use is about four times as much. */
export const uploadTotalsForTests = { allBytes: 44 * MEGABYTE, callerBytes: 22 * MEGABYTE };

let held = 0;
const heldBy = new Map<string, number>();
export const heldBytesForTests = () => held;

const BUSY = "Other files are being uploaded right now. Please try again shortly.";

function hold(caller: string, bytes: number): void {
  held += bytes;
  const mine = (heldBy.get(caller) ?? 0) + bytes;
  if (mine > 0) heldBy.set(caller, mine);
  else heldBy.delete(caller);
}

/** Whether `more` bytes fit. A file larger than the totals may only go alone. */
function fits(caller: string, own: number, more: number, large: boolean): boolean {
  if (large) return held === own;
  return held + more <= uploadTotalsForTests.allBytes && (heldBy.get(caller) ?? 0) + more <= uploadTotalsForTests.callerBytes;
}

/** Counts the parts of a body that arrives in pieces, and the size of their names. */
function partCounter(boundary: string): (chunk: Uint8Array) => void {
  const separator = Buffer.from(`--${boundary}`);
  const blankLine = Buffer.from("\r\n\r\n");
  // Long enough to find either of them when it is cut in two, and too short
  // to hold a whole separator, so nothing is counted twice.
  const keep = Math.max(separator.length - 1, blankLine.length - 1);
  let tail = Buffer.alloc(0);
  let parts = 0;
  /** Bytes of the current part's headers so far, or null in its contents. */
  let headers: number | null = null;
  return (chunk) => {
    const text = Buffer.concat([tail, chunk]);
    const rest = Math.max(0, text.length - keep);
    let at = 0;
    for (;;) {
      if (headers === null) {
        const found = text.indexOf(separator, at);
        if (found === -1) break;
        if (++parts > MAX_PARTS + 1) throw new BodyError(400, "This form has too many parts.");
        at = found + separator.length;
        headers = 0;
      } else {
        const end = text.indexOf(blankLine, at);
        headers += Math.max(0, (end === -1 ? rest : end) - at);
        if (headers > MAX_PART_HEADERS) throw new BodyError(400, "The name of this file is too long.");
        if (end === -1) break;
        at = end;
        headers = null;
      }
    }
    tail = Buffer.from(text.subarray(rest));
  };
}

/**
 * Runs `handle` with the form of `request`. `caller` is the organization, or
 * the user where that isn't known yet. The memory counts as used until
 * `handle` has finished. `code` is added to refusals for clients that expect it.
 */
export async function withUpload(
  request: Request,
  { maxFileBytes, caller, code }: { maxFileBytes: number; caller: string; code?: string },
  handle: (form: FormData) => Promise<Response>
): Promise<Response> {
  const refuse = (status: number, error: string) =>
    Response.json(
      { ok: false, error, ...(code ? { code } : {}), ...(status === 429 ? { retryAfterSeconds: 10 } : {}) },
      { status, headers: status === 429 ? { "Retry-After": "10" } : undefined }
    );
  const tooLarge = () => refuse(413, `File too large (max ${Math.floor(maxFileBytes / MEGABYTE)} MB)`);
  const unreadable = () => refuse(400, "Could not read the uploaded file. Please try again.");

  const type = request.headers.get("content-type") ?? "";
  if (!type.toLowerCase().startsWith("multipart/form-data")) {
    return refuse(415, "Unsupported content type. Expected a multipart/form-data file upload.");
  }
  const max = maxFileBytes + FORM_OVERHEAD;
  const declared = declaredLength(request);
  if (declared !== null && declared > maxFileBytes) return tooLarge();
  const found = /;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type);
  const boundary = found?.[1] ?? found?.[2] ?? "";
  if (!/^[0-9A-Za-z'()+_,./:=?-]{1,70}$/.test(boundary) || !request.body) return unreadable();

  const large = max > uploadTotalsForTests.callerBytes;
  if (!fits(caller, 0, declared ?? 0, large)) return refuse(429, BUSY);

  let mine = 0;
  const count = partCounter(boundary);
  const body = boundedStream(request.body, max, (chunk) => {
    count(chunk);
    // Counted as it arrives: a silent connection takes nothing from the others.
    if (!fits(caller, mine, chunk.byteLength, large)) throw new BodyError(429, BUSY);
    mine += chunk.byteLength;
    hold(caller, chunk.byteLength);
  });
  try {
    let form: FormData;
    try {
      // The boundary that was counted is the one that is used.
      form = await new Response(body, { headers: { "content-type": `multipart/form-data; boundary="${boundary}"` } }).formData();
    } catch (error) {
      const cause = error instanceof Error && error.cause ? error.cause : error;
      if (cause instanceof BodyError) return cause.status === 413 ? tooLarge() : refuse(cause.status, cause.message);
      return unreadable();
    }
    let text = 0;
    for (const value of form.values()) {
      if (typeof value === "string") text += value.length;
      else if (value.size > maxFileBytes) return tooLarge();
    }
    if (text > FORM_OVERHEAD) return refuse(400, "The text in this form is too long.");
    return await handle(form);
  } finally {
    hold(caller, -mine);
  }
}

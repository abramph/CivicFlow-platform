import { z } from "zod";
import { BodyError, readJson } from "@/lib/uploads/bounded-body";
import { isDay, isMomentInput, momentFromInput } from "@/lib/calendar-dates";

export class ValidationError extends Error {
  constructor(message: string, readonly details?: unknown, readonly status: number = 400) {
    super(message);
    this.name = "ValidationError";
  }
}

export async function parseJsonBody<T>(
  request: Request,
  schema: z.ZodSchema<T>,
  maxBytes?: number
): Promise<T> {
  let payload: unknown;
  try {
    payload = await readJson(request, maxBytes);
  } catch (error) {
    if (error instanceof BodyError) throw new ValidationError(error.message);
    throw new ValidationError("Invalid JSON body");
  }

  const result = schema.safeParse(payload);
  if (!result.success) {
    // A long list can have an error for each value in it.
    const first = new z.ZodError(result.error.issues.slice(0, 50));
    throw new ValidationError("Validation failed", first.flatten());
  }

  return result.data;
}

export function jsonError(message: string, status = 400, details?: unknown, referenceId?: string): Response {
  return Response.json(
    {
      ok: false,
      error: message,
      ...(details ? { details } : {}),
      ...(referenceId ? { referenceId } : {}),
    },
    { status }
  );
}

/** A moment as it comes in: an exact instant (phone apps) or what was typed on
 *  the organization's clock. Read it with momentFromInput() or readMoments(). */
export const momentText = z.string().refine(isMomentInput, "Invalid date and time");
/** A day ("2026-12-31"), or an instant from an older form. */
export const dayText = z.string().refine((value) => isDay(value) || isMomentInput(value), "Invalid date");

/** The named fields as moments, on the organization's clock. */
export function readMoments<T extends object, K extends keyof T>(input: T, fields: readonly K[], timeZone: string) {
  const read = Object.fromEntries(
    fields.filter((field) => input[field] !== undefined).map((field) => [field, input[field] ? momentFromInput(input[field] as string, timeZone) : null])
  );
  return { ...input, ...read } as { [P in keyof T]: P extends K ? Exclude<T[P], string> | Date : T[P] };
}

export { z };

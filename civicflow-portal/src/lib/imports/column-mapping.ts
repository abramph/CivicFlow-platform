/** The column choices sent with an import, or null when they can't be used. */
export function readMapping(raw: string): Record<string, string> | null {
  if (raw.length > 64 * 1024) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, string>) : null;
  } catch {
    return null;
  }
}

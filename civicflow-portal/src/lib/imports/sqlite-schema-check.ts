/**
 * Looks at a SQLite file's table of contents without starting SQLite.
 *
 * SQLite loads every definition in a file before it answers any question, and
 * can need fifty times their size in memory to do so. Its own memory limit is
 * compiled out of better-sqlite3. So the size of the definitions is added up
 * here first. Format: https://www.sqlite.org/fileformat2.html, section 1.6.
 */
export const MAX_SCHEMA_BYTES = 1024 * 1024;
export const MAX_SCHEMA_ENTRIES = 4_000;
const MAX_SCHEMA_PAGES = 4_000;

const LEAF = 0x0d;
const INTERIOR = 0x05;

export type SchemaVerdict = "ok" | "too_large" | "damaged";

/** The number at `at`, in SQLite's variable-length form, or null past the end. */
function varint(buffer: Buffer, at: number): number | null {
  let value = 0;
  for (let i = 0; i < 9; i++) {
    if (at + i >= buffer.length) return null;
    const byte = buffer[at + i];
    if (i === 8) return value * 256 + byte;
    value = value * 128 + (byte & 0x7f);
    if (byte < 0x80) return value;
  }
  return null;
}

export function checkSqliteSchema(file: Buffer): SchemaVerdict {
  if (file.length < 512) return "damaged";
  const stored = file.readUInt16BE(16);
  const pageSize = stored === 1 ? 65_536 : stored;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0 || file.length < pageSize) return "damaged";
  const pages = Math.floor(file.length / pageSize);

  const waiting = [1];
  const seen = new Set<number>();
  let bytes = 0;
  let entries = 0;

  while (waiting.length > 0) {
    const page = waiting.pop()!;
    if (page < 1 || page > pages || seen.has(page)) return "damaged";
    seen.add(page);
    if (seen.size > MAX_SCHEMA_PAGES) return "too_large";

    const start = (page - 1) * pageSize;
    const head = start + (page === 1 ? 100 : 0);
    const kind = file[head];
    if (kind !== LEAF && kind !== INTERIOR) return "damaged";
    const cells = file.readUInt16BE(head + 3);
    const pointers = head + (kind === LEAF ? 8 : 12);
    if (pointers + cells * 2 > start + pageSize) return "damaged";

    if (kind === INTERIOR) {
      if (waiting.length + cells > MAX_SCHEMA_PAGES) return "too_large";
      waiting.push(file.readUInt32BE(head + 8));
    }
    for (let i = 0; i < cells; i++) {
      const offset = file.readUInt16BE(pointers + i * 2);
      if (offset + 4 > pageSize) return "damaged";
      const cell = start + offset;
      if (kind === INTERIOR) {
        waiting.push(file.readUInt32BE(cell));
        continue;
      }
      const size = varint(file, cell);
      if (size === null) return "damaged";
      bytes += size;
      entries += 1;
      if (bytes > MAX_SCHEMA_BYTES || entries > MAX_SCHEMA_ENTRIES) return "too_large";
    }
  }
  return "ok";
}

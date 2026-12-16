import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { listDatabaseTables, readDatabaseTable, readDesktopDatabase } from "@/lib/imports/desktop-database";

const MEMBERS = "id, first_name, last_name, email, phone, address, status, join_date, city, state, zip, dob, category_id";

function database(...statements: string[]): Buffer {
  const folder = mkdtempSync(join(tmpdir(), "desktop-db-test-"));
  const path = join(folder, "test.db");
  const db = new Database(path);
  db.pragma("journal_mode = wal"); // as the desktop app does
  for (const statement of statements) db.exec(statement);
  db.pragma("wal_checkpoint(truncate)");
  db.close();
  const bytes = readFileSync(path);
  rmSync(folder, { recursive: true });
  return bytes;
}
const leftovers = () => readdirSync(tmpdir()).filter((name) => name.startsWith("unestra-database-"));

// A folder of its own, so that tests running beside this one don't show up.
const own = mkdtempSync(join(tmpdir(), "desktop-db-own-"));
beforeAll(() => void vi.stubEnv("TMPDIR", own));
afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(own, { recursive: true });
});

describe("reading a desktop database", () => {
  it("returns what the desktop app stores, and leaves no file behind", async () => {
    const result = await readDesktopDatabase(
      "org",
      database(
        `create table members (${MEMBERS})`,
        "insert into members (id, first_name, last_name) values (1, 'Pat', 'Doe')",
        "create table financial_transactions (id, member_id, amount, status)",
        "insert into financial_transactions values (1, 1, 25.5, 'POSTED'), (2, 1, 9, 'VOID'), (3, 1, 7, null)"
      )
    );
    expect(result.members).toMatchObject([{ first_name: "Pat", last_name: "Doe" }]);
    expect(result.financialTransactions).toMatchObject([{ id: 1, amount: 25.5 }, { id: 3 }]);
    expect(result).toMatchObject({ schema: "civicflow-desktop-export", events: [] });
    expect(leftovers()).toEqual([]);
  });

  it("lists the tables and returns one of them as text, whatever it is called", async () => {
    const file = database('create table "My ""list"" é" (Name, "Amount $", Photo)', `insert into "My ""list"" é" values ('Zoë', 12.5, x'ffd8ffe0'), (null, 3, null)`);
    expect(await listDatabaseTables("org", file)).toEqual(['My "list" é']);
    expect(await readDatabaseTable("org", file, 'My "list" é')).toEqual([
      { Name: "Zoë", "Amount $": "12.5", Photo: "" },
      { Name: "", "Amount $": "3", Photo: "" },
    ]);
    const text = database("create table t (a, b)", "insert into t values (cast('Zoë' as blob), x'ff00')");
    expect(await readDatabaseTable("org", text, "t")).toEqual([{ a: "Zoë", b: "" }]);
    await expect(readDatabaseTable("org", file, "other")).rejects.toThrow("That table doesn't exist");
  });

  it("gives a clear answer for other files", async () => {
    await expect(readDesktopDatabase("org", Buffer.from("not a database"))).rejects.toThrow("isn't a SQLite database");
    const damaged = database(`create table members (${MEMBERS})`);
    damaged.fill(0x41, 100, 2000);
    await expect(readDesktopDatabase("org", damaged)).rejects.toThrow("could not be read");
    expect(leftovers()).toEqual([]);
  });
});

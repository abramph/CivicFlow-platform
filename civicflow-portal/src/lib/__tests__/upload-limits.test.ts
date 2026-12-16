import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_JSON_PARTS, readDesktopExportJson } from "@/lib/imports/desktop-export-json";
import { readDesktopDatabase } from "@/lib/imports/desktop-database";
import { checkSqliteSchema, MAX_SCHEMA_ENTRIES } from "@/lib/imports/sqlite-schema-check";
import { reservedBytesForTests, uploadLimitsForTests, withUpload } from "@/lib/uploads/read-upload";

const MB = 1024 * 1024;

function database(fill: (db: Database.Database) => void, pageSize = 4096): Buffer {
  const folder = mkdtempSync(join(tmpdir(), "upload-limits-"));
  const path = join(folder, "test.db");
  const db = new Database(path);
  db.pragma(`page_size = ${pageSize}`);
  fill(db);
  db.close();
  const bytes = readFileSync(path);
  rmSync(folder, { recursive: true });
  return bytes;
}

describe("the definitions in a SQLite file", () => {
  it("accepts far more tables than the desktop app has, at every page size", () => {
    for (const size of [512, 1024, 4096, 65_536]) {
      const file = database((db) => {
        for (let i = 0; i < 300; i++) db.exec(`create table t${i} (id integer primary key, name text unique, note text)`);
      }, size);
      expect(checkSqliteSchema(file)).toBe("ok");
    }
    expect(checkSqliteSchema(database((db) => void db.exec("create table t (a)")))).toBe("ok");
  });

  it("refuses definitions that would need a lot of memory, before SQLite is started", async () => {
    const long = database((db) => void db.exec(`create table t (a default ('${"z".repeat(2 * MB)}'))`));
    const index = database((db) => {
      db.exec("create table members (id)");
      db.exec(`create index i on members(id) where id in (${"1,".repeat(600_000)}1)`);
    });
    const many = database((db) => {
      db.transaction(() => {
        for (let i = 0; i <= MAX_SCHEMA_ENTRIES; i++) db.exec(`create table t${i} (a)`);
      })();
    });
    for (const file of [long, index, many]) {
      expect(checkSqliteSchema(file)).toBe("too_large");
      const began = Date.now();
      await expect(readDesktopDatabase("org", file)).rejects.toThrow("too large to import");
      expect(Date.now() - began).toBeLessThan(25); // starting a process takes longer
    }
  });

  it("ends on files that point in circles or outside themselves", () => {
    const good = database((db) => {
      for (let i = 0; i < 300; i++) db.exec(`create table t${i} (a)`);
    });
    expect(good[100]).toBe(0x05);
    const circle = Buffer.from(good);
    circle.writeUInt32BE(1, 108);
    const outside = Buffer.from(good);
    outside.writeUInt32BE(0xfffffff0, 108);
    const cells = Buffer.from(good);
    cells.writeUInt16BE(0xffff, 103);
    const offset = Buffer.from(good);
    offset.writeUInt16BE(0xffff, 112);
    const pageSize = Buffer.from(good);
    pageSize.writeUInt16BE(3, 16);
    for (const file of [circle, outside, cells, offset, pageSize, good.subarray(0, 300), good.subarray(0, 4096)]) {
      expect(checkSqliteSchema(file)).toBe("damaged");
    }
    // Whatever the bytes are, there is an answer.
    for (let i = 0; i < 3000; i++) {
      const random = Buffer.from(good);
      for (let k = 0; k < 8; k++) random[16 + Math.floor(Math.random() * 400)] = Math.floor(Math.random() * 256);
      expect(["ok", "too_large", "damaged"]).toContain(checkSqliteSchema(random));
    }
  });
});

describe("the desktop app's JSON export", () => {
  const read = (value: unknown) => readDesktopExportJson(Buffer.from(typeof value === "string" ? value : JSON.stringify(value)));
  it("reads an ordinary export", () => {
    const file = { schema: "civicflow-desktop-export", members: [{ id: 1, first_name: "Pat, [Jr] {x}" }], events: null };
    expect(read(file)).toEqual(file);
  });
  it("refuses files that are too large, too dense or damaged", () => {
    expect(() => readDesktopExportJson(Buffer.alloc(11 * MB, 0x20))).toThrow("too large");
    expect(() => read(`[${"[],".repeat(MAX_JSON_PARTS)}[]]`)).toThrow("too large");
    expect(() => read("{")).toThrow("Invalid JSON");
    expect(() => read("null")).toThrow("Unrecognized export format");
    expect(() => read({ schema: "civicflow-desktop-export", members: "x" })).toThrow("damaged");
    expect(() => read({ schema: "civicflow-desktop-export", members: [null] })).toThrow("damaged");
  });
});

describe("reading an upload", () => {
  const original = { ...uploadLimitsForTests };
  afterEach(() => {
    Object.assign(uploadLimitsForTests, original);
    expect(reservedBytesForTests()).toBe(0);
  });
  const ok = async () => Response.json({ ok: true });
  function upload(bytes: number, headers: Record<string, string> = {}): Request {
    const form = new FormData();
    form.set("file", new File([new Uint8Array(bytes)], "a.db"));
    return new Request("https://portal.test/", { method: "POST", body: form, headers });
  }
  /** A body that says nothing about its size, sent a piece at a time. */
  function stream(pieces: number, wait = 0) {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
        if (sent++ < pieces) controller.enqueue(new Uint8Array(MB));
        else controller.close();
      },
    });
    const init = { method: "POST", body, duplex: "half", headers: { "content-type": "multipart/form-data; boundary=x" } };
    return { request: new Request("https://portal.test/", init as RequestInit), sent: () => sent };
  }

  it("hands over the form, and frees the memory afterwards, also after an error", async () => {
    const response = await withUpload(upload(1000), { maxFileBytes: MB, caller: "a" }, async (form) =>
      Response.json({ size: (form.get("file") as File).size, reserved: reservedBytesForTests() })
    );
    expect(await response.json()).toMatchObject({ size: 1000, reserved: MB + 256 * 1024 });
    await expect(withUpload(upload(10), { maxFileBytes: MB, caller: "a" }, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
  });

  it("refuses a file that is too large, whether or not the request admits it", async () => {
    let used = false;
    const use = async () => ((used = true), ok());
    expect((await withUpload(upload(10, { "content-length": String(90 * MB) }), { maxFileBytes: MB, caller: "a" }, use)).status).toBe(413);
    expect((await withUpload(upload(MB + 1), { maxFileBytes: MB, caller: "a" }, use)).status).toBe(413);
    const endless = stream(1000);
    expect((await withUpload(endless.request, { maxFileBytes: 3 * MB, caller: "a" }, use)).status).toBe(413);
    expect(endless.sent()).toBeLessThan(10); // it stopped reading
    const other = new Request("https://portal.test/", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect((await withUpload(other, { maxFileBytes: MB, caller: "a" }, use)).status).toBe(415);
    expect(used).toBe(false);
  });

  it("gives up on an upload that doesn't finish", async () => {
    uploadLimitsForTests.timeMs = 50;
    expect((await withUpload(stream(1000, 20).request, { maxFileBytes: 50 * MB, caller: "a" }, ok)).status).toBe(408);
  });

  it("limits what one organization, and all of them, can hold at once", async () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    const hold = async () => (await held, ok());
    const options = (caller: string) => ({ maxFileBytes: 50 * MB, caller });
    const declared = (size: number) => upload(10, { "content-length": String(size) });
    const first = withUpload(declared(50 * MB), options("a"), hold);
    const same = await withUpload(declared(10 * MB), options("a"), ok);
    expect(same.status).toBe(429);
    expect(same.headers.get("retry-after")).toBe("10");
    expect((await withUpload(declared(40 * MB), options("b"), ok)).status).toBe(429);
    expect((await withUpload(declared(10 * MB), options("b"), ok)).status).toBe(200);
    finish();
    expect((await first).status).toBe(200);
    expect((await withUpload(declared(50 * MB), options("b"), ok)).status).toBe(200);
  });
});

describe("what is left behind", () => {
  it("is nothing", async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("unestra-database-")).length;
    await readDesktopDatabase("org", database((db) => void db.exec("create table other (a)"))).catch(() => {});
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("unestra-database-")).length).toBeLessThanOrEqual(before);
  });
});

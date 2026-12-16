import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { MAX_JSON_PARTS, readDesktopExportJson } from "@/lib/imports/desktop-export-json";
import { readDesktopDatabase } from "@/lib/imports/desktop-database";
import { checkSqliteSchema, MAX_SCHEMA_ENTRIES } from "@/lib/imports/sqlite-schema-check";
import { bodyTimesForTests, readJson } from "@/lib/uploads/bounded-body";
import { parseJsonBody, z } from "@/lib/validation";
import { heldBytesForTests, withUpload } from "@/lib/uploads/read-upload";
import { readMapping } from "@/lib/imports/column-mapping";
import { withMigrationTurn } from "@/lib/imports/migration-turn";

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

/** A body that says nothing about its size, sent a piece at a time. */
function stream(pieces: Iterable<Uint8Array | number>, type = "multipart/form-data; boundary=x") {
  let sent = 0;
  let cancelled = false;
  const list = pieces[Symbol.iterator]();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = list.next();
      if (done) return controller.close();
      if (typeof value === "number") return void (await new Promise((resolve) => setTimeout(resolve, value)), controller.enqueue(new Uint8Array(1)));
      sent++;
      controller.enqueue(value);
    },
    cancel: () => void (cancelled = true),
  });
  const init = { method: "POST", body, duplex: "half", headers: { "content-type": type } };
  return { request: new Request("https://portal.test/", init as RequestInit), sent: () => sent, cancelled: () => cancelled };
}
function* times(count: number, piece: Uint8Array | number) {
  for (let i = 0; i < count; i++) yield piece;
}
const piece = new Uint8Array(MB);

describe("reading an upload", () => {
  const original = { ...bodyTimesForTests };
  afterEach(() => {
    Object.assign(bodyTimesForTests, original);
    expect(heldBytesForTests()).toBe(0);
  });
  const ok = async () => Response.json({ ok: true });
  function upload(bytes: number, headers: Record<string, string> = {}, extra: Record<string, string> = {}): Request {
    const form = new FormData();
    for (const [name, value] of Object.entries(extra)) form.set(name, value);
    form.set("file", new File([new Uint8Array(bytes)], "a.db"));
    return new Request("https://portal.test/", { method: "POST", body: form, headers });
  }

  it("hands over the form, and frees the memory afterwards, also after an error", async () => {
    const response = await withUpload(upload(1000, {}, { mapping: "{}" }), { maxFileBytes: MB, caller: "a" }, async (form) =>
      Response.json({ size: (form.get("file") as File).size, mapping: form.get("mapping"), held: heldBytesForTests() > 1000 })
    );
    expect(await response.json()).toEqual({ size: 1000, mapping: "{}", held: true });
    await expect(withUpload(upload(10), { maxFileBytes: MB, caller: "a" }, () => Promise.reject(new Error("x")))).rejects.toThrow("x");
  });

  it("refuses a file that is too large, whether or not the request admits it", async () => {
    let used = false;
    const use = async () => ((used = true), ok());
    expect((await withUpload(upload(10, { "content-length": String(90 * MB) }), { maxFileBytes: MB, caller: "a" }, use)).status).toBe(413);
    expect((await withUpload(upload(MB + 1), { maxFileBytes: MB, caller: "a", code: "X" }, use)).status).toBe(413);
    const endless = stream(times(1000, piece));
    expect((await withUpload(endless.request, { maxFileBytes: 3 * MB, caller: "a" }, use)).status).toBe(413);
    expect(endless.sent()).toBeLessThan(10);
    expect(endless.cancelled()).toBe(true);
    const other = new Request("https://portal.test/", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect((await withUpload(other, { maxFileBytes: MB, caller: "a" }, use)).status).toBe(415);
    expect(used).toBe(false);
  });

  it("refuses a form with many parts, however they are cut, and long texts", async () => {
    const part = '--x\r\nContent-Disposition: form-data; name="a"; filename="b"\r\n\r\n\r\n';
    const whole = Buffer.from(part.repeat(100_000) + "--x--\r\n");
    const inOne = stream([whole]);
    expect((await withUpload(inOne.request, { maxFileBytes: 20 * MB, caller: "a" }, ok)).status).toBe(400);
    const small = stream(Array.from(whole.subarray(0, 8000), (byte) => new Uint8Array([byte])));
    expect((await withUpload(small.request, { maxFileBytes: 20 * MB, caller: "a" }, ok)).status).toBe(400);
    expect(small.sent()).toBeLessThan(41.5 * part.length);
    expect((await withUpload(upload(10, {}, { mapping: "x".repeat(300_000) }), { maxFileBytes: MB, caller: "a" }, ok)).status).toBe(400);
    const strange = stream([whole], 'multipart/form-data; boundary="a b"');
    expect((await withUpload(strange.request, { maxFileBytes: MB, caller: "a" }, ok)).status).toBe(400);
  });

  it("refuses a very long file name, however it is cut, but not an unusual one", async () => {
    const send = (name: string, size: number) => {
      const whole = Buffer.from(`--x\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/csv\r\n\r\na,b\r\n\r\n1,2\r\n--x--\r\n`);
      return stream(Array.from({ length: Math.ceil(whole.length / size) }, (_, i) => new Uint8Array(whole.subarray(i * size, (i + 1) * size))));
    };
    for (const size of [7, 1000, 5 * MB]) {
      const long = send("n".repeat(size === 7 ? 20_000 : 4 * MB), size);
      expect((await withUpload(long.request, { maxFileBytes: 5 * MB, caller: "a" }, ok)).status).toBe(400);
      const read = await withUpload(send("ñ".repeat(250) + ".csv", size).request, { maxFileBytes: MB, caller: "a" }, async (form) =>
        Response.json(await (form.get("file") as File).text())
      );
      expect(await read.json()).toBe("a,b\r\n\r\n1,2");
    }
  });

  it("gives up on a sender that goes quiet, but not on a slow one", async () => {
    bodyTimesForTests.idleMs = 60;
    expect((await withUpload(stream([piece, 5000]).request, { maxFileBytes: 20 * MB, caller: "a" }, ok)).status).toBe(408);
    const slow = stream(times(12, 20)); // longer than the quiet limit in all
    expect((await withUpload(slow.request, { maxFileBytes: 20 * MB, caller: "a" }, ok)).status).toBe(400); // read to the end; not a form
    bodyTimesForTests.totalMs = 60;
    expect((await withUpload(stream(times(100, 20)).request, { maxFileBytes: 20 * MB, caller: "a" }, ok)).status).toBe(408);
  });

  it("limits what one organization, and all of them, can hold at once", async () => {
    let finish = () => {};
    const held = new Promise<void>((resolve) => (finish = resolve));
    const started: Promise<Response>[] = [];
    const begin = (caller: string, size: number) =>
      new Promise<void>((resolve) => {
        started.push(withUpload(upload(size), { maxFileBytes: 20 * MB, caller }, async () => (resolve(), await held, ok())));
      });
    await begin("a", 18 * MB);
    const same = await withUpload(upload(6 * MB), { maxFileBytes: 20 * MB, caller: "a" }, ok);
    expect(same.status).toBe(429);
    expect(same.headers.get("retry-after")).toBe("10");
    await begin("b", 18 * MB);
    expect((await withUpload(upload(10 * MB), { maxFileBytes: 20 * MB, caller: "c" }, ok)).status).toBe(429);
    expect((await withUpload(stream(times(20, piece)).request, { maxFileBytes: 20 * MB, caller: "c" }, ok)).status).toBe(429);
    expect((await withUpload(upload(2 * MB), { maxFileBytes: 20 * MB, caller: "c" }, ok)).status).toBe(200);
    expect((await withUpload(upload(10), { maxFileBytes: 150 * MB, caller: "c" }, ok)).status).toBe(429); // only alone
    finish();
    for (const response of await Promise.all(started)) expect(response.status).toBe(200);
    expect((await withUpload(upload(25 * MB), { maxFileBytes: 150 * MB, caller: "c" }, ok)).status).toBe(200);
  });

  it("isn't blocked by connections that promise a file and send nothing", async () => {
    const silent = [1, 2, 3].map((i) => {
      const { request } = stream([5000]);
      request.headers.set("content-length", String(20 * MB));
      return withUpload(request, { maxFileBytes: 20 * MB, caller: `s${i}` }, ok);
    });
    expect((await withUpload(upload(18 * MB), { maxFileBytes: 20 * MB, caller: "a" }, ok)).status).toBe(200);
    bodyTimesForTests.idleMs = 1;
    await Promise.all(silent);
  }, 20_000);
});

describe("ordinary requests", () => {
  it("are read up to a limit, whether or not they admit their size", async () => {
    const post = (body: string) => new Request("https://portal.test/", { method: "POST", body });
    expect(await readJson(post('{"name":"Zoë"}'))).toEqual({ name: "Zoë" });
    await expect(readJson(post("{"))).rejects.toThrow(SyntaxError);
    await expect(readJson(new Request("https://portal.test/", { method: "POST" }))).rejects.toThrow(SyntaxError);
    await expect(readJson(post(" ".repeat(MB + 1)))).rejects.toMatchObject({ status: 413 });
    const endless = stream(times(1000, piece), "application/json");
    await expect(readJson(endless.request)).rejects.toMatchObject({ status: 413 });
    expect(endless.sent()).toBeLessThan(5);
  });

  it("can't be sent as very many tiny pieces", async () => {
    const tiny = stream(times(1_000_000, new Uint8Array([32])), "application/json");
    await expect(readJson(tiny.request)).rejects.toMatchObject({ status: 400 });
    expect(tiny.sent()).toBeLessThan(4100);
    const form = stream(times(20_000_000, new Uint8Array([32])));
    expect((await withUpload(form.request, { maxFileBytes: 20 * MB, caller: "a" }, async () => Response.json({}))).status).toBe(400);
    // Pieces of an ordinary size, cut anywhere, are put together again.
    const body = Buffer.from(JSON.stringify({ text: "Zoë, [1] {2} ".repeat(50_000) }));
    const cut = Array.from({ length: Math.ceil(body.length / 701) }, (_, i) => body.subarray(i * 701, (i + 1) * 701));
    expect(await readJson(stream(cut, "application/json").request)).toEqual(JSON.parse(body.toString()));
  });

  it("can't hold very many values, and get a short answer when they are wrong", async () => {
    const post = (value: unknown) => new Request("https://portal.test/", { method: "POST", body: JSON.stringify(value) });
    const schema = z.object({ list: z.array(z.string()) });
    await expect(parseJsonBody(post({ list: Array(60_000).fill(0) }), schema)).rejects.toThrow("too many values");
    expect((await parseJsonBody(post({ list: Array(40_000).fill('a,"[{') }), schema)).list).toHaveLength(40_000);
    const error = await parseJsonBody(post({ list: Array(40_000).fill(0) }), schema).catch((e) => e);
    expect(JSON.stringify(error.details).length).toBeLessThan(5000);
  });
});

describe("imports", () => {
  it("accept column choices only as a small object", () => {
    expect(readMapping('{"First":"firstName"}')).toEqual({ First: "firstName" });
    for (const raw of ["null", "[]", "{", "3", `{"a":"${"x".repeat(70_000)}"}`]) expect(readMapping(raw)).toBeNull();
  });
  it("run one migration at a time, also after a failure", async () => {
    let finish = () => {};
    const first = withMigrationTurn(() => new Promise((resolve) => (finish = () => resolve(Response.json({})))));
    expect((await withMigrationTurn(async () => Response.json({}))).status).toBe(429);
    finish();
    expect((await first).status).toBe(200);
    await expect(withMigrationTurn(() => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect((await withMigrationTurn(async () => Response.json({}))).status).toBe(200);
  });
});

describe("what is left behind", () => {
  it("is nothing", async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("unestra-database-")).length;
    await readDesktopDatabase("org", database((db) => void db.exec("create table other (a)"))).catch(() => {});
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("unestra-database-")).length).toBeLessThanOrEqual(before);
  });
});

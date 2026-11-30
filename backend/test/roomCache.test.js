import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "room-cache-test-"));
const dbPath = path.join(tempDir, "radar-cache.db");
process.env.ROOM_CACHE_DB = dbPath;

const cache = await import("../src/roomCache.js");

after(() => {
  try {
    cache.closeRoomCache();
  } catch {
    /* ignora */
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("grava e busca a sala por nick sem diferenciar maiusculas", () => {
  const wrote = cache.upsertRoomCache({
    cid: "140495487",
    nick: "IR0NI",
    roomId: "369671886-34",
    roomName: "Arise",
  });
  assert.equal(wrote, true);

  const row = cache.getRoomCache("ir0ni", 5 * 60_000);
  assert.ok(row);
  assert.equal(row.user_cid, "140495487");
  assert.equal(row.room_id, "369671886-34");
  assert.equal(row.room_name, "Arise");
});

test("upsert atualiza a sala do mesmo cid", () => {
  cache.upsertRoomCache({
    cid: "140495487",
    nick: "IR0NI",
    roomId: "140495487-1",
    roomName: "My Room",
  });
  const row = cache.getRoomCache("IR0NI", 5 * 60_000);
  assert.equal(row.room_id, "140495487-1");
});

test("TTL respeita a idade do registro", () => {
  cache.roomCacheDb
    .prepare("UPDATE room_cache SET last_seen = datetime('now','-10 minutes')")
    .run();

  assert.equal(cache.getRoomCache("IR0NI", 5 * 60_000), null);
  assert.ok(cache.getRoomCache("IR0NI", 11 * 60_000));
});

test("stats nao expoe nick ou sala", () => {
  const stats = cache.roomCacheStats();
  assert.equal(stats.available, true);
  assert.ok(stats.rows >= 1);
  assert.equal(Object.prototype.hasOwnProperty.call(stats, "newest"), false);
});

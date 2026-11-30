import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "crawler-test-"));
const dbPath = path.join(tempDir, "radar-crawler.db");

process.env.ROOM_CACHE_DB = dbPath;
process.env.ENABLE_CRAWLER = "true";
process.env.CRAWLER_INTERVAL_MS = "1000";
process.env.CRAWLER_REQUEST_PAUSE_MS = "0";

const { initCrawler } = await import("../src/crawler.js");
const cache = await import("../src/roomCache.js");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quiet = { info() {}, warn() {}, error() {} };

const rooms = [
  { rid: "111-1", name: "Sala Teste", privacy: "public", occupancy: 1 },
  { rid: "222-2", name: "Outra Sala", privacy: "public", occupancy: 2 },
];
const peopleByRoom = new Map([
  ["111-1", [{ cid: "42", username: "ALVO" }]],
  ["222-2", [{ cid: "43", username: "OUTRO" }]],
]);

const tracker = {
  ensureLogin: async () => true,
  api: {
    lastStatus: 0,
    publicRoomCandidates: async () => rooms,
    allPublicRooms: async () => rooms,
    roster: async (rid) => peopleByRoom.get(rid) || [],
  },
};

const crawler = initCrawler({ tracker, db: cache.roomCacheDb, log: quiet });

after(() => {
  crawler.stop();
  try {
    cache.closeRoomCache();
  } catch {
    /* ignora */
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("crawler varre salas publicas e alimenta o cache", async () => {
  assert.equal(crawler.start(), true);
  const deadline = Date.now() + 5_000;
  let row = null;
  while (Date.now() < deadline) {
    row = cache.getRoomCache("ALVO", 5 * 60_000);
    if (row) break;
    await sleep(150);
  }
  crawler.stop();
  assert.ok(row, "cache deveria ter o ALVO apos o ciclo");
  assert.equal(row.user_cid, "42");
  assert.equal(row.room_id, "111-1");
  assert.equal(row.room_name, "Sala Teste");

  const stats = crawler.stats();
  assert.equal(stats.enabled, true);
  assert.ok(stats.rooms >= 1);
  assert.ok(stats.users >= 1);
  assert.ok(stats.cache.rows >= 1);
});

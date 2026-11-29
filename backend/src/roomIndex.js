import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordIndexRoom } from "./visitHistory.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "..", "data");
const dbPath =
  process.env.ROOM_INDEX_DB ||
  process.env.LOOK_HISTORY_DB ||
  path.join(dataDir, "radar.db");

const INDEX_TTL_MS = 180_000;
const WORKER_TIMEOUT_MS = 15_000;

let db = null;
let deleteRoomStmt = null;
let insertRowStmt = null;
let lookupStmt = null;
let countStmt = null;
let lastRowStmt = null;
let pruneStmt = null;

try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS indice_salas (
      room_id TEXT NOT NULL,
      nick_participante TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      PRIMARY KEY (room_id, nick_participante)
    );
    CREATE INDEX IF NOT EXISTS idx_indice_salas_nick
      ON indice_salas (nick_participante COLLATE NOCASE, timestamp DESC);
  `);

  deleteRoomStmt = db.prepare("DELETE FROM indice_salas WHERE room_id = ?");
  insertRowStmt = db.prepare(`
    INSERT INTO indice_salas (room_id, nick_participante, timestamp)
    VALUES (@room_id, @nick_participante, @timestamp)
    ON CONFLICT(room_id, nick_participante) DO UPDATE SET
      timestamp = excluded.timestamp
  `);
  lookupStmt = db.prepare(`
    SELECT room_id, timestamp
    FROM indice_salas
    WHERE nick_participante = ? COLLATE NOCASE
    ORDER BY timestamp DESC
    LIMIT 1
  `);
  countStmt = db.prepare("SELECT COUNT(*) AS count FROM indice_salas");
  lastRowStmt = db.prepare("SELECT MAX(timestamp) AS last FROM indice_salas");
  pruneStmt = db.prepare("DELETE FROM indice_salas WHERE timestamp < ?");

  console.log(`[room-index] sqlite pronto em ${dbPath}`);
} catch (error) {
  db = null;
  console.warn(`[room-index] sqlite indisponivel: ${error?.message || error}`);
}

const replaceRoom = db
  ? db.transaction((roomId, participants, timestamp) => {
      deleteRoomStmt.run(roomId);
      let saved = 0;
      for (const person of participants) {
        const nick = String(person?.username || "").trim();
        if (!nick) continue;
        insertRowStmt.run({
          room_id: roomId,
          nick_participante: nick,
          timestamp,
        });
        saved += 1;
      }
      return saved;
    })
  : null;

/** Salva o roster atual de uma sala no indice. */
export function saveRoomIndex(roomId, participants, timestamp = new Date()) {
  if (!replaceRoom) return 0;
  const id = String(roomId || "");
  if (!/^\d+-\d+$/.test(id)) return 0;
  const at = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(at.getTime())) return 0;
  try {
    return replaceRoom(id, Array.isArray(participants) ? participants : [], at.toISOString());
  } catch (error) {
    console.warn(`[room-index] falha ao salvar ${id}: ${error?.message || error}`);
    return 0;
  }
}

/** Remove o registro de uma sala que ficou vazia. */
export function clearRoomIndex(roomId) {
  if (!db || !deleteRoomStmt) return;
  const id = String(roomId || "");
  if (!/^\d+-\d+$/.test(id)) return;
  try {
    deleteRoomStmt.run(id);
  } catch {
    /* ignora */
  }
}

/** Nick -> sala mais recente conhecida. */
export function lookupRoomIndex(nick) {
  if (!db || !lookupStmt) return null;
  const clean = String(nick || "").trim();
  if (!clean) return null;
  try {
    const row = lookupStmt.get(clean);
    if (!row?.room_id) return null;
    return { roomId: String(row.room_id), timestamp: String(row.timestamp || "") };
  } catch {
    return null;
  }
}

export function roomIndexStats() {
  if (!db || !countStmt) return { available: false, rows: 0, last: "" };
  try {
    return {
      available: true,
      rows: Number(countStmt.get()?.count || 0),
      last: String(lastRowStmt.get()?.last || ""),
    };
  } catch {
    return { available: false, rows: 0, last: "" };
  }
}

/**
 * Worker de indice: varre a lista completa de publicas a cada 3 min,
 * ignora salas com occupancy < 2 e salva os participantes no SQLite.
 * O gargalo fica no background; uma busca por nick vira um SELECT.
 */
export function startRoomIndexWorker({
  tracker,
  log = console,
  intervalMs = INDEX_TTL_MS,
  concurrency = 15,
} = {}) {
  let stopped = false;
  let running = false;
  let timer = null;
  const stats = {
    startedAt: Date.now(),
    lastRunAt: 0,
    lastOkAt: 0,
    lastError: "",
    lastRooms: 0,
    lastIndexedRooms: 0,
    lastSavedPeople: 0,
    running: false,
  };

  const run = async () => {
    if (stopped || running) return;
    running = true;
    stats.running = true;
    stats.lastRunAt = Date.now();
    try {
      const logged = await tracker.ensureLogin();
      if (!logged) throw new Error(tracker.api.lastError || "login falhou");

      const allRooms = await tracker.api.allPublicRooms({
        pageSize: 100,
        concurrency: 10,
        ttl: 120_000,
      });
      const rooms = allRooms.filter((room) => Number(room.occupancy) >= 2);
      let index = 0;
      let indexed = 0;
      let saved = 0;
      const workers = Array.from(
        { length: Math.min(concurrency, rooms.length || 1) },
        async () => {
          while (!stopped) {
            const i = index++;
            if (i >= rooms.length) return;
            const room = rooms[i];
            const rid = String(room?.rid || "");
            if (!/^\d+-\d+$/.test(rid)) continue;
            const people = await tracker.api.roster(rid, 0).catch(() => []);
            if (stopped) return;
            if (!people.length) {
              clearRoomIndex(rid);
              continue;
            }
            saveRoomIndex(rid, people);
            recordIndexRoom(
              rid,
              { name: room.name, privacy: room.privacy },
              people
            );
            indexed += 1;
            saved += people.length;
          }
        }
      );
      await Promise.all(workers);
      if (stopped) return;
      pruneStmt?.run(new Date(Date.now() - 15 * 60_000).toISOString());
      stats.lastRooms = rooms.length;
      stats.lastIndexedRooms = indexed;
      stats.lastSavedPeople = saved;
      stats.lastOkAt = Date.now();
      stats.lastError = "";
      log.info(
        `[room-index] ciclo ok: ${indexed}/${rooms.length} salas, ${saved} pessoas`
      );
    } catch (error) {
      stats.lastError = String(error?.message || error);
      log.warn(`[room-index] ciclo falhou: ${stats.lastError}`);
    } finally {
      running = false;
      stats.running = false;
      if (!stopped) {
        timer = setTimeout(() => {
          void run();
        }, intervalMs);
      }
    }
  };

  // Aquece o indice logo apos o boot; depois a cada 3 minutos.
  void run();

  return {
    stats() {
      return {
        ...stats,
        ...roomIndexStats(),
        intervalMs,
      };
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

export { INDEX_TTL_MS, WORKER_TIMEOUT_MS };

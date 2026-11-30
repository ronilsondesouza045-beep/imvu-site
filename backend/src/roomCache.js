import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Cache de localizacao (Tier 0 do Radar).
 *
 * O crawler e o tracker gravam aqui o ultimo par nick -> sala. A busca
 * on-demand consulta antes de acionar o Tier 1 e responde na hora quando
 * o dado e recente. A tabela vive no mesmo SQLite do resto do radar.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "..", "data");
const dbPath =
  process.env.ROOM_CACHE_DB ||
  process.env.GUARDIAN_DB ||
  process.env.LOOK_HISTORY_DB ||
  path.join(dataDir, "radar.db");

export const ROOM_CACHE_TTL_MS = Math.max(
  30_000,
  Number(process.env.ROOM_CACHE_TTL_MS) || 5 * 60_000
);

const PRUNE_AFTER_HOURS = Math.max(
  1,
  Number(process.env.ROOM_CACHE_RETENTION_HOURS) || 24
);

let db = null;
let upsertStmt = null;
let selectStmt = null;
let countStmt = null;
let pruneStmt = null;

try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS room_cache (
      user_cid TEXT UNIQUE,
      user_nick TEXT,
      room_id TEXT,
      room_name TEXT,
      last_seen DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_room_cache_nick
      ON room_cache (user_nick COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_room_cache_seen
      ON room_cache (last_seen);
  `);

  upsertStmt = db.prepare(`
    INSERT INTO room_cache (user_cid, user_nick, room_id, room_name, last_seen)
    VALUES (@user_cid, @user_nick, @room_id, @room_name, CURRENT_TIMESTAMP)
    ON CONFLICT(user_cid) DO UPDATE SET
      user_nick = excluded.user_nick,
      room_id = excluded.room_id,
      room_name = excluded.room_name,
      last_seen = CURRENT_TIMESTAMP
  `);

  selectStmt = db.prepare(`
    SELECT user_cid, user_nick, room_id, room_name, last_seen
    FROM room_cache
    WHERE user_nick = ? COLLATE NOCASE
      AND (strftime('%s', 'now') - strftime('%s', last_seen)) <= ?
    ORDER BY last_seen DESC
    LIMIT 1
  `);

  countStmt = db.prepare("SELECT COUNT(*) AS n FROM room_cache");
  pruneStmt = db.prepare(
    `DELETE FROM room_cache WHERE last_seen < datetime('now', '-${PRUNE_AFTER_HOURS} hours')`
  );

  try {
    const removed = pruneStmt.run().changes;
    if (removed) console.log(`[room-cache] ${removed} registros antigos removidos`);
  } catch {
    /* prune e opcional */
  }
  console.log(`[room-cache] sqlite pronto em ${dbPath}`);
} catch (error) {
  db = null;
  console.warn(`[room-cache] sqlite indisponivel: ${error?.message || error}`);
}

function clean(value, max = 120) {
  return String(value ?? "").trim().slice(0, max);
}

/**
 * Grava/atualiza a ultima sala de um usuario.
 * Retorna true quando o registro foi persistido.
 */
export function upsertRoomCache({ cid, nick, roomId, roomName } = {}) {
  const userCid = clean(cid, 32);
  const userNick = clean(nick, 80);
  const room = clean(roomId, 40);
  if (!db || !upsertStmt) return false;
  if (!userCid || !userNick || !/^\d+-\d+$/.test(room)) return false;
  try {
    upsertStmt.run({
      user_cid: userCid,
      user_nick: userNick,
      room_id: room,
      room_name: clean(roomName, 160) || `Sala ${room}`,
    });
    return true;
  } catch (error) {
    console.warn(`[room-cache] upsert falhou: ${error?.message || error}`);
    return false;
  }
}

/**
 * Busca a sala mais recente de um nick, respeitando o TTL (5 min por padrao).
 * Retorna null quando nao existe ou esta velho demais.
 */
export function getRoomCache(nick, maxAgeMs = ROOM_CACHE_TTL_MS) {
  const userNick = clean(nick, 80);
  if (!db || !selectStmt || !userNick) return null;
  const maxAgeSec = Math.max(1, Math.ceil(Number(maxAgeMs || ROOM_CACHE_TTL_MS) / 1000));
  try {
    return selectStmt.get(userNick, maxAgeSec) || null;
  } catch (error) {
    console.warn(`[room-cache] leitura falhou: ${error?.message || error}`);
    return null;
  }
}

export function roomCacheStats() {
  if (!db || !countStmt) {
    return { available: false, rows: 0 };
  }
  try {
    return {
      available: true,
      rows: Number(countStmt.get()?.n || 0),
      retentionHours: PRUNE_AFTER_HOURS,
      ttlMs: ROOM_CACHE_TTL_MS,
    };
  } catch (error) {
    return { available: false, rows: 0, error: String(error?.message || error) };
  }
}

export function closeRoomCache() {
  try {
    db?.close?.();
  } catch {
    /* ignora */
  }
  db = null;
}

export { db as roomCacheDb };

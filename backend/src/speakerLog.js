import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Quem falou com o Guardiao.
 *
 * Uma linha por (cid, sala): nick, quantas mensagens, quantas foram
 * dirigidas ao bot, primeira/ultima vez e a ultima frase. Serve para o
 * bot lembrar o nome das pessoas e para consultar depois quem interagiu.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "..", "data");
const dbPath =
  process.env.GUARDIAN_DB ||
  process.env.VISIT_HISTORY_DB ||
  path.join(dataDir, "radar.db");

let db = null;
let upsertStmt = null;
let listStmt = null;
let countStmt = null;

try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS guardiao_falantes (
      cid TEXT NOT NULL,
      room_id TEXT NOT NULL,
      nick TEXT NOT NULL DEFAULT '',
      room_name TEXT NOT NULL DEFAULT '',
      msg_count INTEGER NOT NULL DEFAULT 0,
      addressed_count INTEGER NOT NULL DEFAULT 0,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      last_message TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (cid, room_id)
    );
    CREATE INDEX IF NOT EXISTS idx_guardiao_falantes_room
      ON guardiao_falantes (room_id, last_seen DESC);
  `);

  upsertStmt = db.prepare(`
    INSERT INTO guardiao_falantes
      (cid, room_id, nick, room_name, msg_count, addressed_count, first_seen, last_seen, last_message)
    VALUES
      (@cid, @room_id, @nick, @room_name, 1, @addressed, @now, @now, @text)
    ON CONFLICT(cid, room_id) DO UPDATE SET
      nick = CASE
        WHEN excluded.nick <> '' THEN excluded.nick
        ELSE guardiao_falantes.nick
      END,
      room_name = CASE
        WHEN excluded.room_name <> '' THEN excluded.room_name
        ELSE guardiao_falantes.room_name
      END,
      msg_count = guardiao_falantes.msg_count + 1,
      addressed_count = guardiao_falantes.addressed_count + excluded.addressed_count,
      last_seen = excluded.last_seen,
      last_message = excluded.last_message
  `);

  listStmt = db.prepare(`
    SELECT cid, nick, room_name, msg_count, addressed_count,
           first_seen, last_seen, last_message
    FROM guardiao_falantes
    WHERE room_id = ?
    ORDER BY last_seen DESC
    LIMIT ?
  `);

  countStmt = db.prepare(
    "SELECT COUNT(*) AS n FROM guardiao_falantes WHERE room_id = ?"
  );

  console.log(`[speakers] sqlite pronto em ${dbPath}`);
} catch (error) {
  db = null;
  console.warn(`[speakers] sqlite indisponivel: ${error?.message || error}`);
}

export function recordSpeaker({
  cid,
  nick,
  roomId,
  roomName = "",
  text = "",
  addressed = false,
} = {}) {
  if (!db || !upsertStmt) return false;
  const id = String(cid ?? "").trim();
  const room = String(roomId ?? "").trim();
  if (!id || !room) return false;

  try {
    upsertStmt.run({
      cid: id,
      room_id: room,
      nick: String(nick ?? "").trim() || id,
      room_name: String(roomName ?? "").trim(),
      addressed: addressed ? 1 : 0,
      now: new Date().toISOString(),
      text: String(text ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
    });
    return true;
  } catch (error) {
    console.warn(`[speakers] falha ao gravar: ${error?.message || error}`);
    return false;
  }
}

export function listSpeakers(roomId, limit = 100) {
  if (!db || !listStmt) return [];
  const room = String(roomId ?? "").trim();
  if (!room) return [];
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  try {
    return listStmt.all(room, max);
  } catch (error) {
    console.warn(`[speakers] falha ao listar: ${error?.message || error}`);
    return [];
  }
}

export function speakerCount(roomId) {
  if (!db || !countStmt) return 0;
  try {
    return Number(countStmt.get(String(roomId ?? "").trim())?.n) || 0;
  } catch {
    return 0;
  }
}

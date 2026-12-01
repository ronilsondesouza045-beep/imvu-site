import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Historico de salas visitadas.
 *
 * Duas fontes alimentam a mesma tabela:
 * - o indice de salas publicas (varredura a cada 3 min) registra todo mundo
 *   que aparece em sala publica;
 * - o tracker registra a troca de sala de qualquer alvo vigiado.
 *
 * A tabela guarda uma linha por visita (entrada/troca de sala). Se a pessoa
 * continua na mesma sala, so o `last_seen_at` e atualizado. Assim o
 * `!historico` consegue mostrar "há 2h", "há 1h" e as salas publicas.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "..", "data");
const dbPath =
  process.env.VISIT_HISTORY_DB ||
  process.env.GUARDIAN_DB ||
  process.env.LOOK_HISTORY_DB ||
  path.join(dataDir, "radar.db");

const RETENTION_HOURS = Math.max(
  6,
  Number(process.env.VISIT_HISTORY_HOURS) || 48
);
const SAME_ROOM_WINDOW_MS = 15 * 60_000;
const PRUNE_INTERVAL_MS = 10 * 60_000;

let db = null;
let insertVisitStmt = null;
let updateVisitStmt = null;
let selectLatestStmt = null;
let selectByCidStmt = null;
let selectByNickStmt = null;
let selectRoomVisitorsStmt = null;
let countStmt = null;
let pruneStmt = null;
let lastPruneAt = 0;

try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS historico_salas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cid TEXT NOT NULL,
      nick TEXT NOT NULL,
      room_id TEXT NOT NULL,
      room_name TEXT NOT NULL DEFAULT '',
      privacy TEXT NOT NULL DEFAULT '',
      entered_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_historico_salas_cid
      ON historico_salas (cid, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_historico_salas_nick
      ON historico_salas (nick COLLATE NOCASE, last_seen_at DESC);
    CREATE INDEX IF NOT EXISTS idx_historico_salas_room
      ON historico_salas (room_id, last_seen_at DESC);
  `);

  insertVisitStmt = db.prepare(`
    INSERT INTO historico_salas
      (cid, nick, room_id, room_name, privacy, entered_at, last_seen_at)
    VALUES
      (@cid, @nick, @room_id, @room_name, @privacy, @entered_at, @last_seen_at)
  `);
  updateVisitStmt = db.prepare(`
    UPDATE historico_salas
    SET nick = @nick,
        room_name = @room_name,
        privacy = @privacy,
        last_seen_at = @last_seen_at
    WHERE id = @id
  `);
  selectLatestStmt = db.prepare(`
    SELECT id, cid, nick, room_id, room_name, privacy, entered_at, last_seen_at
    FROM historico_salas
    WHERE cid = ?
    ORDER BY last_seen_at DESC
    LIMIT 1
  `);
  selectByCidStmt = db.prepare(`
    SELECT cid, nick, room_id, room_name, privacy, entered_at, last_seen_at
    FROM historico_salas
    WHERE cid = ? AND last_seen_at >= ?
    ORDER BY last_seen_at DESC
    LIMIT ?
  `);
  selectByNickStmt = db.prepare(`
    SELECT cid, nick, room_id, room_name, privacy, entered_at, last_seen_at
    FROM historico_salas
    WHERE nick = ? COLLATE NOCASE AND last_seen_at >= ?
    ORDER BY last_seen_at DESC
    LIMIT ?
  `);
  selectRoomVisitorsStmt = db.prepare(`
    SELECT cid, nick, MAX(last_seen_at) AS last_seen_at
    FROM historico_salas
    WHERE room_id = ? AND cid <> ?
      AND last_seen_at >= ? AND entered_at <= ?
    GROUP BY cid
    ORDER BY last_seen_at DESC
    LIMIT ?
  `);
  countStmt = db.prepare("SELECT COUNT(*) AS n FROM historico_salas");
  pruneStmt = db.prepare("DELETE FROM historico_salas WHERE last_seen_at < ?");

  console.log(`[visit-history] sqlite pronto em ${dbPath}`);
} catch (error) {
  db = null;
  console.warn(
    `[visit-history] sqlite indisponivel: ${error?.message || error}`
  );
}

function maybePrune() {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    const cutoff = new Date(now - RETENTION_HOURS * 3_600_000).toISOString();
    pruneStmt?.run(cutoff);
  } catch (error) {
    console.warn(`[visit-history] prune falhou: ${error?.message || error}`);
  }
}

/**
 * Registra/atualiza uma visita. Se a ultima visita da pessoa for da mesma
 * sala, so atualiza o horario; se mudou de sala, cria uma nova linha.
 */
export function recordVisit({
  cid,
  nick,
  roomId,
  roomName = "",
  privacy = "",
  at = new Date(),
} = {}) {
  if (!db || !insertVisitStmt || !selectLatestStmt) return false;
  const id = String(cid || "");
  const rid = String(roomId || "");
  const name = String(nick || "").trim().slice(0, 64);
  if (!/^\d+$/.test(id) || !/^\d+-\d+$/.test(rid)) return false;

  const when = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(when.getTime())) return false;
  const iso = when.toISOString();

  try {
    const latest = selectLatestStmt.get(id);
    const latestSeenAt = Date.parse(latest?.last_seen_at || "") || 0;
    const sameVisit =
      latest &&
      String(latest.room_id) === rid &&
      Date.now() - latestSeenAt < SAME_ROOM_WINDOW_MS;

    if (sameVisit) {
      updateVisitStmt.run({
        id: latest.id,
        nick: name || latest.nick,
        room_name: String(roomName || latest.room_name || "").slice(0, 120),
        privacy: String(privacy || latest.privacy || "").slice(0, 20),
        last_seen_at: iso,
      });
      return true;
    }

    insertVisitStmt.run({
      cid: id,
      nick: name || id,
      room_id: rid,
      room_name: String(roomName || "").slice(0, 120),
      privacy: String(privacy || "").slice(0, 20),
      entered_at: iso,
      last_seen_at: iso,
    });
    maybePrune();
    return true;
  } catch (error) {
    console.warn(
      `[visit-history] falha ao registrar ${id}/${rid}: ${error?.message || error}`
    );
    return false;
  }
}

/** Ultimas visitas da pessoa, mais recentes primeiro. */
export function listVisits({
  cid,
  nick,
  hours = RETENTION_HOURS,
  limit = 20,
} = {}) {
  if (!db) return [];
  const max = Math.max(1, Math.min(100, Number(limit) || 20));
  const windowHours = Math.max(
    1,
    Math.min(24 * 90, Number(hours) || RETENTION_HOURS)
  );
  const cutoff = new Date(Date.now() - windowHours * 3_600_000).toISOString();
  try {
    if (/^\d+$/.test(String(cid || ""))) {
      return selectByCidStmt?.all(String(cid), cutoff, max) || [];
    }
    if (nick) {
      return selectByNickStmt?.all(String(nick), cutoff, max) || [];
    }
  } catch (error) {
    console.warn(
      `[visit-history] falha ao listar ${cid || nick}: ${error?.message || error}`
    );
  }
  return [];
}

/**
 * Quem mais o radar viu na mesma sala durante a visita de um alvo.
 * Usa a janela entered_at/last_seen_at da visita para nao misturar dias.
 */
export function listRoomVisitors({
  roomId,
  excludeCid = "",
  start = "",
  end = "",
  limit = 8,
} = {}) {
  if (!db || !selectRoomVisitorsStmt) return [];
  const rid = String(roomId || "");
  if (!/^\d+-\d+$/.test(rid)) return [];
  const from = new Date(start || 0);
  const to = new Date(end || Date.now());
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return [];
  const max = Math.max(1, Math.min(20, Number(limit) || 8));
  try {
    return (
      selectRoomVisitorsStmt.all(
        rid,
        String(excludeCid || ""),
        from.toISOString(),
        to.toISOString(),
        max
      ) || []
    );
  } catch (error) {
    console.warn(
      `[visit-history] falha ao listar visitantes de ${rid}: ${
        error?.message || error
      }`
    );
    return [];
  }
}

/** Chamado pelo tracker quando um alvo muda de sala. */
export function recordTrack(track) {
  try {
    if (!track?.room?.roomId) return false;
    const cid = String(track.cid || "");
    if (!/^\d+$/.test(cid)) return false;
    return recordVisit({
      cid,
      nick: track.nick || track.profile?.username,
      roomId: track.room.roomId,
      roomName: track.room.name,
      privacy: track.room.privacy,
      at: new Date(),
    });
  } catch (error) {
    console.warn(
      `[visit-history] recordTrack falhou: ${error?.message || error}`
    );
    return false;
  }
}

/**
 * Chamado pelo indice de salas publicas para cada roster lido.
 * Grava todos os participantes de uma vez dentro de uma transacao.
 */
const recordIndexBatch = db
  ? db.transaction((roomId, meta, participants, timestampIso) => {
      for (const person of participants || []) {
        const cid = String(person?.cid || "");
        if (!/^\d+$/.test(cid)) continue;
        recordVisit({
          cid,
          nick: person.username || person.displayName,
          roomId,
          roomName: meta?.name || "",
          privacy: meta?.privacy || "public",
          at: new Date(timestampIso),
        });
      }
    })
  : null;

export function recordIndexRoom(
  roomId,
  meta = {},
  participants = [],
  timestamp = new Date()
) {
  if (!db || !recordIndexBatch) return 0;
  const rid = String(roomId || "");
  if (!/^\d+-\d+$/.test(rid)) return 0;
  const at = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(at.getTime())) return 0;
  try {
    recordIndexBatch(rid, meta, participants, at.toISOString());
    return Array.isArray(participants) ? participants.length : 0;
  } catch (error) {
    console.warn(
      `[visit-history] index ${rid} falhou: ${error?.message || error}`
    );
    return 0;
  }
}

export function visitHistoryStats() {
  try {
    return {
      available: Boolean(db),
      rows: Number(countStmt?.get()?.n || 0),
      retentionHours: RETENTION_HOURS,
    };
  } catch {
    return { available: false, rows: 0, retentionHours: RETENTION_HOURS };
  }
}

export { RETENTION_HOURS };

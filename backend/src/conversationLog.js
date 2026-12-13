import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Historico de conversa do Guardiao, por (cid, sala).
 *
 * O motor de IA guarda a memoria em RAM e perde tudo a cada restart do
 * processo. Esta tabela e a copia em disco: o bot relembra quem falou o que
 * mesmo depois de reiniciar, e a pagina consegue auditar a conversa.
 *
 * Diferente de guardiao_falantes (uma linha por pessoa, so a ultima frase),
 * aqui e uma linha por mensagem, com o papel (user/assistant).
 *
 * Crescimento controlado: retencao em horas + teto de linhas por par
 * (cid, sala). O prune roda no boot e a cada N gravacoes.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "..", "data");
const dbPath =
  process.env.CONVERSATION_DB ||
  process.env.GUARDIAN_DB ||
  process.env.VISIT_HISTORY_DB ||
  path.join(dataDir, "radar.db");

const RETENTION_HOURS = Math.max(
  1,
  Number(process.env.CONVERSATION_RETENTION_HOURS) || 72
);
const MAX_PER_PAIR = Math.max(
  6,
  Number(process.env.CONVERSATION_MAX_PER_PAIR) || 40
);
const PRUNE_EVERY = 50;
const MAX_TEXT = 400;

let db = null;
let insertStmt = null;
let loadStmt = null;
let pruneAgeStmt = null;
let prunePairStmt = null;
let sinceInsert = 0;

function isoNow() {
  return new Date().toISOString();
}

try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS guardiao_conversas (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cid TEXT NOT NULL,
      room_id TEXT NOT NULL,
      nick TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL CHECK (role IN ('user','assistant')),
      texto TEXT NOT NULL,
      criado_em TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_guardiao_conversas_par
      ON guardiao_conversas (cid, room_id, id DESC);
    CREATE INDEX IF NOT EXISTS idx_guardiao_conversas_data
      ON guardiao_conversas (criado_em);
  `);

  insertStmt = db.prepare(`
    INSERT INTO guardiao_conversas (cid, room_id, nick, role, texto, criado_em)
    VALUES (@cid, @room_id, @nick, @role, @texto, @criado_em)
  `);

  loadStmt = db.prepare(`
    SELECT role, texto
    FROM guardiao_conversas
    WHERE cid = ? AND room_id = ?
    ORDER BY id DESC
    LIMIT ?
  `);

  pruneAgeStmt = db.prepare(
    "DELETE FROM guardiao_conversas WHERE criado_em < ?"
  );

  prunePairStmt = db.prepare(`
    DELETE FROM guardiao_conversas
    WHERE cid = ? AND room_id = ?
      AND id NOT IN (
        SELECT id FROM guardiao_conversas
        WHERE cid = ? AND room_id = ?
        ORDER BY id DESC
        LIMIT ?
      )
  `);

  console.log(`[conversas] sqlite pronto em ${dbPath}`);
} catch (error) {
  db = null;
  console.warn(`[conversas] sqlite indisponivel: ${error?.message || error}`);
}

/** Remove conversa mais velha que a retencao. Roda sozinho a cada N gravacoes. */
export function pruneConversations() {
  if (!db || !pruneAgeStmt) return 0;
  try {
    const cutoff = new Date(Date.now() - RETENTION_HOURS * 3_600_000).toISOString();
    return Number(pruneAgeStmt.run(cutoff).changes) || 0;
  } catch (error) {
    console.warn(`[conversas] prune falhou: ${error?.message || error}`);
    return 0;
  }
}

/**
 * Grava uma mensagem da conversa.
 * role: "user" (o que a pessoa falou) ou "assistant" (o que o bot respondeu).
 */
export function recordConversation({
  cid,
  roomId,
  nick = "",
  role,
  text = "",
} = {}) {
  if (!db || !insertStmt) return false;
  const id = String(cid ?? "").trim();
  const room = String(roomId ?? "").trim();
  const papel = role === "assistant" ? "assistant" : "user";
  const texto = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TEXT);
  if (!id || !room || !texto) return false;

  try {
    insertStmt.run({
      cid: id,
      room_id: room,
      nick: String(nick ?? "").trim().slice(0, 64),
      role: papel,
      texto,
      criado_em: isoNow(),
    });

    sinceInsert += 1;
    if (sinceInsert >= PRUNE_EVERY) {
      sinceInsert = 0;
      pruneConversations();
      prunePairStmt.run(id, room, id, room, MAX_PER_PAIR);
    }
    return true;
  } catch (error) {
    console.warn(`[conversas] falha ao gravar: ${error?.message || error}`);
    return false;
  }
}

/**
 * Devolve as ultimas mensagens do par (cid, sala) em ordem cronologica,
 * no formato que o motor de IA espera: [{ role, content }].
 */
export function loadConversation(roomId, cid, limit = 20) {
  if (!db || !loadStmt) return [];
  const room = String(roomId ?? "").trim();
  const id = String(cid ?? "").trim();
  if (!room || !id) return [];
  const max = Math.max(2, Math.min(MAX_PER_PAIR, Number(limit) || 20));

  try {
    const rows = loadStmt.all(id, room, max) || [];
    return rows
      .reverse()
      .map((row) => ({
        role: row.role === "assistant" ? "assistant" : "user",
        content: String(row.texto || ""),
      }))
      .filter((item) => item.content);
  } catch (error) {
    console.warn(`[conversas] falha ao ler: ${error?.message || error}`);
    return [];
  }
}

export function conversationStats() {
  if (!db) return { available: false, rows: 0, retentionHours: RETENTION_HOURS };
  try {
    const rows = Number(
      db.prepare("SELECT COUNT(*) AS n FROM guardiao_conversas").get()?.n
    );
    const pairs = Number(
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM (SELECT DISTINCT cid, room_id FROM guardiao_conversas)"
        )
        .get()?.n
    );
    return {
      available: true,
      rows,
      pairs,
      retentionHours: RETENTION_HOURS,
      maxPerPair: MAX_PER_PAIR,
    };
  } catch {
    return { available: false, rows: 0, retentionHours: RETENTION_HOURS };
  }
}

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Assinatura do Guardião de Sala.
 *
 * Ainda não existe login de usuário no site, então a assinatura é vinculada
 * à sala (room_id). Uma ativação cria/renova um período de teste; o Guardian
 * consulta este módulo para decidir se pode continuar na sala.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "..", "data");
const dbPath = process.env.GUARDIAN_DB || path.join(dataDir, "radar.db");

const TRIAL_HOURS = Math.max(1, Number(process.env.GUARDIAN_TRIAL_HOURS) || 720);
const ROOM_ID = /^\d+-\d+$/;

let db = null;
try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS assinaturas_guardiao (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ativa',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_assinaturas_guardiao_room
      ON assinaturas_guardiao (room_id);
    CREATE TABLE IF NOT EXISTS guardiao_estado (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      room_id TEXT NOT NULL,
      armed INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS guardioes_estado (
      room_id TEXT PRIMARY KEY,
      armed INTEGER NOT NULL DEFAULT 1,
      owner_client TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL
    );
  `);
  try {
    const columns = db.prepare("PRAGMA table_info(guardioes_estado)").all();
    if (!columns.some((column) => column.name === "owner_client")) {
      db.exec(
        "ALTER TABLE guardioes_estado ADD COLUMN owner_client TEXT NOT NULL DEFAULT ''"
      );
      console.log("[guardian] coluna owner_client adicionada em guardioes_estado");
    }
  } catch (error) {
    console.warn(`[guardian] migracao de owner_client falhou: ${error?.message || error}`);
  }
  console.log(`[guardian] assinaturas sqlite prontas em ${dbPath}`);
} catch (error) {
  db = null;
  console.warn(`[guardian] sqlite de assinaturas indisponivel: ${error?.message || error}`);
}

const selectStmt = db?.prepare(`
  SELECT room_id, status, expires_at, created_at, updated_at
  FROM assinaturas_guardiao
  WHERE room_id = ?
`);

const insertStmt = db?.prepare(`
  INSERT INTO assinaturas_guardiao (room_id, status, expires_at, created_at, updated_at)
  VALUES (@room_id, @status, @expires_at, @created_at, @updated_at)
`);

const renewStmt = db?.prepare(`
  UPDATE assinaturas_guardiao
  SET status = @status, expires_at = @expires_at, updated_at = @updated_at
  WHERE room_id = @room_id
`);

const listStateStmt = db?.prepare(`
  SELECT room_id, armed, owner_client, updated_at
  FROM guardioes_estado
  WHERE armed = 1
  ORDER BY updated_at ASC
`);

const setStateStmt = db?.prepare(`
  INSERT INTO guardioes_estado (room_id, armed, owner_client, updated_at)
  VALUES (@room_id, 1, @owner_client, @updated_at)
  ON CONFLICT(room_id) DO UPDATE SET
    armed = 1,
    owner_client = CASE
      WHEN excluded.owner_client <> '' THEN excluded.owner_client
      ELSE guardioes_estado.owner_client
    END,
    updated_at = excluded.updated_at
`);

const clearOneStateStmt = db?.prepare(
  "DELETE FROM guardioes_estado WHERE room_id = ?"
);

const clearAllStateStmt = db?.prepare("DELETE FROM guardioes_estado");

// Migra a linha única da versão anterior para o estado por sala.
try {
  const legacy = db
    ?.prepare("SELECT room_id, armed, updated_at FROM guardiao_estado WHERE id = 1")
    .get();
  if (legacy?.room_id && ROOM_ID.test(String(legacy.room_id)) && setStateStmt) {
    setStateStmt.run({
      room_id: String(legacy.room_id),
      owner_client: "",
      updated_at: legacy.updated_at || new Date().toISOString(),
    });
    db.prepare("DELETE FROM guardiao_estado WHERE id = 1").run();
  }
} catch (error) {
  console.warn(`[guardian] migracao de estado falhou: ${error?.message || error}`);
}

function toSubscription(row) {
  if (!row) return null;
  const expires = Date.parse(row.expires_at);
  return {
    room_id: row.room_id,
    status: row.status,
    expires_at: row.expires_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
    active: row.status === "ativa" && Number.isFinite(expires) && expires > Date.now(),
  };
}

export function getSubscription(roomId) {
  if (!db || !selectStmt) return null;
  const id = String(roomId || "");
  if (!ROOM_ID.test(id)) return null;
  try {
    return toSubscription(selectStmt.get(id));
  } catch (error) {
    console.warn(`[guardian] falha ao ler assinatura: ${error?.message || error}`);
    return null;
  }
}

/**
 * Garante uma assinatura ativa para a sala.
 * - Sem registro: cria um período de teste.
 * - Registro expirado/inativo: renova (nova ativação explícita do Guardião).
 * - Registro ativo: mantém a data atual (não estende a cada reconexão).
 */
export function ensureSubscription(roomId, hours = TRIAL_HOURS) {
  const id = String(roomId || "");
  if (!db || !insertStmt || !renewStmt) return null;
  if (!ROOM_ID.test(id)) return null;
  const existing = getSubscription(id);
  const duration = Math.max(1, Number(hours) || TRIAL_HOURS);
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + duration * 3_600_000).toISOString();
  try {
    if (!existing) {
      insertStmt.run({
        room_id: id,
        status: "ativa",
        expires_at: expiresIso,
        created_at: nowIso,
        updated_at: nowIso,
      });
    } else if (!existing.active) {
      renewStmt.run({
        room_id: id,
        status: "ativa",
        expires_at: expiresIso,
        updated_at: nowIso,
      });
    }
    return getSubscription(id);
  } catch (error) {
    console.warn(`[guardian] falha ao gravar assinatura: ${error?.message || error}`);
    return existing;
  }
}

export function isSubscriptionActive(roomId) {
  return Boolean(getSubscription(roomId)?.active);
}

/** Guarda uma sala ativa para o Guardiao voltar sozinho depois de um restart. */
export function setGuardianRoom(roomId, ownerClientId = "") {
  const id = String(roomId || "");
  const owner = String(ownerClientId || "").trim().slice(0, 80);
  if (!db || !setStateStmt || !ROOM_ID.test(id)) return false;
  try {
    setStateStmt.run({
      room_id: id,
      owner_client: owner,
      updated_at: new Date().toISOString(),
    });
    return true;
  } catch (error) {
    console.warn(`[guardian] falha ao gravar estado: ${error?.message || error}`);
    return false;
  }
}

/** Remove uma sala do estado persistido (saida explicita ou assinatura expirada). */
export function clearGuardianRoom(roomId) {
  const id = String(roomId || "");
  if (!db || !clearOneStateStmt || !ROOM_ID.test(id)) return false;
  try {
    clearOneStateStmt.run(id);
    return true;
  } catch (error) {
    console.warn(`[guardian] falha ao limpar estado: ${error?.message || error}`);
    return false;
  }
}

/** Todas as salas armadas que devem ser retomadas apos um restart. */
export function listGuardianRooms() {
  if (!db || !listStateStmt) return [];
  try {
    return listStateStmt.all().map((row) => ({
      room_id: row.room_id,
      armed: Boolean(row.armed),
      owner_client: row.owner_client || "",
      updated_at: row.updated_at,
    }));
  } catch (error) {
    console.warn(`[guardian] falha ao listar estados: ${error?.message || error}`);
    return [];
  }
}

// Compatibilidade com o codigo antigo de sala unica.
export function setGuardianState(roomId) {
  return setGuardianRoom(roomId);
}

export function getGuardianState() {
  const rows = listGuardianRooms();
  return rows[0] || null;
}

export function clearGuardianState(roomId) {
  if (roomId) return clearGuardianRoom(roomId);
  if (!db || !clearAllStateStmt) return false;
  try {
    clearAllStateStmt.run();
    return true;
  } catch {
    return false;
  }
}

export { TRIAL_HOURS };

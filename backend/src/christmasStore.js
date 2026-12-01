import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

const COLUMNS = [
  "nick",
  "nick_key",
  "username",
  "ip",
  "ip_key",
  "client_id",
  "fingerprint",
  "amount",
  "transaction_id",
  "status",
  "receipt",
  "error",
  "created_at",
  "updated_at",
];

const INSERT_COLUMNS = COLUMNS.join(", ");
const INSERT_VALUES = COLUMNS.map((column) => `@${column}`).join(", ");

/**
 * Store SQLite usado quando CHRISTMAS_DB e um caminho de arquivo (disco
 * persistente/Render Disk) ou nos testes. O estado e carregado como uma
 * lista e regravado em transacao; o volume e pequeno (poucos milhares de
 * resgates) e isso mantem a mesma logica do store remoto.
 */
export function createSqliteStore({ dbPath, db = null } = {}) {
  const ownsDb = !db;
  let database = db;

  if (!database) {
    const file = dbPath || path.join(process.cwd(), "data", "radar.db");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    database = new Database(file);
    database.pragma("journal_mode = WAL");
  }

  database.exec(`
    CREATE TABLE IF NOT EXISTS christmas_claims (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nick TEXT NOT NULL,
      nick_key TEXT NOT NULL,
      username TEXT NOT NULL DEFAULT '',
      ip TEXT NOT NULL DEFAULT '',
      ip_key TEXT NOT NULL DEFAULT '',
      client_id TEXT NOT NULL DEFAULT '',
      fingerprint TEXT NOT NULL DEFAULT '',
      amount INTEGER NOT NULL,
      transaction_id TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      receipt TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_christmas_claims_nick
      ON christmas_claims (nick_key, created_at);
    CREATE INDEX IF NOT EXISTS idx_christmas_claims_ip
      ON christmas_claims (ip_key, created_at);
    CREATE INDEX IF NOT EXISTS idx_christmas_claims_client
      ON christmas_claims (client_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_christmas_claims_fp
      ON christmas_claims (fingerprint, created_at);
    CREATE INDEX IF NOT EXISTS idx_christmas_claims_status
      ON christmas_claims (status, created_at);
  `);

  const selectAll = database.prepare(
    `SELECT ${INSERT_COLUMNS} FROM christmas_claims ORDER BY created_at ASC, id ASC`
  );
  const deleteAll = database.prepare("DELETE FROM christmas_claims");
  const insert = database.prepare(
    `INSERT INTO christmas_claims (${INSERT_COLUMNS})
     VALUES (${INSERT_VALUES})`
  );

  const saveTransaction = database.transaction((claims) => {
    deleteAll.run();
    for (const claim of claims) {
      insert.run({
        nick: String(claim.nick || ""),
        nick_key: String(claim.nick_key || ""),
        username: String(claim.username || ""),
        ip: String(claim.ip || ""),
        ip_key: String(claim.ip_key || ""),
        client_id: String(claim.client_id || ""),
        fingerprint: String(claim.fingerprint || ""),
        amount: Number(claim.amount) || 0,
        transaction_id: String(claim.transaction_id || ""),
        status: String(claim.status || "pending"),
        receipt: String(claim.receipt || ""),
        error: String(claim.error || ""),
        created_at: Number(claim.created_at) || 0,
        updated_at: Number(claim.updated_at) || 0,
      });
    }
  });

  return {
    async load() {
      return { version: 1, claims: selectAll.all() };
    },
    async save(state) {
      const claims = Array.isArray(state?.claims) ? state.claims : [];
      saveTransaction(claims);
    },
    close() {
      if (ownsDb) database.close();
    },
  };
}

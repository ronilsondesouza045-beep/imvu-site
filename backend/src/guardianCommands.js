import "dotenv/config";
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeNick } from "./imvu.js";
import { findRooms, fetchRoomSnapshot } from "./catvu.js";
import { parseCommand, extractNickFromQuestion } from "./commandRouter.js";
import {
  listVisits as listHistoryVisits,
  recordVisit as recordHistoryVisit,
} from "./visitHistory.js";
import { lookupRoomIndex } from "./roomIndex.js";

/**
 * Comandos de chat do Guardiao.
 *
 * - `!vigiar` salva o alvo no SQLite (vinculado a sala) e liga o radar.
 * - `!localizar` cruza IMQ do bot -> tracker -> API oficial -> Catvu.
 * - `!parar` remove o alvo e desliga o watch.
 * - `!historico` lista as ultimas salas vistas pelo radar.
 *
 * O radar automatico (perguntas como "onde esta o ir0ni?") usa as mesmas
 * funcoes e devolve um contexto curto para a IA montar a resposta.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "..", "data");
const dbPath =
  process.env.GUARDIAN_COMMANDS_DB ||
  process.env.GUARDIAN_DB ||
  process.env.LOOK_HISTORY_DB ||
  path.join(dataDir, "radar.db");

const clean = (value) => String(value ?? "").trim();
const normalizar = (value) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

let db = null;
let upsertTargetStmt = null;
let deleteTargetStmt = null;
let selectTargetByRoomCidStmt = null;
let selectTargetByRoomNickStmt = null;
let selectAnyTargetByCidStmt = null;
let selectTargetsByRoomStmt = null;
let countTargetsStmt = null;
let upsertVisitStmt = null;
let selectVisitsStmt = null;
let selectVisitsByNickStmt = null;
let countVisitsStmt = null;

try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS guardiao_alvos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL,
      nick_alvo TEXT NOT NULL,
      cid_alvo TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_guardiao_alvos_room_cid
      ON guardiao_alvos (room_id, cid_alvo);
    CREATE INDEX IF NOT EXISTS idx_guardiao_alvos_cid
      ON guardiao_alvos (cid_alvo);

    CREATE TABLE IF NOT EXISTS guardiao_visitas (
      cid_alvo TEXT NOT NULL,
      nick_alvo TEXT NOT NULL,
      room_id TEXT NOT NULL,
      room_name TEXT NOT NULL DEFAULT '',
      privacy TEXT NOT NULL DEFAULT '',
      seen_at TEXT NOT NULL,
      PRIMARY KEY (cid_alvo, room_id)
    );
    CREATE INDEX IF NOT EXISTS idx_guardiao_visitas_cid_seen
      ON guardiao_visitas (cid_alvo, seen_at DESC);
  `);

  upsertTargetStmt = db.prepare(`
    INSERT INTO guardiao_alvos
      (room_id, nick_alvo, cid_alvo, created_at, updated_at)
    VALUES
      (@room_id, @nick_alvo, @cid_alvo, @created_at, @updated_at)
    ON CONFLICT(room_id, cid_alvo) DO UPDATE SET
      nick_alvo = excluded.nick_alvo,
      updated_at = excluded.updated_at
  `);
  deleteTargetStmt = db.prepare("DELETE FROM guardiao_alvos WHERE id = ?");
  selectTargetByRoomCidStmt = db.prepare(`
    SELECT id, room_id, nick_alvo, cid_alvo
    FROM guardiao_alvos
    WHERE room_id = ? AND cid_alvo = ?
    LIMIT 1
  `);
  selectTargetByRoomNickStmt = db.prepare(`
    SELECT id, room_id, nick_alvo, cid_alvo
    FROM guardiao_alvos
    WHERE room_id = ? AND nick_alvo = ? COLLATE NOCASE
    LIMIT 1
  `);
  selectAnyTargetByCidStmt = db.prepare(`
    SELECT id, room_id, nick_alvo, cid_alvo
    FROM guardiao_alvos
    WHERE cid_alvo = ?
    LIMIT 1
  `);
  selectTargetsByRoomStmt = db.prepare(`
    SELECT id, room_id, nick_alvo, cid_alvo, created_at, updated_at
    FROM guardiao_alvos
    WHERE room_id = ?
    ORDER BY id DESC
    LIMIT 100
  `);
  countTargetsStmt = db.prepare("SELECT COUNT(*) AS n FROM guardiao_alvos");

  upsertVisitStmt = db.prepare(`
    INSERT INTO guardiao_visitas
      (cid_alvo, nick_alvo, room_id, room_name, privacy, seen_at)
    VALUES
      (@cid_alvo, @nick_alvo, @room_id, @room_name, @privacy, @seen_at)
    ON CONFLICT(cid_alvo, room_id) DO UPDATE SET
      nick_alvo = excluded.nick_alvo,
      room_name = CASE
        WHEN excluded.room_name <> '' THEN excluded.room_name
        ELSE guardiao_visitas.room_name
      END,
      privacy = CASE
        WHEN excluded.privacy <> '' THEN excluded.privacy
        ELSE guardiao_visitas.privacy
      END,
      seen_at = excluded.seen_at
  `);
  selectVisitsStmt = db.prepare(`
    SELECT cid_alvo, nick_alvo, room_id, room_name, privacy, seen_at
    FROM guardiao_visitas
    WHERE cid_alvo = ?
    ORDER BY seen_at DESC
    LIMIT ?
  `);
  selectVisitsByNickStmt = db.prepare(`
    SELECT cid_alvo, nick_alvo, room_id, room_name, privacy, seen_at
    FROM guardiao_visitas
    WHERE nick_alvo = ? COLLATE NOCASE
    ORDER BY seen_at DESC
    LIMIT ?
  `);
  countVisitsStmt = db.prepare("SELECT COUNT(*) AS n FROM guardiao_visitas");

  console.log(`[commands] sqlite pronto em ${dbPath}`);
} catch (error) {
  db = null;
  console.warn(`[commands] sqlite indisponivel: ${error?.message || error}`);
}

let tracker = null;
let guardianBot = null;
let detective = null;
let log = console;

const radarCooldowns = new Map();

const LOCATE_INTERVAL_MS = Math.max(
  10_000,
  Number(process.env.LOCATE_INTERVAL_MS) || 20_000
);
const LOCATE_API_INTERVAL_MS = Math.max(
  60_000,
  Number(process.env.LOCATE_API_INTERVAL_MS) || 10 * 60_000
);
const LOCATE_MAX_MS = Math.max(
  10 * 60_000,
  Number(process.env.LOCATE_MAX_MS) || 24 * 60 * 60_000
);
const LOCATE_REWATCH_MS = Math.max(
  30_000,
  Number(process.env.LOCATE_REWATCH_MS) || 60_000
);
const MAX_LOCATE_JOBS_PER_ROOM = 5;
const locateJobs = new Map();

const PRIVATE_MSG_COOLDOWN_MS = Math.max(
  5_000,
  Number(process.env.GUARDIAN_MSG_COOLDOWN_MS) || 30_000
);
const PRIVATE_MSG_MAX_CHARS = 300;
const privateMsgCooldowns = new Map();

function commandDonoId(roomId) {
  return `sala-${String(roomId || "")}`;
}

function nomesDoAutor(author, participant) {
  return [
    author?.username,
    author?.displayName,
    participant?.user?.username,
    participant?.user?.displayName,
  ]
    .map(clean)
    .filter(Boolean);
}

function nomesPermitidosMensagem() {
  const permitidos = new Set();
  const raw = String(process.env.GUARDIAN_MSG_ALLOW || "");
  for (const item of raw.split(",")) {
    const nome = clean(item);
    if (nome) permitidos.add(normalizar(nome));
  }
  const imvuUser = clean(process.env.IMVU_USER);
  if (imvuUser) permitidos.add(normalizar(imvuUser));
  return permitidos;
}

function podeUsarMensagens({ roomId, author, participant } = {}) {
  if (String(process.env.GUARDIAN_MSG_ALLOW_ALL || "") === "1") return true;
  const nomes = nomesDoAutor(author, participant).map(normalizar);
  if (!nomes.length) return false;

  const permitidos = nomesPermitidosMensagem();
  const room = guardianBot?.roomContext?.(roomId);
  const owner = normalizar(room?.owner || "");
  if (owner) permitidos.add(owner);

  return nomes.some((nome) => permitidos.has(nome));
}

function consumirCooldownMensagem(roomId, cid) {
  const key = `${roomId}:${cid}`;
  const now = Date.now();
  const last = privateMsgCooldowns.get(key) || 0;
  const wait = PRIVATE_MSG_COOLDOWN_MS - (now - last);
  if (wait > 0) return Math.ceil(wait / 1000);

  privateMsgCooldowns.set(key, now);
  if (privateMsgCooldowns.size > 500) {
    const oldest = privateMsgCooldowns.keys().next().value;
    if (oldest) privateMsgCooldowns.delete(oldest);
  }
  return 0;
}

async function enviarMensagemPrivada({ roomId, cid, texto }) {
  if (guardianBot?.hasParticipant?.(roomId, cid)) {
    try {
      const ok = await guardianBot.whisperParticipant(roomId, cid, texto);
      if (ok !== false) return;
    } catch {
      /* cai para o IM */
    }
  }
  await guardianBot.sendPrivateMessage(cid, texto);
}

function nomePessoa(person) {
  return clean(person?.displayName || person?.username || person?.cid || "");
}

function roomIsPrivate(room) {
  if (!room) return false;
  if (room.is_public === true) return false;
  const privacy = normalizar(room.privacy_type || room.privacy || "");
  if (privacy === "public" || privacy === "publica") return false;
  if (privacy === "private" || privacy === "privada") return true;
  return String(room.roomId || room.rid || "").endsWith("-1");
}

function roomTypeLabel(room) {
  const id = String(room?.roomId || room?.rid || "");
  if (id.endsWith("-1")) return "My Room";
  return roomIsPrivate(room) ? "Privada" : "Pública";
}

function mergePeople(...sources) {
  const map = new Map();
  const botCid = String(guardianBot?.botCid?.() || "");
  for (const source of sources) {
    for (const person of Array.isArray(source) ? source : []) {
      const cid = String(person?.cid || person?.user_id || person?.userId || "");
      if (!/^\d+$/.test(cid) || cid === botCid) continue;
      const existing = map.get(cid) || {};
      const username = clean(person.username || existing.username);
      const displayName = clean(
        person.displayName || existing.displayName || username
      );
      map.set(cid, { cid, username, displayName });
    }
  }
  return [...map.values()];
}

async function enrichRoom(room) {
  if (!room?.roomId) return room;
  const hint = {
    name: room.name && room.name !== room.roomId ? room.name : "",
  };
  const info = await tracker.api
    ?.roomInfo?.(room.roomId, hint)
    .catch(() => null);
  if (!info) return room;
  return { ...room, ...info, roomId: room.roomId };
}

function pickCatvuRoom(found) {
  const rooms = Array.isArray(found?.rooms) ? found.rooms : [];
  if (!rooms.length) return null;
  return rooms.find((room) => room?.isPrivate) || rooms[0];
}

async function resolveProfile(rawNick, { catvuFallback = false } = {}) {
  const nick = safeNick(rawNick);
  if (!nick) return null;

  const logged = await tracker.ensureLogin().catch(() => false);
  if (logged) {
    const profile = await tracker.api.resolve(nick).catch(() => null);
    if (profile?.cid || !catvuFallback) return profile;
  }

  // IMVU pode responder 429/503; o Catvu continua servindo o cid pelo nick.
  if (catvuFallback) {
    const found = await findRooms(nick, {
      timeout: 12_000,
      force: true,
    }).catch(() => null);
    const cid = String(found?.cid || found?.profile?.cid || "");
    if (/^\d+$/.test(cid)) {
      const username = clean(found?.profile?.username) || nick;
      return {
        cid,
        username,
        displayName: clean(found?.profile?.displayName) || username,
      };
    }
  }

  return null;
}

/**
 * Cascata de localizacao:
 * 1. Guardiao ja esta na sala (IMQ ao vivo)
 * 2. Tracker em memoria (watch existente)
 * 3. API oficial (current_room + roomInfo + roster)
 * 4. Catvu (nick -> sala, inclusive privada)
 * 5. Snapshot do Catvu para ocupantes quando o roster do IMVU falha
 */
async function resolveLocation(
  profile,
  { catvuTimeout = 10_000, forceCatvu = false } = {}
) {
  const nick = clean(profile?.username || profile?.nick || profile?.displayName || "");
  const cid = String(profile?.cid || "");
  let room = null;
  let occupants = [];

  if (/^\d+$/.test(cid)) {
    const liveRoom = guardianBot.findParticipantRoom?.(cid);
    if (liveRoom?.roomId) {
      room = {
        roomId: liveRoom.roomId,
        name: liveRoom.name || liveRoom.roomId,
        privacy: liveRoom.privacy || "",
      };
      occupants = mergePeople(
        liveRoom.participants,
        guardianBot.getRoomParticipants?.(liveRoom.roomId)
      );
    }

    if (!room) {
      const track = tracker.tracks?.get?.(cid);
      if (track?.room?.roomId) {
        room = { ...track.room };
        occupants = mergePeople(
          typeof tracker.occupantList === "function"
            ? tracker.occupantList(track)
            : [],
          guardianBot.getRoomParticipants?.(room.roomId)
        );
      }
    }

    if (!room) {
      const rid = await tracker.api?.currentRoom?.(cid, 0).catch(() => "");
      if (rid) {
        const hint = { name: rid === `${cid}-1` ? "My Room" : "" };
        room =
          (await tracker.api?.roomInfo?.(rid, hint).catch(() => null)) || {
            roomId: rid,
            name: hint.name || rid,
            privacy: rid === `${cid}-1` ? "private" : "public",
          };
        occupants = mergePeople(
          await tracker.api?.roster?.(rid, 0).catch(() => [])
        );
      }
    }
  }

  if (!room && nick) {
    const found = await findRooms(nick, {
      timeout: catvuTimeout,
      force: true,
    }).catch(() => null);
    const candidate = pickCatvuRoom(found);
    if (candidate) {
      room = {
        roomId: candidate.roomId,
        name: candidate.name || candidate.roomId,
        privacy: candidate.isPrivate ? "private" : "public",
      };
    }
  }

  if (room?.roomId) {
    room = await enrichRoom(room);
    occupants = mergePeople(
      occupants,
      guardianBot.getRoomParticipants?.(room.roomId)
    );

    const missingTarget =
      /^\d+$/.test(cid) &&
      !occupants.some((person) => String(person.cid) === cid);
    const needsSnapshot =
      forceCatvu || !occupants.length || roomIsPrivate(room) || missingTarget;

    if (needsSnapshot && nick) {
      const snapshot = await fetchRoomSnapshot(room.roomId, nick, {
        force: true,
        timeout: Math.min(catvuTimeout + 3_000, 18_000),
      }).catch(() => null);
      if (snapshot) {
        const snapshotName = clean(snapshot.room?.name);
        if (snapshotName && (!room.name || room.name === room.roomId)) {
          room.name = snapshotName;
        }
        occupants = mergePeople(occupants, snapshot.participants);
      }
    }

    if (
      /^\d+$/.test(cid) &&
      !occupants.some((person) => String(person.cid) === cid)
    ) {
      occupants = [
        {
          cid,
          username: nick,
          displayName: clean(profile?.displayName || nick),
        },
        ...occupants,
      ];
    }
  }

  return { room, occupants };
}

function roomLink(roomId) {
  const rid = String(roomId || "");
  return /^\d+-\d+$/.test(rid)
    ? `https://www.imvu.com/next/chat/room-${rid}/`
    : "";
}

function descreverSala(room, occupants) {
  const rid = String(room?.roomId || room?.rid || "");
  const tipo = roomTypeLabel(room);
  const name = clean(room?.name);
  const hasName =
    Boolean(name) &&
    name !== rid &&
    !/^Sala privada \(ID:/i.test(name) &&
    !/^Sala \d+-\d+$/.test(name);

  const names = (Array.isArray(occupants) ? occupants : [])
    .map(nomePessoa)
    .filter(Boolean);
  const unique = [...new Set(names)];

  const partes = [`ID: ${rid || "?"}`, tipo];
  if (hasName) partes.splice(1, 0, `"${name}"`);
  if (unique.length) {
    partes.push(
      `${unique.length} pessoa(s): ${unique.slice(0, 20).join(", ")}${
        unique.length > 20 ? " e mais" : ""
      }`
    );
  } else {
    partes.push("ninguém visível no roster");
  }

  const link = roomLink(rid);
  if (link) partes.push(`link: ${link}`);
  return partes.join(" · ");
}

function chaveLocalizacao(roomId, profile, nick) {
  const alvo = normalizar(nick) || String(profile?.cid || "");
  return `${roomId}:${alvo}`;
}

function encerrarJob(job) {
  if (!job) return;
  job.cancelled = true;
  if (job.timer) clearTimeout(job.timer);
  if (job.watchClient) {
    try {
      tracker?.unwatch?.(job.watchClient, { silent: true });
    } catch {
      /* ignora */
    }
    job.watchClient = null;
  }
  locateJobs.delete(job.key);
}

function cancelarLocalizacao(roomId, cid, nick) {
  const alvoCid = String(cid || "");
  const alvoNick = normalizar(nick);
  let cancelled = false;

  for (const job of [...locateJobs.values()]) {
    if (job.roomId !== roomId) continue;
    const jobCid = String(job.profile?.cid || "");
    if (
      (alvoCid && jobCid === alvoCid) ||
      (alvoNick && normalizar(job.nick) === alvoNick)
    ) {
      encerrarJob(job);
      cancelled = true;
    }
  }

  return cancelled;
}

/**
 * Busca persistente do !localizar.
 * A cada 20 s consulta o indice de salas publicas (SELECT no SQLite) e,
 * a cada 10 min, faz uma checagem completa via tracker/API/Catvu.
 * Quando encontra, manda ocupantes e link da sala no chat.
 */
function iniciarBuscaLocalizacao({ roomId, nick, profile }) {
  const key = chaveLocalizacao(roomId, profile, nick);
  if (locateJobs.has(key)) return { started: false, reason: "exists" };

  const ativos = [...locateJobs.values()].filter(
    (job) => job.roomId === roomId && !job.cancelled
  );
  if (ativos.length >= MAX_LOCATE_JOBS_PER_ROOM) {
    return { started: false, reason: "limit" };
  }

  const job = {
    key,
    roomId,
    nick,
    profile: profile || { username: nick },
    expiresAt: Date.now() + LOCATE_MAX_MS,
    nextApiAt: Date.now() + LOCATE_API_INTERVAL_MS,
    nextRewatchAt: Date.now() + LOCATE_REWATCH_MS,
    timer: null,
    watchClient: null,
    cancelled: false,
  };
  locateJobs.set(key, job);

  const finalizar = () => encerrarJob(job);

  const avisarAchado = async (room, occupants) => {
    if (job.cancelled) return;
    finalizar();
    recordVisit({
      cid: job.profile?.cid || "",
      nick: job.nick,
      room,
    });
    await guardianBot
      .sendToRoom(
        roomId,
        `✅ Achei ${job.nick}! Está em ${descreverSala(room, occupants)}.`
      )
      .catch(() => {});
  };

  // Espelha o botao "Vigiar" do site: cria um watch real no tracker para
  // o alvo. O tracker usa IMQ + cache + varredura de salas + Catvu e
  // entrega type:"room" quando encontra. Assim o !localizar nao depende
  // so do indice de 3 em 3 minutos nem precisa de novo clique manual.
  const watchClient = {
    id: `locate-${roomId}-${Date.now().toString(36)}`,
    internal: true,
    track: null,
    watchGen: 0,
    lastWatchAt: 0,
    lastAlertAt: 0,
    cinemaRooms: new Set(),
    send(payload) {
      if (payload?.type !== "room" || !payload.room?.roomId) return;
      if (job.cancelled) return;
      const room = {
        roomId: String(payload.room.roomId),
        name: payload.room.name || payload.room.roomId,
        privacy: payload.room.privacy || "",
        is_public: payload.room.is_public,
      };
      const occupants =
        Array.isArray(payload.occupants) && payload.occupants.length
          ? payload.occupants
          : typeof tracker?.occupantList === "function"
            ? tracker.occupantList(watchClient.track)
            : [];
      void avisarAchado(room, occupants);
    },
  };
  job.watchClient = watchClient;

  Promise.resolve(tracker?.watch?.(watchClient, nick))
    .catch((error) => {
      log.warn(
        `[commands] watch de ${nick} falhou: ${error?.message || error}`
      );
    })
    .finally(() => {
      if (job.cancelled) {
        try {
          tracker?.unwatch?.(watchClient, { silent: true });
        } catch {
          /* ignora */
        }
      }
    });

  const tick = async () => {
    job.timer = null;
    if (job.cancelled) return;

    if (!guardianBot?.isConnected?.(roomId)) {
      finalizar();
      return;
    }

    if (Date.now() >= job.expiresAt) {
      finalizar();
      const horas = Math.round(LOCATE_MAX_MS / 3_600_000);
      await guardianBot
        .sendToRoom(
          roomId,
          `⏱️ Parei de procurar ${job.nick} após ${horas}h. Use !localizar ${job.nick} para tentar de novo.`
        )
        .catch(() => {});
      return;
    }

    // "Aperta Vigiar" de novo: reexecuta a cascata do tracker se ainda
    // nao ha sala. Mesmo efeito de clicar no botao Vigiar do site.
    if (job.watchClient && Date.now() >= job.nextRewatchAt) {
      job.nextRewatchAt = Date.now() + LOCATE_REWATCH_MS;
      Promise.resolve(tracker?.watch?.(job.watchClient, job.nick))
        .catch((error) => {
          log.warn(
            `[commands] rewatch de ${job.nick} falhou: ${error?.message || error}`
          );
        })
        .finally(() => {
          if (job.cancelled) {
            try {
              tracker?.unwatch?.(watchClient, { silent: true });
            } catch {
              /* ignora */
            }
          }
        });
    }

    let encontrado = null;
    try {
      const indexed =
        lookupRoomIndex(job.nick) ||
        (job.profile?.username && job.profile.username !== job.nick
          ? lookupRoomIndex(job.profile.username)
          : null);

      if (indexed?.roomId) {
        const vistoEm = Date.parse(indexed.timestamp || "");
        const recente =
          Number.isFinite(vistoEm) &&
          Date.now() - vistoEm <= 5 * 60_000;
        if (recente) {
          encontrado = await resolveLocation(job.profile, {
            catvuTimeout: 8_000,
          });
        }
      }

      if (!encontrado?.room?.roomId && Date.now() >= job.nextApiAt) {
        job.nextApiAt = Date.now() + LOCATE_API_INTERVAL_MS;
        encontrado = await resolveLocation(job.profile, {
          catvuTimeout: 10_000,
        });
      }
    } catch (error) {
      log.warn(
        `[commands] busca de ${job.nick} falhou: ${error?.message || error}`
      );
    }

    if (encontrado?.room?.roomId) {
      await avisarAchado(encontrado.room, encontrado.occupants);
      return;
    }

    job.timer = setTimeout(tick, LOCATE_INTERVAL_MS);
    job.timer?.unref?.();
  };

  job.timer = setTimeout(tick, 5_000);
  job.timer?.unref?.();
  return { started: true };
}

function recordVisit({ cid, nick, room }) {
  const id = String(cid || "");
  const rid = String(room?.roomId || "");
  if (!/^\d+$/.test(id) || !/^\d+-\d+$/.test(rid)) return;
  const nome = clean(nick) || id;
  const privacy = roomIsPrivate(room) ? "private" : "public";

  // Historico principal: uma linha por troca de sala, com timestamp.
  recordHistoryVisit({
    cid: id,
    nick: nome,
    roomId: rid,
    roomName: clean(room?.name || ""),
    privacy,
    at: new Date(),
  });

  // Compatibilidade com a tabela antiga.
  if (!db || !upsertVisitStmt) return;
  try {
    upsertVisitStmt.run({
      cid_alvo: id,
      nick_alvo: nome,
      room_id: rid,
      room_name: clean(room?.name || ""),
      privacy,
      seen_at: new Date().toISOString(),
    });
  } catch (error) {
    log.warn(`[commands] falha ao gravar visita: ${error?.message || error}`);
  }
}

function visitsFor(cid, nick, limit = 20) {
  if (!db) return [];
  const max = Math.max(1, Math.min(100, Number(limit) || 20));
  try {
    if (/^\d+$/.test(String(cid || ""))) {
      return selectVisitsStmt?.all(String(cid), max) || [];
    }
    if (nick) return selectVisitsByNickStmt?.all(String(nick), max) || [];
  } catch (error) {
    log.warn(`[commands] falha ao ler historico: ${error?.message || error}`);
  }
  return [];
}

function historyRoadmap(cid, rows) {
  const map = new Map();
  for (const row of rows) {
    const roomId = String(row.room_id || "");
    if (!roomId) continue;
    map.set(roomId, {
      roomId,
      name: String(row.room_name || ""),
      privacy: String(row.privacy || ""),
      seenAt: Date.parse(row.seen_at) || 0,
    });
  }

  const track = tracker.tracks?.get?.(String(cid || ""));
  for (const entry of track?.rooms?.values?.() || []) {
    const roomId = String(entry?.room?.roomId || "");
    if (!roomId) continue;
    const seenAt = Number(entry.lastSeenAt) || 0;
    const current = map.get(roomId);
    if (!current || seenAt > current.seenAt) {
      map.set(roomId, {
        roomId,
        name: clean(entry.room.name || current?.name || ""),
        privacy: roomIsPrivate(entry.room) ? "private" : "public",
        seenAt,
      });
    }
  }

  return [...map.values()].sort((a, b) => b.seenAt - a.seenAt);
}

function tempoRelativo(seenAt) {
  if (!seenAt) return "";
  const diff = Math.max(0, Date.now() - seenAt);
  if (diff < 60_000) return "agora";
  if (diff < 3_600_000) {
    return `há ${Math.max(1, Math.round(diff / 60_000))}min`;
  }
  if (diff < 86_400_000) {
    return `há ${Math.max(1, Math.round(diff / 3_600_000))}h`;
  }
  return `há ${Math.max(1, Math.round(diff / 86_400_000))}d`;
}

function mergeHistoryEntry(map, entry) {
  const roomId = String(entry.roomId || "");
  if (!roomId) return;
  const current = map.get(roomId);
  if (!current) {
    map.set(roomId, entry);
    return;
  }

  const currentSeen = Number(current.seenAt) || 0;
  const nextSeen = Number(entry.seenAt) || 0;
  if (nextSeen > currentSeen) {
    map.set(roomId, {
      ...current,
      ...entry,
      name: clean(entry.name) || current.name,
      privacy: entry.privacy || current.privacy,
    });
    return;
  }

  if (!currentSeen && !nextSeen) {
    const currentOrder = current.order ?? 999;
    const nextOrder = entry.order ?? 999;
    if (nextOrder < currentOrder) {
      map.set(roomId, {
        ...current,
        ...entry,
        name: clean(entry.name) || current.name,
        privacy: entry.privacy || current.privacy,
      });
    }
  }
}

/**
 * Junta todas as fontes de histórico:
 * - tabela nova (com timestamps);
 * - tabela antiga de visitas;
 * - salas ativas do tracker;
 * - recent_rooms do IMVU (conta do rastreador ou do bot);
 * - Catvu como último recurso.
 */
async function collectHistory({ cid, nick, rows = [] } = {}) {
  const map = new Map();

  for (const row of listHistoryVisits({
    cid,
    nick,
    hours: 48,
    limit: 40,
  })) {
    mergeHistoryEntry(map, {
      roomId: row.room_id,
      name: row.room_name,
      privacy: row.privacy,
      seenAt: Date.parse(row.last_seen_at) || 0,
      source: "history",
    });
  }

  for (const row of rows) {
    mergeHistoryEntry(map, {
      roomId: row.room_id,
      name: row.room_name,
      privacy: row.privacy,
      seenAt: Date.parse(row.seen_at) || 0,
      source: "legacy",
    });
  }

  const track = tracker.tracks?.get?.(String(cid || ""));
  for (const entry of track?.rooms?.values?.() || []) {
    mergeHistoryEntry(map, {
      roomId: entry?.room?.roomId,
      name: entry.room?.name,
      privacy: roomIsPrivate(entry.room) ? "private" : "public",
      seenAt: Number(entry.lastSeenAt) || 0,
      source: "tracker",
    });
  }

  let recent = [];
  try {
    if (cid && String(cid) === String(tracker.api?.cid || "")) {
      recent = (await tracker.api.recentRooms(cid).catch(() => [])) || [];
    } else if (cid && String(cid) === String(guardianBot.botCid?.() || "")) {
      recent = (await guardianBot.recentRooms?.().catch(() => [])) || [];
    }
  } catch {
    recent = [];
  }
  recent.forEach((room, index) => {
    mergeHistoryEntry(map, {
      roomId: room.roomId,
      name: room.name,
      privacy: room.privacy,
      seenAt: 0,
      order: index,
      source: "recent",
    });
  });

  if (!map.size && nick) {
    const found = await findRooms(nick, {
      timeout: 10_000,
      force: true,
    }).catch(() => null);
    (found?.rooms || []).forEach((room, index) => {
      mergeHistoryEntry(map, {
        roomId: room.roomId,
        name: room.name,
        privacy: room.isPrivate ? "private" : "public",
        seenAt: 0,
        order: index,
        source: "catvu",
      });
    });
  }

  return [...map.values()].sort((a, b) => {
    const seenA = Number(a.seenAt) || 0;
    const seenB = Number(b.seenAt) || 0;
    if (seenA !== seenB) return seenB - seenA;
    return (a.order ?? 999) - (b.order ?? 999);
  });
}

function formatarHistorico(nick, entries) {
  if (!entries.length) {
    return `📜 Ainda não tenho histórico de ${nick}. Use !vigiar ${nick} para começar a registrar.`;
  }

  const max = 10;
  const linhas = entries.slice(0, max).map((item, index) => {
    const tipo = roomTypeLabel({
      roomId: item.roomId,
      privacy: item.privacy,
    });
    const name = clean(item.name);
    const hasName =
      Boolean(name) &&
      name !== item.roomId &&
      !/^Sala privada \(ID:/i.test(name) &&
      !/^Sala \d+-\d+$/.test(name);
    const quando = item.seenAt ? tempoRelativo(item.seenAt) : "recente";
    return `${index + 1}. ${hasName ? `"${name}" ` : ""}(ID: ${
      item.roomId
    }) · ${tipo} · ${quando}`;
  });

  const extra =
    entries.length > max ? `\n... e mais ${entries.length - max} sala(s).` : "";
  const semHorario = entries.some((item) => !item.seenAt);
  const nota = semHorario
    ? '\nℹ️ O IMVU não envia o horário das salas antigas; "há Xh" aparece quando o bot registra a visita.'
    : "";
  return `📜 Histórico de ${nick}:\n${linhas.join("\n")}${extra}${nota}`;
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`radar timeout (${ms}ms)`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function cmdVigiar(roomId, args) {
  const nick = safeNick(String(args || "").split(/\s+/)[0]);
  if (!nick) return "⚠️ Uso: !vigiar [nick]";

  const profile = await resolveProfile(nick, { catvuFallback: true });
  if (!profile?.cid) return `❌ Nick "${nick}" não encontrado no IMVU.`;

  const alvoNick = clean(profile.username || nick);
  const nowIso = new Date().toISOString();
  try {
    upsertTargetStmt?.run({
      room_id: roomId,
      nick_alvo: alvoNick,
      cid_alvo: String(profile.cid),
      created_at: nowIso,
      updated_at: nowIso,
    });
  } catch (error) {
    log.warn(`[commands] falha ao salvar alvo: ${error?.message || error}`);
    return "⚠️ Falha ao salvar o alvo. Tente novamente.";
  }

  if (typeof detective?.ativar === "function") {
    try {
      await detective.ativar({
        donoId: commandDonoId(roomId),
        salaDoDono: roomId,
        nickAlvo: alvoNick,
        cidAlvo: String(profile.cid),
      });
    } catch (error) {
      log.warn(`[commands] watch de ${alvoNick} falhou: ${error?.message || error}`);
      return `⚠️ Alvo ${alvoNick} salvo, mas o radar não iniciou agora. Tente novamente.`;
    }
  }

  void resolveLocation(profile, { catvuTimeout: 5_000 })
    .then(({ room }) => {
      if (room?.roomId) {
        recordVisit({ cid: profile.cid, nick: alvoNick, room });
      }
    })
    .catch(() => {});

  return `✅ Alvo ${alvoNick} ativado! Vou monitorar 24h.`;
}

async function cmdLocalizar(roomId, args) {
  const nick = safeNick(String(args || "").split(/\s+/)[0]);
  if (!nick) return "⚠️ Uso: !localizar [nick]";

  const profile = await resolveProfile(nick, { catvuFallback: true }).catch(
    () => null
  );
  const alvoNick = clean(profile?.username || nick);
  const { room, occupants } = await resolveLocation(
    profile || { username: nick },
    { catvuTimeout: 12_000 }
  );

  if (room?.roomId) {
    recordVisit({
      cid: profile?.cid || "",
      nick: alvoNick,
      room,
    });
    return `📍 ${alvoNick} está em ${descreverSala(room, occupants)}.`;
  }

  const busca = iniciarBuscaLocalizacao({
    roomId,
    nick: alvoNick,
    profile,
  });

  if (!busca.started) {
    if (busca.reason === "limit") {
      return "⚠️ Já estou procurando muitas pessoas nesta sala. Use !parar em alguma e tente de novo.";
    }
    return `🔎 Já estou procurando ${alvoNick}. Aviso aqui quando encontrar.`;
  }

  return `🔎 ${alvoNick} não está em sala pública agora. Vou continuar procurando em todas as salas e aviso aqui quando encontrar.`;
}

async function cmdParar(roomId, args) {
  const nick = safeNick(String(args || "").split(/\s+/)[0]);
  if (!nick) return "⚠️ Uso: !parar [nick]";

  let row = null;
  try {
    row = selectTargetByRoomNickStmt?.get(roomId, nick) || null;
  } catch {
    /* tenta pela API abaixo */
  }

  const profile = row ? null : await resolveProfile(nick);
  let cid = String(row?.cid_alvo || profile?.cid || "");

  try {
    if (!row && cid) {
      row = selectTargetByRoomCidStmt?.get(roomId, cid) || null;
    }
    if (row) {
      cid = String(row.cid_alvo || cid);
      deleteTargetStmt?.run(row.id);
    }
  } catch (error) {
    log.warn(`[commands] falha ao remover alvo: ${error?.message || error}`);
    return "⚠️ Falha ao remover o alvo. Tente novamente.";
  }

  const alvoNick = clean(row?.nick_alvo || profile?.username || nick);
  const buscaCancelada = cancelarLocalizacao(roomId, cid, alvoNick);

  if (
    cid &&
    typeof detective?.listar === "function" &&
    typeof detective?.desativar === "function"
  ) {
    try {
      const lista = detective.listar(commandDonoId(roomId)) || [];
      const det = lista.find(
        (item) =>
          String(item.cid_alvo) === cid ||
          normalizar(item.nick_alvo) === normalizar(alvoNick)
      );
      if (det) detective.desativar(commandDonoId(roomId), det.id);
    } catch (error) {
      log.warn(`[commands] desativar detetive falhou: ${error?.message || error}`);
    }
  }

  if (!row) {
    if (buscaCancelada) return `🚫 Busca de ${alvoNick} cancelada.`;
    return `⚠️ ${alvoNick} não está sendo monitorado nesta sala.`;
  }
  return `🚫 Monitoramento de ${alvoNick} cancelado.`;
}

async function cmdHistorico(roomId, args) {
  const nick = safeNick(String(args || "").split(/\s+/)[0]);
  if (!nick) return "⚠️ Uso: !historico [nick]";

  const profile = await resolveProfile(nick).catch(() => null);
  const alvoNick = clean(profile?.username || nick);
  const cid = String(profile?.cid || "");
  const rows = visitsFor(cid, alvoNick, 40);
  const entries = await collectHistory({ cid, nick: alvoNick, rows });
  return formatarHistorico(alvoNick, entries);
}

function mensagemDeErroEnvio(error) {
  const message = String(error?.message || error);
  const code = String(error?.code || "");
  if (code === "RATE-001" || /RATE-001|verified email|email/i.test(message)) {
    return "⚠️ O IMVU bloqueou o IM. A conta do bot precisa ter e-mail verificado para falar com quem não é amigo.";
  }
  return `⚠️ Não consegui enviar: ${message.slice(0, 120)}`;
}

async function cmdChamar(roomId, args, context = {}) {
  const nick = safeNick(String(args || "").split(/\s+/)[0]);
  if (!nick) return "⚠️ Uso: !chamar [nick]";

  if (!podeUsarMensagens({ roomId, ...context })) {
    return "⚠️ Você não tem permissão para usar esse comando.";
  }

  const profile = await resolveProfile(nick, { catvuFallback: true }).catch(
    () => null
  );
  const alvoNick = clean(profile?.username || nick);
  const cid = String(profile?.cid || "");
  if (!/^\d+$/.test(cid)) return `❌ Nick "${nick}" não encontrado no IMVU.`;

  const wait = consumirCooldownMensagem(roomId, cid);
  if (wait) {
    return `⏳ Aguarde ${wait}s para chamar ${alvoNick} de novo.`;
  }

  const caller =
    nomesDoAutor(context.author, context.participant)[0] || "Alguém";
  const room = guardianBot?.roomContext?.(roomId);
  const roomName = clean(room?.name) || "a sala";
  const inRoom = guardianBot?.hasParticipant?.(roomId, cid);
  const link = roomLink(roomId);
  const texto = inRoom
    ? `Oi, ${alvoNick}! ${caller} está te chamando aqui na sala.`
    : `Oi, ${alvoNick}! ${caller} te chamou na sala "${roomName}". Entra aqui: ${link}`;

  try {
    await enviarMensagemPrivada({
      roomId,
      cid,
      texto: texto.slice(0, PRIVATE_MSG_MAX_CHARS),
    });
  } catch (error) {
    return mensagemDeErroEnvio(error);
  }

  return `✅ Convite enviado para ${alvoNick}.`;
}

async function cmdMsg(roomId, args, context = {}) {
  const raw = String(args || "").trim();
  const match = /^(@?[\p{L}\p{N}_.-]{2,32})\s+([\s\S]+)$/u.exec(raw);
  if (!match) return "⚠️ Uso: !msg [nick] [mensagem]";

  const nick = safeNick(match[1]);
  const texto = match[2]
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, PRIVATE_MSG_MAX_CHARS);
  if (!nick || !texto) return "⚠️ Uso: !msg [nick] [mensagem]";

  if (!podeUsarMensagens({ roomId, ...context })) {
    return "⚠️ Você não tem permissão para usar esse comando.";
  }

  const profile = await resolveProfile(nick, { catvuFallback: true }).catch(
    () => null
  );
  const alvoNick = clean(profile?.username || nick);
  const cid = String(profile?.cid || "");
  if (!/^\d+$/.test(cid)) return `❌ Nick "${nick}" não encontrado no IMVU.`;

  const wait = consumirCooldownMensagem(roomId, cid);
  if (wait) {
    return `⏳ Aguarde ${wait}s para mandar outra mensagem para ${alvoNick}.`;
  }

  const caller =
    nomesDoAutor(context.author, context.participant)[0] || "Alguém";
  const mensagem = `Mensagem de ${caller}: ${texto}`.slice(
    0,
    PRIVATE_MSG_MAX_CHARS
  );

  try {
    await enviarMensagemPrivada({ roomId, cid, texto: mensagem });
  } catch (error) {
    return mensagemDeErroEnvio(error);
  }

  return `✅ Mensagem enviada para ${alvoNick}.`;
}

async function radarForNick(nick) {
  const profile = await resolveProfile(nick);
  const alvoNick = clean(profile?.username || nick);
  const { room, occupants } = await resolveLocation(
    profile || { username: nick },
    { catvuTimeout: 10_000 }
  );

  if (!room?.roomId) {
    return `RADAR: alvo "${alvoNick}" não localizado agora (offline ou localização oculta).`;
  }

  recordVisit({ cid: profile?.cid || "", nick: alvoNick, room });
  const base = `RADAR: alvo "${alvoNick}" está em ${descreverSala(
    room,
    occupants
  )}.`;

  const cid = String(profile?.cid || "");
  if (/^\d+$/.test(cid)) {
    const rows = visitsFor(cid, alvoNick, 4);
    const anteriores = historyRoadmap(cid, rows)
      .filter((item) => item.roomId !== room.roomId)
      .slice(0, 2);
    if (anteriores.length) {
      const lista = anteriores
        .map(
          (item) =>
            `${item.roomId} (${item.privacy === "private" ? "privada" : "pública"})`
        )
        .join(", ");
      return `${base} Histórico recente: ${lista}.`;
    }
  }

  return base;
}

/**
 * Chamado pelo GuardianBot antes de enviar a mensagem para a IA.
 * Retorna "" quando a mensagem nao parece uma pergunta sobre alguem.
 */
async function buildRadarContext(text, roomId = "") {
  const raw = String(text || "");
  const normalized = normalizar(raw);
  if (
    /\b(?:quem\s+e\s+(?:o|a)\s+(?:dono|dona|owner|host)|(?:dono|dona|owner|host)\s+(?:dessa|deste|desta|desse|da|do)\s+(?:sala|room))\b/i.test(
      normalized
    )
  ) {
    return "";
  }

  const nick = extractNickFromQuestion(raw);
  if (!nick) return "";

  const room = roomId ? guardianBot?.roomContext?.(roomId) : null;
  const alvoNormalizado = normalizar(nick);
  const pessoaNaSala =
    (room?.occupants || []).some(
      (name) => normalizar(name) === alvoNormalizado
    ) ||
    (room?.people || []).some(
      (person) =>
        normalizar(person?.username) === alvoNormalizado ||
        normalizar(person?.displayName) === alvoNormalizado
    );
  if (pessoaNaSala) return "";

  const key = nick.toLowerCase();
  const now = Date.now();
  if (now - (radarCooldowns.get(key) || 0) < 15_000) return "";
  radarCooldowns.set(key, now);
  if (radarCooldowns.size > 500) {
    const oldest = radarCooldowns.keys().next().value;
    if (oldest) radarCooldowns.delete(oldest);
  }

  try {
    return await withTimeout(radarForNick(nick), 12_000);
  } catch (error) {
    log.warn(
      `[commands] radar automatico (${nick}) falhou: ${error?.message || error}`
    );
    return "";
  }
}

async function handleCommand({
  roomId,
  text,
  userId,
  author,
  participant,
} = {}) {
  const id = clean(roomId);
  if (!/^\d+-\d+$/.test(id)) return null;

  const command = parseCommand(text);
  if (!command) return null;

  const context = { userId, author, participant };

  try {
    switch (command.name) {
      case "vigiar":
        return await cmdVigiar(id, command.args);
      case "localizar":
        return await cmdLocalizar(id, command.args);
      case "parar":
        return await cmdParar(id, command.args);
      case "historico":
        return await cmdHistorico(id, command.args);
      case "chamar":
        return await cmdChamar(id, command.args, context);
      case "msg":
        return await cmdMsg(id, command.args, context);
      case "":
        return "📜 Comandos: !vigiar [nick] · !localizar [nick] · !parar [nick] · !historico [nick] · !chamar [nick] · !msg [nick] [texto]";
      default:
        return "❓ Comando não reconhecido. Use !vigiar, !localizar, !parar, !historico, !chamar ou !msg.";
    }
  } catch (error) {
    log.warn(`[commands] ${command.name} falhou: ${error?.message || error}`);
    return "⚠️ Deu erro ao executar o comando. Tente novamente.";
  }
}

/** Registra a troca de sala de qualquer alvo salvo pelos comandos. */
function recordTrackedRoom(track) {
  try {
    const cid = String(track?.cid || "");
    if (!/^\d+$/.test(cid)) return;
    const watched = selectAnyTargetByCidStmt?.get(cid);
    if (!watched) return;
    if (!track?.room?.roomId) return;
    recordVisit({
      cid,
      nick: track.nick || track.profile?.username,
      room: track.room,
    });
  } catch (error) {
    log.warn(`[commands] historico de troca falhou: ${error?.message || error}`);
  }
}

function stats() {
  let alvos = 0;
  let visitas = 0;
  try {
    alvos = Number(countTargetsStmt?.get()?.n || 0);
    visitas = Number(countVisitsStmt?.get()?.n || 0);
  } catch {
    /* banco indisponivel */
  }
  return { available: Boolean(db), alvos, visitas };
}

export function initGuardianCommands({
  tracker: trackerRef,
  guardianBot: botRef,
  detective: detectiveRef,
  log: logger = console,
} = {}) {
  if (!trackerRef || !botRef) {
    throw new Error("initGuardianCommands requer tracker e guardianBot");
  }

  tracker = trackerRef;
  guardianBot = botRef;
  detective = detectiveRef || null;
  log = logger;

  guardianBot.onCommand = handleCommand;
  guardianBot.onRadarQuery = buildRadarContext;

  console.log("[commands] roteador de comandos do chat pronto");
  return {
    handleCommand,
    buildRadarContext,
    recordTrackedRoom,
    stats,
    listarAlvos: (roomId) => {
      try {
        return selectTargetsByRoomStmt?.all(String(roomId || "")) || [];
      } catch {
        return [];
      }
    },
  };
}

export {
  parseCommand,
  extractNickFromQuestion,
  handleCommand,
  buildRadarContext,
  recordTrackedRoom,
  descreverSala,
  roomLink,
  iniciarBuscaLocalizacao,
  podeUsarMensagens,
  stats,
};

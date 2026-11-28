import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeNick } from "./imvu.js";
import { classifyRoomType, ROOM_TYPE_LABEL } from "./tracker.js";
import { gerarFofoca as gerarFofocaPadrao } from "./aiEngine.js";

/**
 * Modo Detetive (multi-tenant).
 *
 * - `detetives_ativos` guarda o alvo de cada dono_id (UUID do navegador).
 * - O watch no tracker eh compartilhado por alvo; os alertas sao roteados
 *   APENAS para a sala do dono que ativou aquele detetive.
 * - A geracao da fofoca usa o Gemini; se falhar, cai num texto dramatico.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "..", "data");
const dbPath =
  process.env.DETECTIVE_DB || process.env.LOOK_HISTORY_DB || path.join(dataDir, "radar.db");

const ALERT_COOLDOWN_MS = Math.max(
  10_000,
  Number(process.env.DETECTIVE_ALERT_COOLDOWN_MS) || 30_000
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let db = null;
try {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS detetives_ativos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dono_id TEXT NOT NULL,
      sala_do_dono TEXT NOT NULL,
      nick_alvo TEXT NOT NULL,
      cid_alvo TEXT NOT NULL,
      ativo INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_detetives_dono_cid
      ON detetives_ativos (dono_id, cid_alvo);
    CREATE INDEX IF NOT EXISTS idx_detetives_cid
      ON detetives_ativos (cid_alvo, ativo);
  `);
  console.log(`[detective] sqlite pronto em ${dbPath}`);
} catch (error) {
  db = null;
  console.warn(`[detective] sqlite indisponivel: ${error?.message || error}`);
}

const upsert = db?.prepare(`
  INSERT INTO detetives_ativos
    (dono_id, sala_do_dono, nick_alvo, cid_alvo, ativo, created_at, updated_at)
  VALUES
    (@dono_id, @sala_do_dono, @nick_alvo, @cid_alvo, 1, @created_at, @updated_at)
  ON CONFLICT(dono_id, cid_alvo) DO UPDATE SET
    sala_do_dono = excluded.sala_do_dono,
    nick_alvo = excluded.nick_alvo,
    ativo = 1,
    updated_at = excluded.updated_at
`);
const selectOne = db?.prepare(`
  SELECT id, dono_id, sala_do_dono, nick_alvo, cid_alvo, ativo, created_at, updated_at
  FROM detetives_ativos
  WHERE dono_id = ? AND cid_alvo = ?
  LIMIT 1
`);
const selectDono = db?.prepare(`
  SELECT id, sala_do_dono, nick_alvo, cid_alvo, created_at, updated_at
  FROM detetives_ativos
  WHERE dono_id = ? AND ativo = 1
  ORDER BY id DESC
  LIMIT 50
`);
const selectByCid = db?.prepare(`
  SELECT id, dono_id, sala_do_dono, nick_alvo, cid_alvo
  FROM detetives_ativos
  WHERE cid_alvo = ? AND ativo = 1
`);
const selectByRoom = db?.prepare(`
  SELECT id, dono_id, sala_do_dono, nick_alvo, cid_alvo
  FROM detetives_ativos
  WHERE sala_do_dono = ? AND ativo = 1
`);
const selectByIdDono = db?.prepare(`
  SELECT id, dono_id, sala_do_dono, nick_alvo, cid_alvo
  FROM detetives_ativos
  WHERE id = ? AND dono_id = ?
`);
const deleteByIdDono = db?.prepare(`
  DELETE FROM detetives_ativos WHERE id = ? AND dono_id = ?
`);
const countByCid = db?.prepare(`
  SELECT COUNT(*) AS n FROM detetives_ativos WHERE cid_alvo = ? AND ativo = 1
`);
const distinctNicks = db?.prepare(`
  SELECT DISTINCT nick_alvo FROM detetives_ativos WHERE ativo = 1
`);
const countActive = db?.prepare(`
  SELECT COUNT(*) AS n FROM detetives_ativos WHERE ativo = 1
`);

export function initDetective({
  tracker,
  guardianBot,
  log = console,
  gerarFofoca = gerarFofocaPadrao,
} = {}) {
  if (!tracker || !guardianBot) {
    throw new Error("initDetective requer tracker e guardianBot");
  }

  const watchers = new Map(); // nickLower -> cliente fake do tracker
  const watchInFlight = new Map();
  const lastAlertAt = new Map();
  const lastParticipantAt = new Map();
  let stopped = false;
  let restoreTimer = null;

  function makeWatchClient() {
    return {
      watchGen: 0,
      track: null,
      send() {
        /* sem websocket: mensagens de status do tracker sao ignoradas */
      },
    };
  }

  function watchTarget(rawNick) {
    const nick = safeNick(rawNick);
    if (!nick) return Promise.resolve(null);
    const key = nick.toLowerCase();
    const existing = watchers.get(key);
    if (existing?.track) return Promise.resolve(existing);
    if (watchInFlight.has(key)) return watchInFlight.get(key);

    const promise = (async () => {
      const client = existing || makeWatchClient();
      watchers.set(key, client);
      try {
        await tracker.watch(client, nick);
      } catch (error) {
        log.warn(`[detective] watch(${nick}) falhou: ${error?.message || error}`);
      }
      if (watchers.get(key) !== client) {
        try {
          tracker.unwatch(client);
        } catch {
          /* ignora */
        }
        return null;
      }
      if (!client.track) {
        watchers.delete(key);
        return null;
      }
      return client;
    })().finally(() => watchInFlight.delete(key));

    watchInFlight.set(key, promise);
    return promise;
  }

  function stopTarget(rawNick) {
    const nick = safeNick(rawNick);
    if (!nick) return;
    const key = nick.toLowerCase();
    const client = watchers.get(key);
    watchers.delete(key);
    if (!client) return;
    try {
      tracker.unwatch(client);
    } catch (error) {
      log.warn(`[detective] unwatch(${nick}) falhou: ${error?.message || error}`);
    }
  }

  function nomePessoa(person) {
    return String(
      person?.displayName || person?.username || person?.cid || ""
    ).trim();
  }

  function participantesAoVivo(roomId) {
    try {
      const list = guardianBot.getRoomParticipants?.(roomId) || [];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function mesclarOcupantes(base, live) {
    const map = new Map();
    for (const person of [...(base || []), ...(live || [])]) {
      const cid = String(person?.cid || "");
      if (!cid) continue;
      const existing = map.get(cid) || {};
      map.set(cid, {
        cid,
        username: person.username || existing.username || "",
        displayName: person.displayName || existing.displayName || "",
      });
    }
    return [...map.values()];
  }

  async function enriquecerSala(roomLike, roomId) {
    if (!roomLike?.roomId) return roomLike;
    try {
      const hint = { name: String(roomLike.name || "").trim() };
      const info = await tracker.api
        ?.roomInfo?.(roomLike.roomId, hint)
        .catch(() => null);
      return info ? { ...roomLike, ...info, roomId: roomLike.roomId } : roomLike;
    } catch {
      return roomLike;
    }
  }

  function montarRelato({ alvo, room, occupants, targetCid }) {
    const nome = String(alvo || "O alvo").trim() || "O alvo";
    if (!room?.roomId) {
      return `🕵️ ${nome} não está em nenhuma sala agora (ou a localização está oculta).`;
    }

    const tipoKey = classifyRoomType(
      targetCid,
      room.roomId,
      room.privacy,
      room
    );
    const tipo = ROOM_TYPE_LABEL[tipoKey] || "Sala";
    const botCid = String(guardianBot.botCid?.() || "");
    const people = Array.isArray(occupants) ? occupants : [];
    const botInside = people.some((person) => String(person?.cid || "") === botCid);
    const others = people.filter((person) => {
      const cid = String(person?.cid || "");
      return cid && cid !== String(targetCid) && cid !== botCid;
    });
    const names = [...new Set(others.map(nomePessoa).filter(Boolean))];
    const visiblePeople = people.filter(
      (person) => String(person?.cid || "") !== botCid
    );
    const occupancy = Math.max(
      0,
      (Number(room.occupancy) || 0) - (botInside ? 1 : 0)
    );
    const total = Math.max(visiblePeople.length, occupancy, 1);
    const situacao = names.length
      ? `com ${names.slice(0, 8).join(", ")}${
          names.length > 8 ? ` e mais ${names.length - 8}` : ""
        }`
      : total > 1
        ? "com outras pessoas (ocupantes não visíveis)"
        : "sozinho(a)";

    const roomName = String(room.name || room.roomId);
    const linhaSala =
      tipo === "My Room"
        ? `🕵️ ${nome} está no My Room${
            roomName && !/^my\s*room$/i.test(roomName) ? ` (${roomName})` : ""
          }.`
        : `🕵️ ${nome} está na sala ${roomName} (${tipo}).`;
    const linhas = [
      linhaSala,
      `👥 ${situacao} · total ${total} pessoa${total === 1 ? "" : "s"}.`,
    ];
    const link = room.webLink || room.directLink || "";
    if (link) linhas.push(`🔗 ${link}`);
    return linhas.join("\n");
  }

  async function localizarAlvo(profile) {
    const cid = String(profile?.cid || "");
    if (!/^\d+$/.test(cid)) return { room: null, occupants: [] };

    // 1) O alvo esta em qualquer sala onde o Guardiao esteja: usa o
    // observador IMQ vivo, que ve os participantes mesmo quando o roster
    // REST vem 403.
    const liveRoom = guardianBot.findParticipantRoom?.(cid);
    if (liveRoom?.roomId) {
      let room = {
        roomId: liveRoom.roomId,
        name: liveRoom.name || liveRoom.roomId,
        privacy: liveRoom.privacy || "private",
      };
      room = await enriquecerSala(room, liveRoom.roomId);
      const live =
        Array.isArray(liveRoom.participants) && liveRoom.participants.length
          ? liveRoom.participants
          : participantesAoVivo(liveRoom.roomId);
      return { room, occupants: live };
    }

    // 2) Alvo em outra sala: tracker/relation + roomInfo + roster.
    const track = tracker.tracks?.get?.(cid);
    let room = track?.room || null;
    let occupants =
      track && typeof tracker.occupantList === "function"
        ? tracker.occupantList(track) || []
        : [];

    if (!room) {
      const rid = await tracker.api?.currentRoom?.(cid, 0).catch(() => "");
      if (rid) {
        const hint = { name: String(rid) === `${cid}-1` ? "My Room" : "" };
        room =
          (await tracker.api?.roomInfo?.(rid, hint).catch(() => null)) || {
            roomId: String(rid),
            name: hint.name || String(rid),
            privacy:
              String(rid) === `${cid}-1` ? "private" : "public",
          };
        occupants =
          (await tracker.api?.roster?.(room.roomId, 0).catch(() => [])) || [];
      }
    }

    if (room?.roomId) {
      room = await enriquecerSala(room, room.roomId);
      const live = participantesAoVivo(room.roomId);
      occupants = mesclarOcupantes(occupants, live);
    }

    if (room && !occupants.some((person) => String(person?.cid) === cid)) {
      occupants = [
        {
          cid,
          username: profile.username,
          displayName: profile.displayName,
        },
        ...occupants,
      ];
    }

    return { room, occupants };
  }

  async function relatarAlvo(profile) {
    const { room, occupants } = await localizarAlvo(profile);
    const alvo =
      profile?.displayName || profile?.username || profile?.cid || "O alvo";
    return montarRelato({
      alvo,
      room,
      occupants,
      targetCid: String(profile?.cid || ""),
    });
  }

  /**
   * Eventos do ChatSession do Guardiao (IMQ): alguem entrou, saiu ou mudou
   * de assento em uma sala do dono. Atualiza o relatorio e mostra o perfil.
   */
  async function notifyParticipant(roomId, type, profile, extra = {}) {
    try {
      if (!profile?.cid) return;
      if (String(profile.cid) === String(guardianBot.botCid?.() || "")) return;
      if (!["join", "leave", "seat"].includes(type)) return;

      const id = String(roomId || "");
      if (!id || !guardianBot.isConnected?.(id)) return;

      const rows = selectByRoom?.all(id) || [];
      if (!rows.length) return;

      const participants = participantesAoVivo(id);
      const targetRows =
        type === "leave"
          ? rows.filter(
              (row) => String(row.cid_alvo) === String(profile.cid)
            )
          : rows.filter((row) =>
              participants.some(
                (person) => String(person.cid) === String(row.cid_alvo)
              )
            );
      if (!targetRows.length) return;

      const wait = type === "seat" ? 15_000 : 3_000;
      const cooldownKey = `${type}:${roomId}:${profile.cid}`;
      const now = Date.now();
      if (now - (lastParticipantAt.get(cooldownKey) || 0) < wait) return;
      lastParticipantAt.set(cooldownKey, now);
      if (lastParticipantAt.size > 500) {
        const oldest = lastParticipantAt.keys().next().value;
        if (oldest) lastParticipantAt.delete(oldest);
      }

      const nome =
        profile.displayName || profile.username || `cid ${profile.cid}`;
      let eventLine;
      if (type === "join") eventLine = `🚨 ${nome} entrou na sala!`;
      else if (type === "leave") eventLine = `👋 ${nome} saiu da sala.`;
      else
        eventLine = `👀 ${nome} se moveu na sala${
          extra.seatNumber ? ` (assento ${extra.seatNumber})` : ""
        }.`;

      const perfilLinha = profile.profileUrl
        ? `👤 Perfil de ${nome}: ${profile.profileUrl}`
        : `👤 ${nome}`;

      let room = {
        roomId: id,
        name: guardianBot.roomNameFor?.(id) || id,
        privacy: "private",
      };
      room = await enriquecerSala(room, id);

      // Numa saida o alvo ja nao esta no roster; o relatorio de localizacao
      // ficaria dizendo que ele ainda esta na sala. O evento de saida basta.
      const reports =
        type === "leave"
          ? []
          : targetRows.map((row) => {
              const liveTarget = participants.find(
                (person) => String(person.cid) === String(row.cid_alvo)
              );
              const alvo =
                liveTarget?.displayName ||
                liveTarget?.username ||
                row.nick_alvo ||
                `cid ${row.cid_alvo}`;
              return montarRelato({
                alvo,
                room,
                occupants: participants,
                targetCid: row.cid_alvo,
              });
            });

      const text = [
        eventLine,
        type === "seat" ? "" : perfilLinha,
        ...[...new Set(reports)],
      ]
        .filter(Boolean)
        .join("\n\n");

      const rooms = [...new Set(targetRows.map((row) => String(row.sala_do_dono)))];
      for (const ownerRoom of rooms) {
        await guardianBot.sendToRoom(ownerRoom, text);
      }
    } catch (error) {
      log.warn(`[detective] participante falhou: ${error?.message || error}`);
    }
  }

  async function ativar({ donoId, salaDoDono, nickAlvo, cidAlvo } = {}) {
    const id = String(donoId || "").trim();
    const sala = String(salaDoDono || "").trim();
    const nick = safeNick(nickAlvo);
    const cid = String(cidAlvo || "").trim();

    if (!db || !upsert) throw new Error("banco de detetives indisponivel");
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(id)) throw new Error("dono_id invalido");
    if (!/^\d+-\d+$/.test(sala)) throw new Error("sala do dono invalida");
    if (!nick) throw new Error("nick do alvo invalido");
    if (!/^\d+$/.test(cid)) throw new Error("cid do alvo invalido");

    const nowIso = new Date().toISOString();
    upsert.run({
      dono_id: id,
      sala_do_dono: sala,
      nick_alvo: nick,
      cid_alvo: cid,
      created_at: nowIso,
      updated_at: nowIso,
    });

    await watchTarget(nick);

    return selectOne.get(id, cid) || null;
  }

  function listar(donoId) {
    const id = String(donoId || "").trim();
    if (!db || !selectDono || !/^[A-Za-z0-9_-]{8,80}$/.test(id)) return [];
    try {
      return selectDono.all(id);
    } catch (error) {
      log.warn(`[detective] falha ao listar: ${error?.message || error}`);
      return [];
    }
  }

  function desativar(donoId, id) {
    const dono = String(donoId || "").trim();
    const rowId = Number(id);
    if (!db || !selectByIdDono || !deleteByIdDono) return false;
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(dono) || !Number.isInteger(rowId)) return false;

    const row = selectByIdDono.get(rowId, dono);
    if (!row) return false;

    deleteByIdDono.run(rowId, dono);

    try {
      const remaining = countByCid.get(row.cid_alvo)?.n || 0;
      if (remaining === 0) stopTarget(row.nick_alvo);
    } catch (error) {
      log.warn(`[detective] falha ao checar watch restante: ${error?.message || error}`);
    }
    return true;
  }

  async function notifyRoomChange(track, previousRoom = null) {
    try {
      if (!track?.room?.roomId || !track?.cid) return;
      if (!previousRoom?.roomId) return;
      if (String(previousRoom.roomId) === String(track.room.roomId)) return;

      const targetCid = String(track.cid);
      const rows = selectByCid?.all(targetCid) || [];
      if (!rows.length) return;

      const eligible = rows.filter((row) =>
        guardianBot.isConnected?.(String(row.sala_do_dono))
      );
      if (!eligible.length) return;

      const alertKey = `${targetCid}:${track.room.roomId}`;
      const last = lastAlertAt.get(alertKey) || 0;
      if (Date.now() - last < ALERT_COOLDOWN_MS) return;
      lastAlertAt.set(alertKey, Date.now());
      if (lastAlertAt.size > 500) {
        const oldest = lastAlertAt.keys().next().value;
        if (oldest) lastAlertAt.delete(oldest);
      }

      let targetRoom = track.room;
      const roomId = String(targetRoom.roomId);
      let roomName = String(targetRoom.name || roomId);
      const targetName =
        track.profile?.displayName || track.profile?.username || track.nick || `cid ${targetCid}`;

      // Deixa o tracker popular roster/metadados antes de ler.
      await sleep(1_500);
      if (String(track.room?.roomId || "") !== roomId) return;

      let occupants = [];
      if (typeof tracker.occupantList === "function") {
        occupants = tracker.occupantList(track) || [];
      }
      if (!occupants.length && track.occupants?.size) {
        occupants = [...track.occupants.values()];
      }
      if (!occupants.length) {
        occupants = (await tracker.api?.roster?.(roomId, 0).catch(() => [])) || [];
      }

      const live = participantesAoVivo(roomId);
      occupants = mesclarOcupantes(occupants, live);

      const guardianRoomName = guardianBot.roomNameFor?.(roomId);
      if (guardianRoomName) {
        targetRoom = { ...targetRoom, name: targetRoom.name || guardianRoomName };
      }
      targetRoom = await enriquecerSala(targetRoom, roomId);
      roomName = String(targetRoom.name || roomId);

      const botCid = String(guardianBot.botCid?.() || "");
      const others = occupants
        .filter(
          (person) =>
            String(person?.cid || "") !== targetCid &&
            String(person?.cid || "") !== botCid
        )
        .map(nomePessoa)
        .filter(Boolean)
        .slice(0, 5);

      const tipoKey = classifyRoomType(
        targetCid,
        targetRoom.roomId,
        targetRoom.privacy,
        targetRoom
      );
      const tipo = ROOM_TYPE_LABEL[tipoKey] || "Sala";
      const privadaFofoca =
        tipo === "My Room" || tipo === "Privada" || targetRoom.privacy === "private";
      const relato = montarRelato({
        alvo: targetName,
        room: targetRoom,
        occupants,
        targetCid,
      });

      const fofoca = await gerarFofoca({
        alvo: targetName,
        sala: roomName,
        privada: privadaFofoca,
        ocupantes: others,
        tipo,
      });

      const rooms = [...new Set(eligible.map((row) => String(row.sala_do_dono)))];
      for (const ownerRoom of rooms) {
        await guardianBot.sendToRoom(ownerRoom, relato);
        if (fofoca) await guardianBot.sendToRoom(ownerRoom, fofoca);
      }
    } catch (error) {
      log.warn(`[detective] notify falhou: ${error?.message || error}`);
    }
  }

  async function restore() {
    if (!db || !distinctNicks) return;
    let nicks = [];
    try {
      nicks = distinctNicks.all().map((row) => row.nick_alvo);
    } catch {
      return;
    }
    if (!nicks.length) return;
    log.info(`[detective] restaurando ${nicks.length} alvo(s)...`);
    for (const nick of nicks) {
      if (stopped) return;
      await watchTarget(nick);
      await sleep(2_500);
    }
  }

  function stats() {
    let ativos = 0;
    try {
      ativos = countActive?.get()?.n || 0;
    } catch {
      ativos = 0;
    }
    return { ativos, watching: watchers.size };
  }

  function stop() {
    stopped = true;
    if (restoreTimer) clearTimeout(restoreTimer);
    for (const [key, client] of watchers) {
      watchers.delete(key);
      try {
        tracker.unwatch(client);
      } catch {
        /* ignora */
      }
    }
  }

  restoreTimer = setTimeout(() => {
    if (!stopped) void restore();
  }, 6_000);
  restoreTimer.unref?.();

  guardianBot.onParticipantEvent = (roomId, type, profile, extra) => {
    void notifyParticipant(roomId, type, profile, extra).catch((error) =>
      log.warn(`[detective] onParticipantEvent falhou: ${error?.message || error}`)
    );
  };

  return { ativar, listar, desativar, relatarAlvo, notifyRoomChange, restore, stop, stats };
}

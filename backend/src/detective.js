import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { safeNick } from "./imvu.js";
import { classifyRoomType, ROOM_TYPE } from "./tracker.js";
import { createRoomWatcherManager } from "./roomWatcher.js";

/**
 * Modo Detetive (multi-tenant).
 *
 * - `detetives_ativos` guarda o alvo de cada dono_id (UUID do navegador).
 * - O watch no tracker eh compartilhado por alvo; os alertas sao roteados
 *   APENAS para a sala do dono que ativou aquele detetive.
 * - Alerta apenas em entrada/troca para sala privada; sem link de sala,
 *   com link do primeiro acompanhante quando houver.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, "..", "data");
const dbPath =
  process.env.DETECTIVE_DB || process.env.LOOK_HISTORY_DB || path.join(dataDir, "radar.db");

const ALERT_COOLDOWN_MS = Math.max(
  10_000,
  Number(process.env.DETECTIVE_ALERT_COOLDOWN_MS) || 30_000
);
// Entrou junto com alguém? Espera o roster assentar antes de ler os ocupantes.
const ROSTER_WAIT_MS = Math.max(
  3_000,
  Math.min(5_000, Number(process.env.DETECTIVE_ROSTER_WAIT_MS) || 4_000)
);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * O Modo Detetive só alerta em My Room / sala privada. `privacy_type` é o
 * campo pedido pelo IMVU; `privacy` é o que o restante do radar já usa.
 * Qualquer sinal explícito de sala pública encerra o alerta.
 */
export function isPrivateDetectiveRoom(room) {
  if (!room?.roomId) return false;
  if (room.is_public === true) return false;
  const privacy = String(room.privacy_type || room.privacy || "")
    .trim()
    .toLowerCase();
  if (privacy === "public") return false;
  if (privacy === "private") return true;
  if (room.isPrivate === true) return true;

  const tipo = classifyRoomType("", room.roomId, privacy, room);
  return tipo === ROOM_TYPE.MY_ROOM;
}

function perfilUrl(person) {
  const key = String(person?.username || person?.cid || "").trim();
  return key
    ? `https://www.imvu.com/next/u/${encodeURIComponent(key)}/`
    : "";
}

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
} = {}) {
  if (!tracker || !guardianBot) {
    throw new Error("initDetective requer tracker e guardianBot");
  }

  const watchers = new Map(); // nickLower -> cliente fake do tracker
  const watchInFlight = new Map();
  const lastAlertAt = new Map();
  let stopped = false;
  let restoreTimer = null;
  let roomWatcher = null;

  // Join via ChatSession e troca de sala via tracker são o mesmo alerta;
  // o primeiro que chega reserva a chave e evita mensagem duplicada.
  function claimAlert(targetCid, roomId) {
    const key = `${targetCid}:${roomId}`;
    const at = Date.now();
    if (at - (lastAlertAt.get(key) || 0) < ALERT_COOLDOWN_MS) return false;
    lastAlertAt.set(key, at);
    if (lastAlertAt.size > 500) {
      const oldest = lastAlertAt.keys().next().value;
      if (oldest) lastAlertAt.delete(oldest);
    }
    return true;
  }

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

  /**
   * Alerta de entrada em sala privada. Sem link da sala (privada não tem
   * link acessível); com link do primeiro acompanhante, se houver.
   */
  function montarAlertaPrivado({ alvo, room, occupants, targetCid }) {
    if (!isPrivateDetectiveRoom(room)) return "";

    const nome = String(alvo || "O alvo").trim() || "O alvo";
    const botCid = String(guardianBot.botCid?.() || "");
    const target = String(targetCid || "");
    const rawPeople = Array.isArray(occupants) ? occupants : [];
    const botInside =
      rawPeople.some(
        (person) => String(person?.cid || "") === botCid
      ) || Boolean(guardianBot.isConnected?.(room.roomId));
    const people = [];
    const seen = new Set();

    for (const person of rawPeople) {
      const cid = String(person?.cid || "");
      if (!cid || cid === botCid || seen.has(cid)) continue;
      seen.add(cid);
      people.push({ ...person, cid });
    }

    const targetInside = people.some((person) => person.cid === target);
    const companions = people.filter((person) => person.cid !== target);
    const occupancy = Math.max(
      0,
      (Number(room.occupancy) || 0) - (botInside ? 1 : 0)
    );
    const total = Math.max(
      people.length + (targetInside ? 0 : 1),
      occupancy,
      1
    );

    if (companions.length) {
      const companion = companions[0];
      const companionName =
        nomePessoa(companion) || `cid ${companion.cid}`;
      const extra =
        companions.length > 1 ? ` e mais ${companions.length - 1}` : "";
      const link = perfilUrl(companion);
      return `🚨 ALERTA: ${nome} entrou no privado com ${companionName}${extra}.${
        link ? ` Link do perfil: ${link}` : ""
      }`;
    }

    if (total > 1) {
      return `🚨 ALERTA: ${nome} entrou no privado com outras pessoas.`;
    }

    return `🚨 ALERTA: ${nome} entrou em uma sala privada sozinho.`;
  }

  async function sendToWatchedOwnerRooms(targetCid, text) {
    if (stopped || !text) return;
    const rows = selectByCid?.all(String(targetCid || "")) || [];
    if (!rows.length) return;
    const eligible = rows.filter((row) =>
      guardianBot.isConnected?.(String(row.sala_do_dono))
    );
    if (!eligible.length) return;
    const rooms = [
      ...new Set(eligible.map((row) => String(row.sala_do_dono))),
    ];
    for (const ownerRoom of rooms) {
      await guardianBot.sendToRoom(ownerRoom, text);
    }
  }

  async function notifyWatcherJoin({
    targetCid,
    person,
    total = 0,
  } = {}) {
    try {
      if (!person?.cid) return;
      const nome =
        person.displayName ||
        person.username ||
        `cid ${person.cid}`;
      const url = perfilUrl(person);
      const text = `🚨 ALERTA: A pessoa ${nome} entrou na sala privada. (Total: ${total} pessoas)${
        url ? `\nLink do perfil: ${url}` : ""
      }`;
      await sendToWatchedOwnerRooms(targetCid, text);
    } catch (error) {
      log.warn(
        `[detective] alerta de entrada do watcher falhou: ${error?.message || error}`
      );
    }
  }

  async function notifyWatcherLeave({
    targetCid,
    person,
    total = 0,
  } = {}) {
    try {
      if (!person?.cid) return;
      const nome =
        person.displayName ||
        person.username ||
        `cid ${person.cid}`;
      const text = `🚪 SAÍDA: A pessoa ${nome} saiu da sala privada. (Total: ${total} pessoas)`;
      await sendToWatchedOwnerRooms(targetCid, text);
    } catch (error) {
      log.warn(
        `[detective] alerta de saída do watcher falhou: ${error?.message || error}`
      );
    }
  }

  async function notifyWatcherRoomChange({
    targetCid,
    roomId,
    total = 0,
  } = {}) {
    try {
      const text = `🚨 O alvo mudou de sala. Ele está no privado ${roomId}. (Total: ${total} pessoas)`;
      await sendToWatchedOwnerRooms(targetCid, text);
    } catch (error) {
      log.warn(
        `[detective] alerta de troca de sala falhou: ${error?.message || error}`
      );
    }
  }

  roomWatcher = createRoomWatcherManager({
    tracker,
    guardianBot,
    log,
    onOccupantJoin: notifyWatcherJoin,
    onOccupantLeave: notifyWatcherLeave,
    onRoomChange: notifyWatcherRoomChange,
  });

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
    const targetCid = String(profile?.cid || "");
    const track = tracker.tracks?.get?.(targetCid);
    const roomMatchesTrack =
      Boolean(room?.roomId) &&
      String(track?.room?.roomId || "") === String(room.roomId);

    if (
      roomMatchesTrack &&
      isPrivateDetectiveRoom(room) &&
      targetCid
    ) {
      roomWatcher?.start(targetCid, room.roomId, {
        targetName: alvo,
        roomName: room.name,
        seed: occupants,
        announce: false,
      });
    } else if (targetCid) {
      // A sala atual veio de cache/relacao e o tracker ainda vai publicar o
      // room change; nao mantem um watcher apontando para sala antiga.
      roomWatcher?.stop(targetCid, "activation_refresh");
    }

    const alerta = montarAlertaPrivado({
      alvo,
      room,
      occupants,
      targetCid,
    });
    if (!alerta || !room?.roomId) return "";
    if (!claimAlert(targetCid, room.roomId)) return "";
    return alerta;
  }

  /**
   * Evento de entrada do alvo na sala onde o Guardião está (ChatSession/IMQ).
   * Só `join`/`user_joined`; `seat`, `moved`, `pose` e saídas são ignorados.
   * Espera o roster assentar antes de montar o alerta.
   */
  async function notifyParticipant(roomId, type, profile, _extra = {}) {
    try {
      if (!profile?.cid) return;
      if (String(profile.cid) === String(guardianBot.botCid?.() || "")) return;
      if (type !== "join" && type !== "user_joined") return;

      const id = String(roomId || "");
      if (!id || !guardianBot.isConnected?.(id)) return;

      // Só interessa se quem entrou é um alvo vigiado nesta sala. Antes o
      // código alertava qualquer ocupante se houvesse um alvo no roster.
      const targetRows = (selectByRoom?.all(id) || []).filter(
        (row) => String(row.cid_alvo) === String(profile.cid)
      );
      if (!targetRows.length) return;

      let room =
        guardianBot.roomInfoFor?.(id) || {
          roomId: id,
          name: guardianBot.roomNameFor?.(id) || id,
          privacy: "",
        };
      room = await enriquecerSala(room, id);
      if (!isPrivateDetectiveRoom(room)) return;

      // 3–5s: se entrou acompanhado, o roster do IMVU precisa registrar
      // o segundo participante antes da leitura.
      await sleep(ROSTER_WAIT_MS);
      if (stopped || !guardianBot.isConnected?.(id)) return;

      const participants = participantesAoVivo(id);
      if (!participants.some((person) => String(person.cid) === String(profile.cid))) {
        return;
      }

      const nome =
        profile.displayName ||
        profile.username ||
        targetRows[0]?.nick_alvo ||
        `cid ${profile.cid}`;
      roomWatcher?.start(profile.cid, id, {
        targetName: nome,
        roomName: room.name,
        seed: participants,
        announce: true,
      });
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
      if (remaining === 0) {
        stopTarget(row.nick_alvo);
        roomWatcher?.stop(row.cid_alvo, "detective_off");
      }
    } catch (error) {
      log.warn(`[detective] falha ao checar watch restante: ${error?.message || error}`);
    }
    return true;
  }

  async function notifyRoomChange(track, previousRoom = null) {
    try {
      if (!track?.room?.roomId || !track?.cid) return;
      if (
        previousRoom?.roomId &&
        String(previousRoom.roomId) === String(track.room.roomId)
      ) {
        return;
      }

      const targetCid = String(track.cid);
      const rows = selectByCid?.all(targetCid) || [];
      if (!rows.length) return;

      let targetRoom = track.room;
      const roomId = String(targetRoom.roomId);
      // Confirma a privacidade com o roomInfo antes de qualquer alerta; o
      // fallback do tracker pode estar sem metadado.
      targetRoom = await enriquecerSala(targetRoom, roomId);
      if (!isPrivateDetectiveRoom(targetRoom)) {
        roomWatcher?.stop(targetCid, "not_private");
        return;
      }

      // Entrega apenas para a sala do dono que está com o Guardião conectado.
      const eligible = rows.filter((row) =>
        guardianBot.isConnected?.(String(row.sala_do_dono))
      );
      if (!eligible.length) {
        roomWatcher?.stop(targetCid, "no_owner_online");
        return;
      }

      const targetName =
        track.profile?.displayName ||
        track.profile?.username ||
        track.nick ||
        `cid ${targetCid}`;

      // 3–5s para o roster registrar acompanhantes antes da leitura.
      await sleep(ROSTER_WAIT_MS);
      if (stopped) return;
      if (String(track.room?.roomId || "") !== roomId) return;
      if (!isPrivateDetectiveRoom(targetRoom)) return;

      const fresh =
        (await tracker.api?.roster?.(roomId, 0).catch(() => [])) || [];
      const tracked =
        typeof tracker.occupantList === "function"
          ? tracker.occupantList(track) || []
          : [];
      const live = participantesAoVivo(roomId);
      let occupants = mesclarOcupantes([...fresh, ...tracked], live);
      if (!occupants.some((person) => String(person.cid) === targetCid)) {
        occupants = [
          {
            cid: targetCid,
            username: track.profile?.username || "",
            displayName: track.profile?.displayName || targetName,
          },
          ...occupants,
        ];
      }

      roomWatcher?.start(targetCid, roomId, {
        targetName,
        roomName: targetRoom.name,
        seed: occupants,
        announce: true,
      });
    } catch (error) {
      log.warn(`[detective] notify falhou: ${error?.message || error}`);
    }
  }

  function notifyRoomLeave(track, roomId, reason = "left") {
    if (!roomId) return;
    roomWatcher?.stopForRoom(roomId, reason || "room_left");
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
    const roomStats = roomWatcher?.stats() || { active: 0, rooms: [] };
    return {
      ativos,
      watching: watchers.size,
      // Sem detalhes de alvo/sala: /health e publico.
      roomWatchers: { active: roomStats.active },
    };
  }

  function stop() {
    stopped = true;
    if (restoreTimer) clearTimeout(restoreTimer);
    roomWatcher?.stopAll();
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

  return {
    ativar,
    listar,
    desativar,
    relatarAlvo,
    notifyRoomChange,
    notifyRoomLeave,
    restore,
    stop,
    stats,
  };
}

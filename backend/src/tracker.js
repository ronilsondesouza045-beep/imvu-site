import { ImvuApi, safeNick } from "./imvu.js";
import {
  ImqClient,
  isLeftAction,
  isLiveAction,
  isNoiseEvent,
  parseRoomId,
} from "./imq.js";
import { saveLookHistory } from "./lookHistory.js";
import { buscarPorGrafoSocial } from "./socialGraph.js";
import {
  findRooms as catvuFind,
  fetchRoomSnapshot as catvuRoomSnapshot,
  watchRoom as catvuWatch,
  catvuPerson,
  catvuStats,
} from "./catvu.js";
import { sendPush, pushAvailable } from "./push.js";
import { SITE_URL } from "./site.js";
import { lookupRoomIndex } from "./roomIndex.js";
import {
  getRoomCache,
  upsertRoomCache,
  ROOM_CACHE_TTL_MS,
} from "./roomCache.js";

const envInt = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
};

// O /find do catvu usa um guard de ate 45s; 8s/20s abortavam justamente
// quando a sala privada precisava ser descoberta. A busca roda em background
// e nao bloqueia o IMQ/current_room.
const CATVU_TIMEOUT_MS = envInt("CATVU_TIMEOUT_MS", 50_000);
const CATVU_PRIVATE_RETRY_MS = envInt("CATVU_PRIVATE_RETRY_MS", 60_000);
// Tier 3: cruza a lista de amigos do alvo com a sala atual de cada um.
// Cap baixo para nao estourar rate limit do IMVU.
const TARGET_FRIENDS_LIMIT = envInt("TARGET_FRIENDS_LIMIT", 40);
const TARGET_FRIENDS_DEADLINE_MS = envInt("TARGET_FRIENDS_DEADLINE_MS", 15_000);
const TARGET_FRIENDS_CONCURRENCY = envInt("TARGET_FRIENDS_CONCURRENCY", 4);
const TARGET_FRIENDS_RETRY_MS = envInt("TARGET_FRIENDS_RETRY_MS", 60_000);
// Plano C: grafo social dos amigos online. Deadline rigido de 8s para o
// frontend nunca ficar preso na tela de carregamento.
const SOCIAL_GRAPH_TIMEOUT_MS = envInt("SOCIAL_GRAPH_TIMEOUT_MS", 15_000);
const SOCIAL_GRAPH_DEADLINE_MS = Math.max(
  1_000,
  SOCIAL_GRAPH_TIMEOUT_MS - 250
);
// Tier 4: lista completa de publicas, 10 rosters simultaneos, 15s.
const FULL_PUBLIC_CONCURRENCY = envInt("FULL_PUBLIC_CONCURRENCY", 15);
const FULL_PUBLIC_TIMEOUT_MS = envInt("FULL_PUBLIC_TIMEOUT_MS", 15_000);
const TARGET_ROOM_SCAN = envInt("TARGET_ROOM_SCAN", 800);
const PROBE_INTERVAL_MS = envInt("PROBE_INTERVAL_MS", 120_000);
const PROBE_TIMEOUT_MS = envInt("PROBE_TIMEOUT_MS", 12_000);
// Com salas ativas, refaz a sondagem das filas chat-<cid>-* para descobrir
// salas adicionais (multi-room). IMQ e a fonte primaria; isso e so fallback.
const MULTI_PROBE_MS = envInt("MULTI_PROBE_MS", 120_000);
// Janela de graca do IMQ no inicio do watch: se nenhum evento de sala chegar
// nesse tempo, o fallback (friends/relation/lists/scan) e acionado.
const IMQ_GRACE_MS = envInt("IMQ_GRACE_MS", 4_000);
// Estado "oculto" nao pode ser permanente: a privacidade do alvo pode mudar
// (Show Current Room) ou a sala pode ficar visivel depois. Recheca a cada 60s.
const HIDDEN_RETRY_MS = envInt("HIDDEN_RETRY_MS", 60_000);
// Varredura ativa de salas publicas (recent/explore/feature) para achar o
// alvo sem depender do current_room. Fallback: no maximo a cada 2 minutos.
const PUBLIC_SCAN_MS = envInt("PUBLIC_SCAN_MS", 120_000);
// Diretorio de chat profundo: a sala do alvo pode estar na pagina 24+.
const PUBLIC_SCAN_LIMIT = envInt("PUBLIC_SCAN_LIMIT", 1000);
const PUBLIC_SCAN_DEADLINE_MS = envInt("PUBLIC_SCAN_DEADLINE_MS", 120_000);
const PUBLIC_SCAN_CONCURRENCY = envInt("PUBLIC_SCAN_CONCURRENCY", 8);
// Varredura periodica em lotes rotativos (cobre o diretorio em ~3 ciclos).
const PUBLIC_SCAN_BATCH = envInt("PUBLIC_SCAN_BATCH", 400);
// No maximo N alvos com varredura profunda ao mesmo tempo.
const PUBLIC_SCAN_TRACKS = envInt("PUBLIC_SCAN_TRACKS", 2);
// Fallback de seguranca: o IMQ entrega as mudancas em tempo real. A relation
// current_room so e relida a cada 2 minutos para corrigir dessincronizacao.
const ROOM_REFRESH_MS = envInt("ROOM_REFRESH_MS", 120_000);
// Roster HTTP e metadados continuam mais espacados para nao estourar rate limit.
const ROSTER_REFRESH_MS = envInt("ROSTER_REFRESH_MS", 15_000);
// Lista de salas dos amigos: fonte real quando current_room nao existe.
const FRIENDS_HINT_MS = envInt("FRIENDS_HINT_MS", 5_000);
// Janela em que um evento de sala do IMQ vence uma relation "presa" na My Room.
const PRESENCE_TRUST_MS = envInt("PRESENCE_TRUST_MS", 10 * 60_000);
// Evita reabrir a sala que o alvo acabou de sair via evento left.
const LEFT_ROOM_GRACE_MS = envInt("LEFT_ROOM_GRACE_MS", 15_000);
const RATE_LIMIT_BACKOFF_MS = envInt("RATE_LIMIT_BACKOFF_MS", 30_000);
const ALERT_TTL_MS = envInt("ALERT_TTL_MS", 24 * 60 * 60 * 1000);
const MAX_ALERTS = envInt("MAX_ALERTS", 30);
const now = () => Date.now();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isGenericRoomName(name, roomId) {
  const value = String(name || "").trim();
  if (!value) return true;
  if (value === String(roomId || "")) return true;
  if (/^Sala (privada|p[uú]blica) \(ID:/i.test(value)) return true;
  if (/^Sala \d+-\d+$/.test(value)) return true;
  return false;
}

export const ROOM_TYPE = Object.freeze({
  PUBLIC: "PUBLIC",
  PRIVATE: "PRIVATE",
  MY_ROOM: "MY_ROOM",
  AP: "AP",
});

export const ROOM_TYPE_LABEL = Object.freeze({
  PUBLIC: "Pública",
  PRIVATE: "Privada",
  MY_ROOM: "My Room",
  AP: "AP",
});

/**
 * Classifica o tipo da sala antes de enviar para o frontend.
 * Ordem (spec): My Room -> AP -> privacy.
 *
 * 1. room_id terminando em "-1"  => MY_ROOM
 * 2. room_id igual ao cid do alvo => AP (Avatar Page)
 * 3. privacy_type public          => PUBLIC
 * 4. qualquer outra coisa         => PRIVATE
 *
 * `meta` permite reconhecer APs que a API marca explicitamente como
 * room_type "ap"/"avatar_page".
 */
export function classifyRoomType(cid, roomId, privacy, meta = null) {
  const rid = String(roomId || "");
  const targetCid = String(cid || "");
  const normalizedPrivacy = String(privacy || "").toLowerCase();
  const hintType = String(meta?.room_type || meta?.roomType || meta?.type || "").toLowerCase();
  const hintName = String(meta?.name || meta?.roomName || "").trim();

  if (rid.endsWith("-1")) return ROOM_TYPE.MY_ROOM;
  // My Room de contas novas pode ter outro sufixo; o nome/room_type manda.
  if (
    /^my\s*room$/i.test(hintName) ||
    /^(my_room|myroom|home|personal_room)$/i.test(hintType)
  ) {
    return ROOM_TYPE.MY_ROOM;
  }
  if (targetCid && rid === targetCid) return ROOM_TYPE.AP;

  if (hintType === "ap" || hintType === "avatar_page" || hintType === "avatar-page") {
    return ROOM_TYPE.AP;
  }

  return normalizedPrivacy === "public" ? ROOM_TYPE.PUBLIC : ROOM_TYPE.PRIVATE;
}

/** Nome exibivel: nome real, ou null para o frontend montar o fallback. */
function displayRoomName(name, roomId, { ownMyRoom = false } = {}) {
  const value = String(name || "").trim();
  if (value && !isGenericRoomName(value, roomId)) return value;
  if (ownMyRoom) return "My Room";
  return null;
}

function occupantFromPerson(person) {
  return {
    cid: person.cid,
    username: person.username,
    displayName: person.displayName,
    nick: person.username,
    avatar: person.portrait || person.avatar || person.render || "",
    avatarPortrait: person.portrait || "",
    avatarImage: person.avatar || "",
    render: person.render || "",
    isVip: Boolean(person.isVip),
    isAp: Boolean(person.isAp),
    online: Boolean(person.online),
  };
}

export class RadarTracker {
  constructor({ username, password, log = console } = {}) {
    this.log = log;
    this.api = new ImvuApi({ username, password, log });
    this.tracks = new Map();
    this.roomRefs = new Map();
    this.alerts = new Map();
    this.imqStarted = false;
    // Limita varreduras profundas simultaneas (cada uma usa ~8 requests).
    this.publicScanActive = 0;
    this.publicScanWaiters = [];
    // Hook externo (Telegram, etc.): chamado quando um track troca de sala.
    this.onRoomChange = null;
    // Hook externo quando o alvo deixa uma sala (deleted/left do IMQ).
    this.onRoomLeave = null;

    this.imq = new ImqClient({
      log,
      targetScan: TARGET_ROOM_SCAN,
      getAuth: async () => {
        const ok = await this.api.ensureLogin();
        if (!ok) throw new Error(this.api.lastError || "login falhou");
        return {
          cid: this.api.cid,
          sessionId: this.api.sessionId,
          username: this.api.username,
        };
      },
      onAuthError: () => {
        // Forca um novo login no proximo reconnect.
        this.api.loggedIn = false;
        this.api.sauce = "";
      },
      onEvent: (event) => this.onImqEvent(event),
    });
  }

  async ensureLogin() {
    const ok = await this.api.ensureLogin();
    if (!ok) return false;
    if (!this.imqStarted) {
      this.imqStarted = true;
      this.imq.start();
    }
    return true;
  }

  isActive(track, gen = track.gen) {
    return this.tracks.get(track.cid) === track && track.gen === gen;
  }

  /** IMQ e a fonte primaria; todo o resto e fallback (scanner/relation/etc.). */
  roomSourceOf(via) {
    const value = String(via || "");
    if (
      value === "imq" ||
      value === "presence" ||
      value === "myroom" ||
      value.startsWith("imq_") ||
      value === "probe_roster" ||
      // O find do catvu devolve a sala atual; vence uma relation presa na
      // My Room e nao pode ser tratado como scanner.
      value === "catvu_private" ||
      // Tier 3 so entra com roster confirmando o alvo na sala do amigo.
      value === "target_friends" ||
      // Plano C: roster do amigo/seguidor/seguindo confirmou o alvo na sala.
      value === "social_graph" ||
      value === "social_graph_followers" ||
      value === "social_graph_following"
    ) {
      return "imq";
    }
    return "scanner";
  }

  /**
   * Atualiza a state machine. Fallback (scanner/relation/listas) nunca
   * sobrescreve uma sala atual vinda do IMQ, a menos que seja o mesmo ID.
   */
  applyCurrentRoom(track, rid, { source, isPrivate = false } = {}) {
    const id = String(rid || "");
    const incoming = source === "imq" ? "imq" : "scanner";
    const current = track.currentRoom;
    if (current?.source === "imq" && incoming !== "imq" && current.id !== id) {
      this.log.info(
        `[IMQ] ${track.nick}: ignorando ${incoming} para ${id}; estado atual ${current.id} veio do IMQ`
      );
      return false;
    }
    track.currentRoom = {
      id,
      isPrivate: Boolean(isPrivate) || id.endsWith("-1"),
      source: current?.source === "imq" ? "imq" : incoming,
      at: now(),
    };
    return true;
  }



  // ---------------- ciclo de vida do watcher ----------------

  async watch(client, rawNick) {
    const nick = safeNick(rawNick);
    if (!nick) {
      client.send({ type: "error", code: "invalid_nick", message: "Digite um nick valido." });
      return;
    }

    // Re-vigiar o mesmo nick enquanto a busca esta em andamento nao pode
    // matar o track nem reiniciar o sync. So reusa e reenvia o estado atual.
    const currentTrack = client.track;
    const currentNick = String(
      currentTrack?.nick || currentTrack?.profile?.username || ""
    ).toLowerCase();
    if (currentTrack && currentNick && currentNick === nick.toLowerCase()) {
      client.watchGen = (client.watchGen || 0) + 1;
      currentTrack.watchers.add(client);
      this.sendCurrent(client, currentTrack);
      if (!currentTrack.room && !currentTrack.rooms.size) {
        if (!this.applyCachedRoom(currentTrack)) this.startSync(currentTrack);
      }
      return;
    }

    this.unwatch(client, { silent: true });
    const gen = (client.watchGen || 0) + 1;
    client.watchGen = gen;
    client.send({ type: "status", state: "loading", message: "Conectando ao IMVU..." });

    const logged = await this.ensureLogin();
    if (client.watchGen !== gen) return;
    if (!logged) {
      client.send({
        type: "error",
        code: "login_failed",
        message: this.api.lastError || "Falha ao autenticar no IMVU.",
      });
      return;
    }

    let profile;
    try {
      profile = await this.api.resolve(nick);
    } catch (error) {
      profile = null;
      this.log.warn(`[tracker] resolve(${nick}) falhou: ${error?.message || error}`);
    }
    if (client.watchGen !== gen) return;
    if (!profile) {
      client.send({
        type: "error",
        code: "nick_not_found",
        message: `Nick "${nick}" nao encontrado no IMVU.`,
      });
      return;
    }

    let track = this.tracks.get(profile.cid);
    if (!track) {
      track = this.createTrack(profile);
      this.tracks.set(profile.cid, track);
      client.track = track;
      client.watchGen = gen;
      track.watchers.add(client);
      client.send(this.watchingMessage(track));
      this.emitStatus(track, "loading", "Procurando sala atual...");
      this.log.info(`[IMQ] ${profile.username} (${profile.cid}): assinando chat-${profile.cid}-* + presence`);
      this.imq.addTarget(profile.cid);
      this.startTimers(track);
      if (!this.applyCachedRoom(track, profile.username || nick)) {
        this.startSync(track);
      }
    } else {
      client.track = track;
      client.watchGen = gen;
      track.watchers.add(client);
      this.sendCurrent(client, track);
      // Track sem sala pode estar em rastreamento passivo/esperando o timer
      // de 120s. Um novo "Vigiar" precisa rodar a cascata agora, nao reusar
      // um estado passivo antigo. Tier 0: cache antes da cascata.
      if (!track.room && !track.rooms.size) {
        if (!this.applyCachedRoom(track)) this.startSync(track);
      }
    }
  }

  createTrack(profile) {
    return {
      cid: profile.cid,
      profile,
      nick: profile.username,
      watchers: new Set(),
      alerts: new Map(),
      // Multi-room: cada sala ativa tem seu proprio card/roster.
      // `room`/`occupants` continuam apontando para a sala primaria
      // (a mais recente) por compatibilidade com alertas e push.
      rooms: new Map(),
      room: null,
      occupants: new Map(),
      state: "loading",
      statusMsg: "Procurando sala atual...",
      // State machine: sala atual com prioridade. `source: "imq"` vence
      // qualquer fallback; so um evento deleted/left do IMQ limpa.
      currentRoom: null,
      detectedBy: "",
      locationHidden: false,
      locationHiddenAt: 0,
      gen: 0,
      lastLive: new Set(),
      liveStreaks: new Map(),
      myRoomStreak: 0,
      ownRoomPromise: null,
      backgroundDiscoveryPromise: null,
      initialSyncPromise: null,
      probeInFlight: null,
      pendingRoomLoads: new Map(),
      refreshTimers: new Map(),
      lastProbeAt: 0,
      probeTimer: null,
      refreshLoopTimer: null,
      syncPromise: null,
      syncBackoffUntil: 0,
      presenceRoom: "",
      presenceRoomAt: 0,
      lastImqRoomAt: 0,
      imqWaitPromise: null,
      imqWaitTimer: null,
      lastLeftRoom: "",
      lastLeftAt: 0,
      lastRosterRefreshAt: 0,
      friendsHintAt: 0,
      lastPublicScanAt: 0,
      publicScanCursor: 0,
      publicScanPromise: null,
      roomSetSeq: 0,
      catvu: null,
      catvuWatch: null,
      catvuRoomId: "",
      catvuHadSnapshot: false,
      catvuSnapshotAt: 0,
      catvuSnapshotLoading: false,
      pendingJoins: new Set(),
      catvuPrivateLastTry: 0,
      privateProbePromise: null,
      targetFriendsAt: 0,
      allPublicPromise: null,
      passiveAt: 0,
      lookHistoryDay: "",
      lookHistoryPromise: null,
      createdAt: now(),
    };
  }

  startTimers(track) {
    if (!track.probeTimer) {
      track.probeTimer = setInterval(() => {
        if (this.tracks.get(track.cid) !== track) return;
        // Sem sala a sondagem roda rapido (15s). Com salas, varre as filas
        // chat-<cid>-* de tempo em tempos para descobrir salas adicionais.
        if (track.rooms.size && now() - (track.lastProbeAt || 0) < MULTI_PROBE_MS) return;
        track.lastProbeAt = now();
        this.probeTick(track).catch((error) => {
          this.log.warn(`[tracker] probe(${track.cid}) falhou: ${error?.message || error}`);
        });
      }, PROBE_INTERVAL_MS);
    }
    if (!track.refreshLoopTimer) {
      track.refreshLoopTimer = setInterval(() => {
        if (this.tracks.get(track.cid) !== track) return;
        if (track.locationHidden) {
          if (now() - (track.locationHiddenAt || 0) < HIDDEN_RETRY_MS) return;
          // Janela de rechecagem: libera as fontes por um tick. Se nada
          // aparecer, rearma o estado hidden sem floodar o frontend.
          track.locationHidden = false;
          track.locationHiddenAt = now();
          this.syncCurrentRoom(track)
            .then((found) => {
              if (!found && !track.rooms.size && this.tracks.get(track.cid) === track) {
                track.locationHidden = true;
                track.locationHiddenAt = now();
              }
            })
            .catch(() => {
              if (!track.rooms.size && this.tracks.get(track.cid) === track) {
                track.locationHidden = true;
                track.locationHiddenAt = now();
              }
            });
          return;
        }
        // current_room: barato e a cada tick (deteccao de troca de sala).
        this.syncCurrentRoom(track).catch(() => {});
        if (!track.rooms.size) return;
        // Roster/metadados: menos frequente para respeitar o rate limit.
        // Em multi-room atualiza UMA sala por tick (a mais antiga) para nao
        // estourar o rate limit do IMVU; o IMQ mantem os rosters em tempo real.
        if (now() - (track.lastRosterRefreshAt || 0) < ROSTER_REFRESH_MS) return;
        track.lastRosterRefreshAt = now();
        let oldest = null;
        for (const [rid, entry] of track.rooms) {
          if (!oldest || (entry.lastRefreshedAt || 0) < (oldest.entry.lastRefreshedAt || 0)) {
            oldest = { rid, entry };
          }
        }
        if (oldest) {
          this.refreshRoomById(track, oldest.rid, { notify: false }).catch(() => {});
        }
      }, ROOM_REFRESH_MS);
    }
  }

  clearTrackTimers(track) {
    if (track.probeTimer) clearInterval(track.probeTimer);
    if (track.refreshLoopTimer) clearInterval(track.refreshLoopTimer);
    for (const pending of track.pendingRoomLoads?.values() || []) {
      if (pending?.timer) clearTimeout(pending.timer);
    }
    for (const refresh of track.refreshTimers?.values() || []) {
      if (refresh?.timer) clearTimeout(refresh.timer);
    }
    track.pendingRoomLoads?.clear();
    track.refreshTimers?.clear();
    track.probeTimer = null;
    track.refreshLoopTimer = null;
  }

  unwatch(client, { silent = false } = {}) {
    const track = client.track;
    client.track = null;
    client.watchGen = (client.watchGen || 0) + 1;
    if (!track) {
      if (!silent) client.send({ type: "stopped" });
      return;
    }
    track.watchers.delete(client);
    if (track.watchers.size === 0 && track.alerts.size === 0) {
      this.destroyTrack(track);
    }
    if (!silent) client.send({ type: "stopped" });
  }

  destroyTrack(track) {
    this.clearTrackTimers(track);
    this.stopCatvuWatch(track);
    for (const alert of [...track.alerts.values()]) {
      if (alert.timer) clearTimeout(alert.timer);
      this.alerts.delete(alert.endpoint);
    }
    track.alerts.clear();
    if (track.rooms?.size) {
      for (const rid of [...track.rooms.keys()]) this.releaseRoom(rid);
      track.rooms.clear();
    } else if (track.room) {
      this.releaseRoom(track.room.roomId);
    }
    this.imq.removeTarget(track.cid);
    this.tracks.delete(track.cid);
    this.log.info(`[tracker] parou de vigiar ${track.nick} (${track.cid})`);
  }

  stopCatvuWatch(track) {
    if (track.catvuWatch) {
      try {
        track.catvuWatch.stop();
      } catch {
        /* ignora */
      }
    }
    track.catvuWatch = null;
    track.catvuRoomId = "";
    track.catvuHadSnapshot = false;
  }

  destroy() {
    for (const track of [...this.tracks.values()]) this.destroyTrack(track);
    for (const alert of this.alerts.values()) {
      if (alert.timer) clearTimeout(alert.timer);
    }
    this.alerts.clear();
    this.imq.stop();
  }

  // ---------------- mensagens ----------------

  watchingMessage(track) {
    return {
      type: "watching",
      target: track.profile,
      nick: track.nick,
      cid: track.cid,
      at: now(),
    };
  }

  statusMessage(track, state = track.state, message = track.statusMsg) {
    return {
      type: "status",
      state,
      message,
      target: track.profile,
      nick: track.nick,
      at: now(),
    };
  }

  occupantList(track) {
    return [...track.occupants.values()];
  }

  voicePayload(
    track,
    { kind = "room", room = track?.room, occupants = null } = {}
  ) {
    const targetRoom = room || track?.room;
    if (!targetRoom) return null;
    const people = (
      Array.isArray(occupants) ? occupants : this.occupantList(track) || []
    )
      .filter((person) => String(person.cid) !== String(track.cid))
      .map((person) => person.displayName || person.username || "")
      .filter(Boolean)
      .slice(0, 3);
    const totalValue = Number(
      targetRoom.total ?? targetRoom.occupancy ?? track.occupants?.size
    );
    const total =
      Number.isFinite(totalValue) && totalValue > 0
        ? Math.trunc(totalValue)
        : people.length + 1;
    return {
      kind,
      nick:
        track.nick ||
        track.profile?.username ||
        track.profile?.displayName ||
        "",
      roomId: targetRoom.roomId || "",
      roomName: targetRoom.name || targetRoom.roomId || "",
      privacy: targetRoom.privacy || "",
      occupants: people,
      total,
    };
  }

  /** Payload de UMA sala ativa (card do frontend). */
  roomPayload(entry) {
    if (!entry?.room) return null;
    const total = entry.occupants?.size || 0;
    return {
      ...entry.room,
      type: entry.type,
      typeLabel: ROOM_TYPE_LABEL[entry.type] || "",
      is_public:
        entry.type === ROOM_TYPE.PUBLIC ||
        String(entry.room.privacy || "").toLowerCase() === "public",
      detectedBy: entry.detectedBy || "",
      lastSeenAt: entry.lastSeenAt || 0,
      occupancy: Math.max(Number(entry.room.occupancy) || 0, total),
      occupants: [...(entry.occupants?.values() || [])],
      total,
    };
  }

  /** Lista de salas ativas, mais recente primeiro. */
  roomList(track) {
    return [...track.rooms.values()]
      .sort(
        (a, b) =>
          (b.lastSeenAt || 0) - (a.lastSeenAt || 0) ||
          (b.seq || 0) - (a.seq || 0)
      )
      .map((entry) => this.roomPayload(entry))
      .filter(Boolean);
  }

  /**
   * Define a sala primaria (a mais recente). Mantem `track.room` e
   * `track.occupants` para os consumidores antigos (push, Telegram).
   */
  selectPrimary(track) {
    let best = null;
    for (const entry of track.rooms.values()) {
      if (
        !best ||
        (entry.lastSeenAt || 0) > (best.lastSeenAt || 0) ||
        ((entry.lastSeenAt || 0) === (best.lastSeenAt || 0) &&
          (entry.seq || 0) > (best.seq || 0))
      ) {
        best = entry;
      }
    }
    if (!best) {
      track.room = null;
      track.occupants = new Map();
      return null;
    }
    track.room = best.room;
    track.occupants = best.occupants;
    return best;
  }

  syncPrimaryOccupants(track, rid) {
    const entry = track.rooms.get(String(rid || ""));
    if (entry && track.room?.roomId === entry.room.roomId) {
      track.occupants = entry.occupants;
    }
  }

  roomMessage(track) {
    const rooms = this.roomList(track);
    const primaryId = String(track.room?.roomId || "");
    const room = rooms.find((item) => item.roomId === primaryId) || rooms[0] || null;
    return {
      type: "room",
      target: track.profile,
      nick: track.nick,
      // `rooms` e a lista multi-sala; `room`/`occupants` continuam sendo a
      // sala primaria para clientes antigos.
      room,
      rooms,
      is_public: room?.is_public === true,
      occupants: room?.occupants || this.occupantList(track),
      total: room?.total ?? track.occupants.size,
      detectedBy: track.detectedBy,
      voice: this.voicePayload(track),
      at: now(),
    };
  }

  sendCurrent(client, track) {
    client.send(this.watchingMessage(track));
    if (track.room) {
      client.send(this.roomMessage(track));
    }
    client.send(this.statusMessage(track));
  }

  /**
   * Tier 0: tenta responder com a ultima sala vista no cache (5 min), mas
   * confere a relation atual antes de exibir. Assim uma sala antiga nao
   * aparece como se o alvo ainda estivesse nela.
   */
  applyCachedRoom(track, nick = track.nick) {
    if (!track || track.room || track.rooms.size) return false;
    const cached = getRoomCache(nick || track.nick, ROOM_CACHE_TTL_MS);
    const rid = String(cached?.room_id || "");
    if (!cached || !/^\d+-\d+$/.test(rid)) return false;
    this.verifyCachedRoom(track, cached).catch((error) => {
      this.log.warn(`[cache] ${track.nick}: verificacao falhou: ${error?.message || error}`);
      if (!track.room && !track.rooms.size) this.startSync(track);
    });
    return true;
  }

  async verifyCachedRoom(track, cached) {
    if (!track || !this.isActive(track, track.gen)) return false;
    const cachedRid = String(cached.room_id || "");
    const myRoomId = `${track.cid}-1`;

    // O cache e sempre um item de catalogo ("ultima sala vista"), nunca a
    // sala ativa por si so. A sala ativa so entra por relation/IMQ/scan.
    this.broadcastCachedLastSeen(track, cached);

    let relation = "";
    try {
      relation = await this.api.currentRoom(track.cid, 0);
    } catch {
      relation = "";
    }
    if (!this.isActive(track, track.gen)) return false;
    if (track.room || track.rooms.size) return true;

    if (relation && relation !== myRoomId) {
      this.log.info(
        `[cache] ${track.nick}: relation atual ${relation}; usando sala atual (cache ${cachedRid})`
      );
      this.setRoom(track, relation, { via: "user_relation", gen: track.gen }).catch((error) => {
        this.log.warn(`[cache] ${track.nick}: setRoom(relation) falhou: ${error?.message || error}`);
        this.startSync(track);
      });
      return true;
    }

    // Sem relation confiavel: continua a busca normal. O cache fica no
    // catalogo e NAO aparece como sala ativa/ocupantes.
    this.log.info(`[cache] ${track.nick}: relation vazia/My Room; continuando busca`);
    this.startSync(track);
    return false;
  }

  broadcastCachedLastSeen(track, cached) {
    const rid = String(cached?.room_id || "");
    if (!/^\d+-\d+$/.test(rid)) return;
    const name = String(cached.room_name || `Sala ${rid}`).slice(0, 120);
    const rawSeen = String(cached.last_seen || "");
    const seenMs = rawSeen
      ? Date.parse(rawSeen.includes("T") ? rawSeen : `${rawSeen.replace(" ", "T")}Z`)
      : NaN;
    this.broadcast(track, {
      type: "last_seen",
      target: track.profile,
      nick: track.nick,
      room: {
        roomId: rid,
        name,
        privacy: "public",
        privacyLabel: "Pública",
        is_public: true,
        source: "cache",
        directLink: `imvu://room/${rid}`,
        webLink: `https://www.imvu.com/next/chat/room-${rid}/`,
      },
      lastSeen: cached.last_seen || "",
      seenAt: Number.isFinite(seenMs) ? seenMs : null,
      at: now(),
    });
  }

  emitStatus(track, state, message) {
    track.state = state;
    track.statusMsg = message;
    this.broadcast(track, this.statusMessage(track, state, message));
  }

  broadcast(track, message) {
    for (const client of track.watchers) {
      client.send(message);
    }
  }

  /**
   * A sala pode nao aparecer em uma leitura especifica (privacidade ou cache),
   * mas o watch NAO para. O IMQ continua assinado e as fontes de fallback
   * seguem tentando; o frontend apenas mostra "procurando sala".
   */
  markLocationHidden(track, reason = "sala nao exposta nesta leitura", message = "") {
    if (track.rooms.size) return;
    const statusMsg = "Rastreamento passivo ativo";
    track.state = "loading";
    track.statusMsg = statusMsg;
    this.broadcast(track, this.statusMessage(track, "loading", statusMsg));

    // O frontend troca o card vazio pelo card de monitoramento. Throttle
    // para a varredura em background nao floodar o mesmo aviso.
    if (!track.passiveAt || now() - track.passiveAt > 30_000) {
      track.passiveAt = now();
      this.broadcast(track, {
        type: "passive_tracking",
        target: track.profile,
        nick: track.nick,
        message:
          String(message || "").trim() ||
          "Alvo com localizacao oculta. Ativando rastreamento passivo. O Radar vai avisar na hora em que ele se mover.",
        at: now(),
      });
    }
    this.log.info(
      `[tracker] ${track.nick} (${track.cid}): ${reason}; rastreamento passivo (IMQ ativo)`
    );
  }

  // ---------------- sync inicial ----------------

  startSync(track) {
    if (track.initialSyncPromise) return track.initialSyncPromise;
    const gen = track.gen + 1;
    track.gen = gen;
    this.emitStatus(track, "loading", "Procurando sala atual...");
    const promise = this.initialSync(track, gen)
      .catch((error) => {
        if (!this.isActive(track, gen)) return;
        this.log.warn(`[tracker] sync(${track.nick}) falhou: ${error?.message || error}`);
        this.emitStatus(track, "offline", "Nao foi possivel ler a sala agora. Monitorando...");
      })
      .finally(() => {
        if (track.initialSyncPromise === promise) track.initialSyncPromise = null;
      });
    track.initialSyncPromise = promise;
    return promise;
  }

  async initialSync(track, gen) {
    const active = () => this.isActive(track, gen);

    // Indice em background: um SELECT no SQLite resolve o nick antes de
    // gastar a varredura completa. O roster confirma que ele ainda esta la.
    const indexed = lookupRoomIndex(track.nick);
    if (indexed?.roomId) {
      const people = await this.api.roster(indexed.roomId, 0).catch(() => []);
      if (!active()) return;
      if (people.some((person) => person.cid === track.cid)) {
        await this.setRoom(track, indexed.roomId, {
          seed: people,
          via: "room_index",
          hint: { roomId: indexed.roomId, privacy: "public", isPrivate: false },
          gen,
        });
        this.scheduleBackgroundDiscovery(track, gen);
        return;
      }
      this.log.info(
        `[room-index] ${track.nick}: indice ${indexed.roomId} desatualizado; seguindo busca`
      );
    }

    // 0) FAST-PATH: o IMQ ja foi assinado no watch (chat-<cid>-* +
    // presence-<cid>). Damos uma janela curta para ele entregar a sala.
    track.imqWatchStartedAt = now();
    this.emitStatus(track, "loading", "Ouvindo IMQ em tempo real...");
    this.log.info(
      `[IMQ] ${track.nick} (${track.cid}): aguardando evento de sala (${IMQ_GRACE_MS / 1000}s)`
    );

    const imqWaiting = this.waitForImqRoom(track, IMQ_GRACE_MS);
    // Sonda barata em paralelo: current_room e 1 request e resolve o caso
    // comum sem esperar os 10s nem tocar na varredura publica.
    const relationPromise = this.api.currentRoom(track.cid, 0).catch(() => "");
    // Tier 2 em paralelo com o Tier 1: o /find do catvu pode levar ~20s,
    // mas devolve sala publica/privada sem evento/current_room. O fast-path
    // ainda vence se current_room/IMQ responderem antes.
    const catvuProbe = this.discoverViaCatvu(track, { gen, force: true });
    // Em paralelo: amigos do alvo costumam expor a sala publica que o
    // current_room do alvo esconde (ex.: evento em sala de um amigo).
    const friendProbe = this.checkTargetFriendsRooms(track, gen).catch(() => false);

    const first = await Promise.race([
      imqWaiting.then((found) => ({ fromImq: true, found })),
      relationPromise.then((rid) => ({ fromImq: false, rid })),
    ]);
    if (!active()) return;

    if (first.fromImq && first.found) {
      const elapsed = now() - (track.imqWatchStartedAt || track.createdAt || now());
      this.log.info(
        `[IMQ] ${track.nick}: sala ${track.room?.roomId || ""} detectada em ${elapsed}ms; varredura publica cancelada`
      );
      this.scheduleBackgroundDiscovery(track, gen);
      return;
    }

    if (!first.fromImq && first.rid && first.rid !== `${track.cid}-1`) {
      this.log.info(
        `[IMQ] ${track.nick}: IMQ silencioso; current_room respondeu ${first.rid} em ${
          now() - (track.imqWatchStartedAt || now())
        }ms`
      );
      await this.setRoom(track, first.rid, { via: "user_relation", gen });
      this.scheduleBackgroundDiscovery(track, gen);
      return;
    }

    if (!first.fromImq) {
      // Relation vazia ou presa na My Room: o IMQ ainda tem o resto da janela.
      if (await imqWaiting) {
        if (!active()) return;
        const elapsed = now() - (track.imqWatchStartedAt || track.createdAt || now());
        this.log.info(
          `[IMQ] ${track.nick}: sala ${track.room?.roomId || ""} detectada em ${elapsed}ms; varredura publica cancelada`
        );
        this.scheduleBackgroundDiscovery(track, gen);
        return;
      }
    }
    if (!active()) return;

    // Tier 2 em paralelo: catvu (pode levar dezenas de segundos), amigos do
    // alvo e varredura publica (comeca em 2s). O primeiro que achar vence.
    this.emitStatus(track, "loading", "Cruzando catvu, amigos e salas públicas...");
    const publicScanProbe = (async () => {
      await sleep(1_500);
      if (!this.isActive(track, gen) || track.rooms.size) return Boolean(track.rooms.size);
      const fast = this.scanPublicRooms(track, { force: true }).catch(() => false);
      const full = this.scanAllPublicRooms(track, gen).catch(() => false);
      return Promise.any([
        fast.then((ok) => (ok ? true : Promise.reject(new Error("candidatas sem sala")))),
        full.then((ok) => (ok ? true : Promise.reject(new Error("completa sem sala")))),
      ]).catch(() => false);
    })().catch(() => false);
    const foundBy = await Promise.any([
      catvuProbe.then((ok) => (ok ? "catvu" : Promise.reject(new Error("catvu sem sala")))),
      friendProbe.then((ok) => (ok ? "amigos" : Promise.reject(new Error("amigos sem sala")))),
      publicScanProbe.then((ok) => (ok ? "publica" : Promise.reject(new Error("publica sem sala")))),
    ]).catch(() => "");
    if (!active()) return;
    if (foundBy || track.rooms.size) {
      if (foundBy) {
        this.log.info(`[tracker] ${track.nick}: sala achada na busca paralela (${foundBy})`);
      }
      this.scheduleBackgroundDiscovery(track, gen);
      return;
    }

    // Plano C: grafo social dos amigos online. Último recurso antes da
    // armadilha IMQ; tem deadline rígido para não prender o frontend.
    this.emitStatus(
      track,
      "loading",
      "Vasculhando a rede de amigos (isso pode levar alguns segundos)..."
    );
    if (await this.searchSocialGraph(track, gen)) {
      this.scheduleBackgroundDiscovery(track, gen);
      return;
    }
    if (!active()) return;

    const publicMiss = "Localização oculta. Armadilha IMQ ativada.";
    this.emitStatus(track, "loading", publicMiss);
    this.markLocationHidden(track, "grafo social sem sala", publicMiss);
  }

  /**
   * Espera ate `timeoutMs` por uma sala vinda do IMQ (track.rooms preenchido).
   * Resolve true assim que o fast-path publica a primeira sala.
   */
  waitForImqRoom(track, timeoutMs) {
    if (track.rooms.size) return Promise.resolve(true);
    if (track.imqWaitPromise) return track.imqWaitPromise;
    const started = now();
    track.imqWaitPromise = new Promise((resolve) => {
      track.imqWaitTimer = setInterval(() => {
        if (this.tracks.get(track.cid) !== track) {
          clearInterval(track.imqWaitTimer);
          track.imqWaitTimer = null;
          resolve(false);
          return;
        }
        if (track.rooms.size) {
          clearInterval(track.imqWaitTimer);
          track.imqWaitTimer = null;
          resolve(true);
          return;
        }
        if (now() - started >= timeoutMs) {
          clearInterval(track.imqWaitTimer);
          track.imqWaitTimer = null;
          resolve(false);
        }
      }, 150);
    }).finally(() => {
      track.imqWaitPromise = null;
    });
    return track.imqWaitPromise;
  }

  /**
   * Usa o resultado do catvu para cravar a sala. Se o roster do IMVU
   * confirmar o cid, melhor; se nao, confia no find (ele devolve a sala
   * atual mesmo para alvo parado/sala privada).
   *
   * `allowOverride` e usado apenas pelo descobridor privado: uma relation
   * presa na My Room nao pode impedir que a sala privada real seja exibida.
   */
  async applyCatvuResult(track, result, gen, { allowOverride = false } = {}) {
    if (!result?.rooms?.length) return false;
    if (!this.isActive(track, gen)) return false;
    if (track.room && !allowOverride) return false;
    track.catvu = result;

    const rooms = [...result.rooms];
    const rank = (room) => {
      let score = 0;
      if (room.isPrivate && result.hasOccupiedPrivateRoom) score += 100;
      if (room.source === "find_locations") score += 60;
      if (room.source === "imq_enum") score += 50;
      if (room.isPrivate) score += 30;
      return score;
    };
    rooms.sort((a, b) => rank(b) - rank(a));

    for (const candidate of rooms.slice(0, 4)) {
      if (!this.isActive(track, gen)) return false;
      if (track.room && !allowOverride) break;
      const people = await this.api.roster(candidate.roomId, 0).catch(() => []);
      if (!this.isActive(track, gen)) return false;
      if (track.room && !allowOverride) return Boolean(track.room);

      if (people.some((person) => person.cid === track.cid)) {
        await this.setRoom(track, candidate.roomId, {
          seed: people,
          via: candidate.isPrivate ? "catvu_private" : "catvu",
          hint: candidate,
          gen,
        });
        return true;
      }

      const trusted =
        rooms.length === 1 ||
        candidate.source === "find_locations" ||
        (candidate.isPrivate && result.hasOccupiedPrivateRoom);
      if (trusted) {
        await this.setRoom(track, candidate.roomId, {
          seed: people,
          via: candidate.isPrivate ? "catvu_private" : "catvu",
          hint: candidate,
          gen,
        });
        return true;
      }
    }
    return false;
  }

  /**
   * Tier 2: busca ativa no catvu. O /find pode devolver sala publica ou
   * privada mesmo quando a relation/IMQ nao expoem a sala atual.
   * Roda no inicio do watch e e reutilizada pelo probeTick.
   */
  async discoverViaCatvu(track, { gen = track.gen, force = false } = {}) {
    if (!this.isActive(track, gen)) return false;
    if (track.privateProbePromise) return track.privateProbePromise;
    if (!force && now() - (track.catvuPrivateLastTry || 0) < CATVU_PRIVATE_RETRY_MS) {
      return false;
    }
    track.catvuPrivateLastTry = now();

    track.privateProbePromise = (async () => {
      const result = await catvuFind(track.nick, {
        timeout: CATVU_TIMEOUT_MS,
        force: true,
      }).catch((error) => {
        this.log.warn(`[catvu] busca de ${track.nick} falhou: ${error?.message || error}`);
        return null;
      });
      if (!result || !this.isActive(track, gen)) return false;

      const rooms = result.rooms;
      if (!rooms.length) {
        this.log.info(`[catvu] ${track.nick}: nenhuma sala no find`);
        return false;
      }

      // Nao troca uma sala publica/privada sadia por um resultado antigo.
      // A excecao e a My Room stale (relation costuma ficar presa nela).
      const current = track.room;
      if (current && current.roomId !== `${track.cid}-1` && current.privacy !== "private") {
        this.log.info(
          `[catvu] ${track.nick}: ja esta em ${current.roomId}; mantendo a sala atual`
        );
        return false;
      }

      this.log.info(
        `[catvu] ${track.nick}: sala encontrada ${rooms.map((room) => room.roomId).join(", ")}`
      );
      return this.applyCatvuResult(track, result, gen, {
        allowOverride: Boolean(current),
      });
    })()
      .catch((error) => {
        this.log.warn(
          `[catvu] descoberta de ${track.nick} falhou: ${error?.message || error}`
        );
        return false;
      })
      .finally(() => {
        if (track.privateProbePromise) track.privateProbePromise = null;
      });

    return track.privateProbePromise;
  }

  // ---------------- probe ----------------

  /**
   * A lista `friends` do IMVU devolve as salas dos amigos. Para sala privada
   * de terceiro o roster HTTP vem 403, entao confiamos na lista quando o
   * bot tem um unico amigo — e esse amigo e o alvo (fallback do Tracker.kt).
   */
  async checkFriendsRoom(track) {
    if (track.locationHidden) return false;
    if (now() - (track.friendsHintAt || 0) < FRIENDS_HINT_MS) return false;
    track.friendsHintAt = now();

    const hints = await this.api.friendsRoomHints().catch(() => []);
    if (!hints.length || this.tracks.get(track.cid) !== track) return false;

    // 1) Sala publica: roster confirma o alvo.
    for (const hint of hints) {
      const people = await this.api.roster(hint.rid, 2_000).catch(() => []);
      if (this.tracks.get(track.cid) !== track) return false;
      if (people.some((person) => person.cid === track.cid)) {
        if (track.room?.roomId !== hint.rid) {
          this.setRoom(track, hint.rid, {
            seed: people,
            via: "friends",
            hint,
            gen: track.gen,
          }).catch((error) => {
            this.log.warn(`[tracker] friends setRoom(${hint.rid}) falhou: ${error?.message || error}`);
          });
        }
        return true;
      }
    }

    // 2) Sala privada: roster 403. Unico amigo + unica sala = sala do alvo.
    if (hints.length === 1) {
      const friends = await this.api.friendCids().catch(() => new Set());
      if (this.tracks.get(track.cid) !== track) return false;
      if (friends.size === 1 && friends.has(String(track.cid))) {
        const hint = hints[0];
        if (track.room?.roomId !== hint.rid) {
          this.setRoom(track, hint.rid, {
            via: "friends_private",
            hint,
            gen: track.gen,
          }).catch((error) => {
            this.log.warn(`[tracker] friends_private setRoom(${hint.rid}) falhou: ${error?.message || error}`);
          });
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Tier 3: cross-search dos amigos do alvo. Pega os cids dos amigos e
   * consulta a sala atual de cada um; se a sala for publica/acessivel e o
   * roster confirmar o alvo, crava a sala. My Room/privada restrita fica
   * para o rastreamento passivo.
   */
  async checkTargetFriendsRooms(track, gen = track.gen) {
    if (!this.isActive(track, gen) || track.rooms.size || track.locationHidden) return false;
    if (now() - (track.targetFriendsAt || 0) < TARGET_FRIENDS_RETRY_MS) return false;
    track.targetFriendsAt = now();

    const friends = await this.api
      .friendCidsOf(track.cid, { limit: TARGET_FRIENDS_LIMIT })
      .catch(() => new Set());
    if (!this.isActive(track, gen) || !friends.size) return false;

    const ids = [...friends].slice(0, TARGET_FRIENDS_LIMIT);
    const seenRooms = new Set();
    const deadline = now() + TARGET_FRIENDS_DEADLINE_MS;
    let index = 0;
    let found = false;

    const workers = Array.from(
      { length: Math.min(TARGET_FRIENDS_CONCURRENCY, ids.length || 1) },
      async () => {
        while (!found && now() < deadline) {
          if (!this.isActive(track, gen)) return;
          const friendCid = ids[index++];
          if (!friendCid) return;
          const rid = await this.api.currentRoom(friendCid, 0).catch(() => "");
          if (!this.isActive(track, gen) || !rid) return;
          if (rid === `${track.cid}-1` || seenRooms.has(rid) || track.rooms.has(rid)) continue;
          seenRooms.add(rid);

          const info = await this.api.roomInfo(rid).catch(() => null);
          if (!this.isActive(track, gen)) return;
          if (!info || info.privacy === "private" || info.restricted) continue;

          const people = await this.api.roster(rid, 0).catch(() => []);
          if (!this.isActive(track, gen)) return;
          if (!people.some((person) => person.cid === track.cid)) continue;

          found = true;
          await this.setRoom(track, rid, {
            seed: people,
            via: "target_friends",
            hint: { ...info, roomId: rid },
            gen,
          });
          return;
        }
      }
    );
    await Promise.all(workers);
    return found;
  }

  /**
   * Plano C: grafo social dos amigos online. Roda apenas depois que os
   * Tiers 1-3 (e a varredura existente) falharam. Hard timeout de 8s.
   */
  async searchSocialGraph(track, gen = track.gen) {
    if (!this.isActive(track, gen) || track.rooms.size || track.locationHidden) {
      return false;
    }
    if (track.socialGraphPromise) return track.socialGraphPromise;

    track.socialGraphPromise = (async () => {
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), SOCIAL_GRAPH_TIMEOUT_MS);
        timer.unref?.();
      });

      const result = await Promise.race([
        buscarPorGrafoSocial(track.cid, {
          api: this.api,
          log: this.log,
          deadlineMs: SOCIAL_GRAPH_DEADLINE_MS,
        }),
        timeout,
      ])
        .catch((error) => {
          this.log.warn(
            `[social-graph] ${track.nick} abortado: ${error?.message || error}`
          );
          return null;
        })
        .finally(() => {
          if (timer) clearTimeout(timer);
        });

      if (!this.isActive(track, gen) || !result?.room?.roomId) return false;
      if (track.rooms.size) return true;

      const via = String(
        result.room.source || result.source || "social_graph"
      );
      await this.setRoom(track, result.room.roomId, {
        seed: result.occupants,
        via,
        hint: {
          ...result.room,
          roomId: result.room.roomId,
          source: via,
        },
        gen,
      });
      this.log.info(
        `[social-graph] ${track.nick}: alvo encontrado na sala ${result.room.roomId} via ${via} (${
          result.viaFriend?.username || result.viaFriend?.cid || "?"
        })`
      );
      return true;
    })().finally(() => {
      track.socialGraphPromise = null;
    });

    return track.socialGraphPromise;
  }

  /**
   * Tier 4: varredura da lista COMPLETA de salas publicas.
   * Paginação de 100 em 100 no explore/rooms, 15 rosters simultâneos e
   * timeout de 15s. Salas com occupancy < 2 são ignoradas. A lista é
   * invertida porque o explore vem ordenado por ocupação.
   */
  async scanAllPublicRooms(track, gen = track.gen) {
    if (!this.isActive(track, gen) || track.rooms.size || track.locationHidden) return false;
    if (track.allPublicPromise) return track.allPublicPromise;

    track.allPublicPromise = (async () => {
      const deadline = now() + FULL_PUBLIC_TIMEOUT_MS;
      const allRooms = await this.api
        .allPublicRooms({ pageSize: 100, concurrency: 10, ttl: 120_000 })
        .catch(() => []);
      const rooms = allRooms.filter((room) => Number(room.occupancy) >= 1);
      if (!this.isActive(track, gen) || !rooms.length) return false;

      // Do fim para o começo: baixa ocupação/eventos recentes primeiro.
      const ordered = [...rooms].reverse();
      let index = 0;
      let found = false;

      const workers = Array.from(
        { length: Math.min(FULL_PUBLIC_CONCURRENCY, ordered.length) },
        async () => {
          while (!found && now() < deadline) {
            if (!this.isActive(track, gen) || track.rooms.size) return;
            const i = index++;
            if (i >= ordered.length) return;
            const candidate = ordered[i];
            const rid = String(candidate?.rid || "");
            if (!/^\d+-\d+$/.test(rid) || track.rooms.has(rid)) continue;

            const people = await this.api.roster(rid, 1_200).catch(() => []);
            if (!this.isActive(track, gen)) return;
            if (found || !people.some((person) => person.cid === track.cid)) continue;

            found = true;
            await this.setRoom(track, rid, {
              seed: people,
              via: "public_full",
              hint: {
                roomId: rid,
                name: candidate.name || "",
                privacy: "public",
                isPrivate: false,
                occupancy: candidate.occupancy,
                capacity: candidate.capacity,
                render: candidate.render || "",
                cover: candidate.image || "",
              },
              gen,
            });
            return;
          }
        }
      );
      await Promise.all(workers);
      if (found) {
        this.log.info(`[tracker] ${track.nick}: encontrado na varredura completa de ${rooms.length} publicas`);
      }
      return found;
    })()
      .catch((error) => {
        this.log.warn(`[tracker] varredura completa de ${track.nick} falhou: ${error?.message || error}`);
        return false;
      })
      .finally(() => {
        track.allPublicPromise = null;
      });

    return track.allPublicPromise;
  }

  /**
   * Descobre salas PROPRIAS do alvo (My Room / privadas) pelas filas de chat
   * dele no IMQ: chat-<cid>-N viva em dois probes seguidos. O REST dessas
   * salas costuma ser 403, entao a fila e a unica prova disponivel.
   */
  async discoverOwnRooms(track, gen = track.gen) {
    if (this.tracks.get(track.cid) !== track) return false;
    if (track.ownRoomPromise) return track.ownRoomPromise;
    track.ownRoomPromise = (async () => {
      const first = await this.imq.probeQueues(track.cid, PROBE_TIMEOUT_MS);
      if (!this.isActive(track, gen)) return false;
      const own = first.filter(
        (rid) => rid.startsWith(`${track.cid}-`) && !track.rooms.has(rid)
      );
      if (!own.length) return false;

      // Confirma que a fila continua viva alguns segundos depois; evita
      // adicionar uma sala antiga que so apareceu uma vez.
      await sleep(5_000);
      if (!this.isActive(track, gen)) return false;
      const second = await this.imq.probeQueues(track.cid, PROBE_TIMEOUT_MS);
      if (!this.isActive(track, gen)) return false;

      const persistent = own.filter((rid) => second.includes(rid) && !track.rooms.has(rid));
      let added = 0;
      for (const rid of persistent) {
        const people = await this.api.roster(rid, 1_500).catch(() => []);
        if (!this.isActive(track, gen)) return added > 0;
        const seed = people.some((person) => person.cid === track.cid) ? people : null;
        await this.setRoom(track, rid, {
          seed,
          via: "imq_own_room",
          hint: { isPrivate: rid !== `${track.cid}-1`, privacy: "private" },
          gen: track.gen,
        });
        added += 1;
      }
      return added > 0;
    })()
      .catch(() => false)
      .finally(() => {
        track.ownRoomPromise = null;
      });
    return track.ownRoomPromise;
  }

  /**
   * Depois do primeiro card, continua a busca em background para cobrir o
   * resto: salas proprias (My Room/privadas) e varredura publica profunda
   * (se ela ainda nao rodou).
   */
  scheduleBackgroundDiscovery(track, gen) {
    if (this.tracks.get(track.cid) !== track) return null;
    if (track.backgroundDiscoveryPromise) return track.backgroundDiscoveryPromise;
    track.backgroundDiscoveryPromise = (async () => {
      await sleep(400);
      if (!this.isActive(track, gen)) return;
      const tasks = [this.discoverOwnRooms(track, gen)];
      // Se o IMQ (ou qualquer fonte) ja achou sala, a varredura publica fica
      // cancelada. Ela so roda quando ainda nao ha nenhuma sala — fallback real.
      if (!track.rooms.size) tasks.push(this.scanAllPublicRooms(track, gen));
      await Promise.allSettled(tasks);
    })()
      .catch(() => {})
      .finally(() => {
        track.backgroundDiscoveryPromise = null;
      });
    return track.backgroundDiscoveryPromise;
  }

  async acquirePublicScanSlot() {
    if (this.publicScanActive < PUBLIC_SCAN_TRACKS) {
      this.publicScanActive += 1;
      return;
    }
    await new Promise((resolve) => this.publicScanWaiters.push(resolve));
    this.publicScanActive += 1;
  }

  releasePublicScanSlot() {
    this.publicScanActive = Math.max(0, this.publicScanActive - 1);
    const next = this.publicScanWaiters.shift();
    if (next) next();
  }

  /**
   * Varredura ativa do diretorio de salas publicas de chat (paginado de 25
   * em 25, ate PUBLIC_SCAN_LIMIT) + listas personalizadas. Confirma pelo
   * roster e adiciona cada sala onde o alvo esta.
   *
   * force=true (watch inicial): varre o diretorio inteiro e retorna assim
   * que a primeira sala e achada (o resto continua em background).
   * force=false (loop): varre um lote rotativo a cada PUBLIC_SCAN_MS para
   * cobrir o diretorio sem estourar rate limit.
   */
  async scanPublicRooms(track, { force = false } = {}) {
    if (this.tracks.get(track.cid) !== track) return false;
    if (track.locationHidden) return false;
    // Fast-path ja achou sala: nao gasta recurso varrendo o diretorio.
    if (track.rooms.size) {
      this.log.info(`[IMQ] varredura ignorada: sala de ${track.nick} ja detectada`);
      return true;
    }
    if (track.publicScanPromise) return track.publicScanPromise;
    if (!force && now() - (track.lastPublicScanAt || 0) < PUBLIC_SCAN_MS) return false;
    track.lastPublicScanAt = now();

    let earlyResolve = null;
    const early = new Promise((resolve) => {
      earlyResolve = resolve;
    });

    const full = (async () => {
      await this.acquirePublicScanSlot();
      let progressTimer = null;
      try {
        const candidates = await this.api
          .publicRoomCandidates({ limit: PUBLIC_SCAN_LIMIT })
          .catch(() => []);
        if (this.tracks.get(track.cid) !== track) return false;
        if (track.rooms.size) {
          this.log.info(`[IMQ] varredura cancelada: sala de ${track.nick} ja detectada`);
          return true;
        }
        if (!candidates.length) return false;

        let window = candidates;
        if (!force) {
          const batchSize = Math.min(PUBLIC_SCAN_BATCH, candidates.length);
          const start = (track.publicScanCursor || 0) % candidates.length;
          window = [];
          for (let i = 0; i < batchSize; i += 1) {
            window.push(candidates[(start + i) % candidates.length]);
          }
          track.publicScanCursor = (start + batchSize) % candidates.length;
        } else {
          track.publicScanCursor = 0;
        }

        const deadline = now() + PUBLIC_SCAN_DEADLINE_MS;
        const showProgress = force || track.rooms.size === 0;
        let found = false;
        let cancelled = false;
        let scanned = 0;
        let index = 0;
        let lastProgressAt = now();

        if (showProgress) {
          this.emitStatus(track, "loading", `Varrendo ${window.length} salas públicas...`);
        }

        progressTimer = setInterval(() => {
          if (!showProgress || found || this.tracks.get(track.cid) !== track) return;
          if (now() - lastProgressAt < 7_500) return;
          lastProgressAt = now();
          this.emitStatus(track, "loading", `Varrendo salas públicas (${scanned}/${window.length})...`);
        }, 2_500);

        await Promise.all(
          Array.from({ length: Math.min(PUBLIC_SCAN_CONCURRENCY, window.length) }, async () => {
            while (true) {
              if (this.tracks.get(track.cid) !== track) return;
              if (track.rooms.size) {
                if (!cancelled) {
                  cancelled = true;
                  this.log.info(`[IMQ] varredura cancelada: sala de ${track.nick} ja detectada`);
                }
                return;
              }
              if (now() > deadline) return;
              const i = index++;
              if (i >= window.length) return;
              const candidate = window[i];
              const rid = String(candidate?.rid || "");
              if (!/^\d+-\d+$/.test(rid)) {
                scanned += 1;
                continue;
              }
              let people = await this.api.roster(rid, 2_000).catch(() => []);
              if (this.api.lastStatus === 429) {
                await sleep(2_500);
                people = await this.api.roster(rid, 0).catch(() => []);
              }
              scanned += 1;
              if (this.tracks.get(track.cid) !== track) return;
              if (!people.some((person) => person.cid === track.cid)) continue;
              const applied = await this.setRoom(track, rid, {
                seed: people,
                via: "public_scan",
                hint: {
                  roomId: rid,
                  name: candidate.name || "",
                  privacy: candidate.privacy || "public",
                  isPrivate: false,
                  occupancy: candidate.occupancy,
                  capacity: candidate.capacity,
                  render: candidate.render || "",
                  cover: candidate.image || "",
                },
                gen: track.gen,
              });
              if (!applied) continue;
              if (!found) {
                found = true;
                earlyResolve?.(true);
              }
            }
          })
        );
        if (found) {
          this.log.info(
            `[tracker] ${track.nick}: encontrado em sala publica via varredura (${scanned}/${window.length})`
          );
        }
        return found;
      } finally {
        if (progressTimer) clearInterval(progressTimer);
        this.releasePublicScanSlot();
      }
    })()
      .catch((error) => {
        this.log.warn(`[tracker] varredura publica de ${track.nick} falhou: ${error?.message || error}`);
        return false;
      })
      .finally(() => {
        if (track.publicScanPromise === full) track.publicScanPromise = null;
      });

    track.publicScanPromise = full;
    const winner = await Promise.race([full, early]);
    return Boolean(winner);
  }

  async syncCurrentRoom(track) {
    if (this.tracks.get(track.cid) !== track) return false;
    // Localizacao oculta: nao insiste em current_room/friends/catvu.
    if (track.locationHidden) return false;
    if (track.syncPromise) return track.syncPromise;

    track.syncPromise = (async () => {
      if (track.syncBackoffUntil && now() < track.syncBackoffUntil) return false;

      // 1) current_room: uma request barata. O IMQ entrega o tempo real;
      // isso so corrige uma eventual dessincronizacao (no maximo 1x/2min).
      const rid = await this.api.currentRoom(track.cid, 0).catch(() => "");
      if (this.tracks.get(track.cid) !== track) return false;

      if (!rid) {
        if (this.api.lastStatus === 429) {
          track.syncBackoffUntil = now() + RATE_LIMIT_BACKOFF_MS;
          this.log.warn(`[tracker] rate limit no current_room de ${track.nick}; pausando ${Math.round(RATE_LIMIT_BACKOFF_MS / 1000)}s`);
          return false;
        }
        track.syncBackoffUntil = 0;
      } else {
        track.syncBackoffUntil = 0;
        const existing = track.rooms.get(rid);
        if (existing) {
          // current_room aponta para uma sala ja ativa: so reafirma o frescor.
          existing.lastSeenAt = now();
          this.selectPrimary(track);
          return true;
        }

        // My Room na relation costuma ficar "presa" enquanto o alvo esta em
        // sala de terceiro. A presenca fresca do IMQ vence essa leitura.
        const relationMyRoom = rid === `${track.cid}-1`;
        if (relationMyRoom) {
          const presenceFresh = Boolean(
            track.presenceRoom &&
              track.presenceRoom !== rid &&
              now() - (track.presenceRoomAt || 0) < PRESENCE_TRUST_MS
          );
          if (presenceFresh) return false;
        }

        // Nao reabre a sala que o alvo acabou de sair (evento left do IMQ).
        if (rid === track.lastLeftRoom && now() - (track.lastLeftAt || 0) < LEFT_ROOM_GRACE_MS) {
          return false;
        }

        // Relation em sala normal confirma a leitura: descarta presenca antiga
        // para ela nao bloquear uma futura volta do alvo para a My Room.
        if (!relationMyRoom) {
          track.presenceRoom = "";
          track.presenceRoomAt = 0;
        }

        // setRoom publica a sala de forma sincrona (antes do primeiro await).
        this.setRoom(track, rid, { via: "user_relation", gen: track.gen }).catch((error) => {
          this.log.warn(`[tracker] setRoom(${rid}) falhou: ${error?.message || error}`);
        });
        return true;
      }

      // 2) Lista de amigos do bot: fonte oficial denormalizada.
      if (await this.checkFriendsRoom(track)) return true;
      if (this.tracks.get(track.cid) !== track) return false;

      // 3) Varredura publica: so sem nenhuma sala e respeitando o throttle
      // de PUBLIC_SCAN_MS (2 minutos).
      if (!track.rooms.size && (await this.scanAllPublicRooms(track, track.gen))) return true;
      return false;
    })()
      .catch(() => false)
      .finally(() => {
        track.syncPromise = null;
      });

    return track.syncPromise;
  }

  async probeTick(track) {
    if (this.tracks.get(track.cid) !== track) return;
    if (track.probeInFlight) return track.probeInFlight;
    track.probeInFlight = (async () => {
      // Primeiro tenta a relation current_room do IMVU (uma request barata).
      // My Room presa na relation nao confirma presenca: deixa o IMQ/catvu
      // decidirem, senao a sala privada real nunca seria descoberta.
      if (!track.rooms.size && !track.locationHidden) {
        const relationRoom = await this.api.currentRoom(track.cid, 0).catch(() => "");
        if (this.tracks.get(track.cid) !== track) return;
        if (relationRoom && relationRoom !== `${track.cid}-1`) {
          await this.setRoom(track, relationRoom, { via: "user_relation", gen: track.gen });
          return;
        }
      }

      // Rechecagem do catvu: se o alvo esta parado numa sala privada que o
      // IMQ nao cobriu, o find devolve o roomId exato. Roda tambem quando a
      // unica sala ativa e a My Room stale.
      const canDiscoverPrivate =
        !track.locationHidden &&
        (!track.room || track.room.roomId === `${track.cid}-1` || track.room.privacy === "private");
      if (canDiscoverPrivate) {
        // Nao bloqueia o probe do IMQ: o /find pode levar 17-45s e o
        // resultado entra sozinho via setRoom quando chegar.
        this.discoverViaCatvu(track, { gen: track.gen }).catch(() => {});
      }
      if (!track.rooms.size && !track.locationHidden) {
        this.checkTargetFriendsRooms(track, track.gen).catch(() => {});
      }

      // Varre as filas chat-<cid>-* mesmo com salas ativas: e assim que
      // salas adicionais (multi-room) entram na lista.
      const live = await this.imq.probeQueues(track.cid, PROBE_TIMEOUT_MS);
      if (this.tracks.get(track.cid) !== track) return;
      await this.evaluateLive(track, live);
    })()
      .catch((error) => {
        this.log.warn(`[tracker] probe(${track.nick}) erro: ${error?.message || error}`);
      })
      .finally(() => {
        track.probeInFlight = null;
      });
    return track.probeInFlight;
  }

  async evaluateLive(track, live) {
    const own = [...new Set(live)].filter((rid) => rid.startsWith(track.cid + "-"));
    if (!own.length) {
      track.lastLive = new Set();
      track.myRoomStreak = 0;
      return;
    }

    const missing = own.filter((rid) => !track.rooms.has(rid));

    // 1) Confirma pelo roster TODAS as salas vivas onde o alvo aparece.
    //    Sem filtro de privacy: sala publica entra igual a privada.
    let added = 0;
    for (const rid of missing.slice(0, 8)) {
      if (this.tracks.get(track.cid) !== track) return;
      const people = await this.api.roster(rid, 0).catch(() => []);
      if (this.tracks.get(track.cid) !== track) return;
      if (people.some((person) => person.cid === track.cid)) {
        await this.setRoom(track, rid, { seed: people, via: "probe_roster", gen: track.gen });
        added += 1;
      }
    }
    if (added) {
      track.lastLive = new Set(own);
      return;
    }

    // 2) Sala nova unica que apareceu entre dois probes (sem roster legivel).
    if (track.lastLive.size > 0) {
      const fresh = missing.filter((rid) => !track.lastLive.has(rid));
      if (fresh.length === 1 && !track.rooms.size) {
        await this.setRoom(track, fresh[0], { via: "imq_new", gen: track.gen });
        return;
      }
    }

    // 3) My Room (<cid>-1) viva em dois probes seguidos.
    if (own.includes(`${track.cid}-1`)) {
      track.myRoomStreak += 1;
      if (track.myRoomStreak >= 2 && !track.rooms.has(`${track.cid}-1`)) {
        await this.setRoom(track, `${track.cid}-1`, { via: "myroom", gen: track.gen });
        return;
      }
    } else {
      track.myRoomStreak = 0;
    }

    // 4) Uma unica sala viva e nenhuma rastreada ainda.
    if (own.length === 1 && !track.rooms.size) {
      await this.setRoom(track, own[0], { via: "imq_probe", gen: track.gen });
      return;
    }

    // 5) Salas PROPRIAS (<cid>-N) vivas em dois probes seguidos. O REST
    //    dessas salas costuma ser 403 (AUTHORIZATION-003), entao a fila de
    //    chat e a prova disponivel para My Room/custom/privadas.
    if (!track.liveStreaks) track.liveStreaks = new Map();
    const ownSet = new Set(own);
    for (const rid of own) {
      track.liveStreaks.set(rid, (track.liveStreaks.get(rid) || 0) + 1);
    }
    for (const rid of [...track.liveStreaks.keys()]) {
      if (!ownSet.has(rid)) track.liveStreaks.delete(rid);
    }
    const persistentOwn = [...track.liveStreaks.entries()]
      .filter(([rid, count]) => count >= 2 && !track.rooms.has(rid))
      .map(([rid]) => rid);
    for (const rid of persistentOwn) {
      const people = await this.api.roster(rid, 1_500).catch(() => []);
      if (this.tracks.get(track.cid) !== track) return;
      const seed = people.some((person) => person.cid === track.cid) ? people : null;
      await this.setRoom(track, rid, {
        seed,
        via: "imq_own_room",
        hint: { isPrivate: rid !== `${track.cid}-1`, privacy: "private" },
        gen: track.gen,
      });
    }

    track.lastLive = new Set(own);
  }

  // ---------------- sala e ocupantes ----------------

  acquireRoom(rid) {
    const count = this.roomRefs.get(rid) || 0;
    this.roomRefs.set(rid, count + 1);
    if (count === 0) {
      this.imq.addRoom(rid);
      this.log.info(`[IMQ] assinando chat-${rid} + presence-${rid}`);
    }
  }

  releaseRoom(rid) {
    const count = this.roomRefs.get(rid) || 0;
    if (count <= 1) {
      this.roomRefs.delete(rid);
      this.imq.removeRoom(rid);
    } else {
      this.roomRefs.set(rid, count - 1);
    }
  }

  buildOccupants(track, people) {
    const map = new Map();
    for (const person of people || []) {
      if (!person?.cid) continue;
      map.set(person.cid, occupantFromPerson(person));
    }
    if (!map.has(track.cid)) {
      map.set(track.cid, occupantFromPerson(track.profile));
    }
    return map;
  }

  async setRoom(track, rid, { seed = null, via = "imq", hint = null, gen = track.gen } = {}) {
    if (!this.isActive(track, gen)) return false;
    const id = String(rid || "");
    if (!/^\d+-\d+$/.test(id)) return false;

    // REGRA DE OURO: um fallback (scanner/relation/listas) nunca troca a
    // sala atual quando ela veio do IMQ. Mesmo ID pode enriquecer.
    const source = this.roomSourceOf(via);
    const current = track.currentRoom;
    if (current?.source === "imq" && source !== "imq" && current.id !== id) {
      this.log.info(
        `[IMQ] ${track.nick}: ignorando ${via} para ${id}; estado atual ${current.id} veio do IMQ`
      );
      return false;
    }

    if (track.locationHidden) {
      track.locationHidden = false;
      track.locationHiddenAt = 0;
      this.log.info(`[tracker] ${track.nick}: localizacao voltou a ser visivel (${via})`);
    }

    // Sala ja ativa: somente reafirma a presenca (nao recria o card).
    const existing = track.rooms.get(id);
    if (existing) {
      existing.lastSeenAt = now();
      existing.detectedBy = via;
      if (existing.room.privacy !== "private" && !id.endsWith("-1") && via !== "cache") {
        upsertRoomCache({
          cid: track.cid,
          nick: track.profile?.username || track.nick,
          roomId: id,
          roomName: existing.room.name || id,
        });
      }
      this.applyCurrentRoom(track, id, {
        source,
        isPrivate:
          existing.room.privacy === "private" ||
          id.endsWith("-1"),
      });
      if (Array.isArray(seed) && seed.length) {
        const previous = existing.occupants;
        existing.occupants = this.buildOccupants(track, seed);
        this.syncPrimaryOccupants(track, id);
        if (existing.occupants.size !== previous.size) {
          this.broadcast(track, this.roomMessage(track));
        }
      }
      this.selectPrimary(track);
      return true;
    }

    const hintName = String(hint?.name || hint?.roomName || "").trim();
    const hintPrivate = Boolean(
      hint?.isPrivate ?? hint?.is_private ?? String(hint?.privacy || "").toLowerCase() === "private"
    );
    const ownMyRoom = id === `${track.cid}-1`;
    // My Room (<cid>-1) e sempre privada, mesmo sem metadata da API.
    const initialPrivacy = hintPrivate || ownMyRoom ? "private" : "public";
    const fallbackRoom = {
      roomId: id,
      name: displayRoomName(hintName, id, { ownMyRoom }),
      privacy: initialPrivacy,
      privacyLabel: initialPrivacy === "private" ? "Privada" : "Pública",
      type: classifyRoomType(track.cid, id, initialPrivacy, hint),
      restricted: initialPrivacy === "private",
      owner: String(hint?.owner || ""),
      occupancy: Array.isArray(seed) ? seed.length : 0,
      capacity: 0,
      render: "",
      cover: "",
      description: "",
      joinUrl: `https://go.imvu.com/chat/room-${id}`,
      directLink: `imvu://room/${id}`,
      webLink: `https://www.imvu.com/next/chat/room-${id}/`,
      error: "",
      message: "",
      source: hint?.source === "cache"
        ? "cache"
        : String(hint?.source || "").startsWith("social_graph")
          ? hint.source
          : hint
            ? "catvu"
            : "imvu",
      speed: via === "cache" ? "instant" : "",
    };

    this.applyCurrentRoom(track, id, {
      source,
      isPrivate: initialPrivacy === "private" || ownMyRoom,
    });

    const previousRoom = track.room;
    const seq = (track.roomSetSeq || 0) + 1;
    track.roomSetSeq = seq;
    const entry = {
      room: fallbackRoom,
      occupants: this.buildOccupants(track, seed || []),
      type: fallbackRoom.type,
      detectedBy: via,
      lastSeenAt: now(),
      lastRefreshedAt: 0,
      missedCount: 0,
      catvuSnapshotAt: 0,
      catvuSnapshotLoading: false,
      seq,
    };

    this.acquireRoom(id);
    track.rooms.set(id, entry);
    this.selectPrimary(track);
    track.detectedBy = via;
    track.state = "online";
    track.statusMsg = `Na sala ${fallbackRoom.name || id}`;
    track.lastLive = new Set();
    track.myRoomStreak = 0;
    track.lastRosterRefreshAt = now();

    // O card entra no painel imediatamente (relation/IMQ). Metadados e roster
    // sao enriquecidos depois, sem bloquear a deteccao.
    this.broadcast(track, this.roomMessage(track));
    this.broadcast(track, this.statusMessage(track, "online", track.statusMsg));
    this.log.info(`[tracker] ${track.nick} -> ${fallbackRoom.name || id} (${id}) via ${via}`);
    if (initialPrivacy === "public" && via !== "cache") {
      upsertRoomCache({
        cid: track.cid,
        nick: track.profile?.username || track.nick,
        roomId: id,
        roomName: fallbackRoom.name || id,
      });
    }
    this.captureLookHistory(track);

    // Sala privada ja nasce com snapshot/SSE. Nao espera roomInfo/web meta
    // (que pode levar 8s) para comecar a preencher "com quem".
    let catvuStarted = false;
    if (initialPrivacy === "private" || via.startsWith("catvu_private")) {
      catvuStarted = true;
      this.loadCatvuSnapshot(track, id).catch(() => {});
      this.startCatvuWatch(track, id);
    }

    // Hook externo (ex.: alertas do Telegram). Nao interfere no fluxo do radar.
    if (typeof this.onRoomChange === "function") {
      try {
        this.onRoomChange(track, previousRoom);
      } catch (error) {
        this.log.warn(`[tracker] onRoomChange falhou: ${error?.message || error}`);
      }
    }

    const [info, people] = await Promise.all([
      this.api.roomInfo(id, hint).catch(() => null),
      seed ? Promise.resolve(seed) : this.api.roster(id, 0).catch(() => []),
    ]);
    if (!this.isActive(track, gen)) return;
    const liveEntry = track.rooms.get(id);
    if (!liveEntry || liveEntry.seq !== seq) return;

    let privacy = initialPrivacy;
    let room = { ...fallbackRoom };
    if (info) {
      const isPrivate = info.privacy === "private";
      privacy = isPrivate ? "private" : "public";
      room = {
        ...fallbackRoom,
        ...info,
        roomId: id,
        name: displayRoomName(info.name, id, { ownMyRoom }),
        privacy,
        privacyLabel: isPrivate ? "Privada" : "Pública",
        restricted: Boolean(info.restricted),
        directLink: String(info.directLink || fallbackRoom.directLink || `imvu://room/${id}`),
        webLink: String(info.webLink || fallbackRoom.webLink || ""),
      };
    }

    // Nao deixa um nome generico ("Sala 123-4"/"Sala privada (ID: ...)")
    // sobrescrever um nome real ja resolvido pelo catvu.
    const infoName = String(room.name || "").trim();
    const liveName = String(liveEntry.room.name || "").trim();
    if (isGenericRoomName(infoName, id) && liveName && !isGenericRoomName(liveName, id)) {
      room.name = liveName;
    } else if (isGenericRoomName(infoName, id)) {
      room.name = displayRoomName(hintName, id, { ownMyRoom });
    }

    const finalType = info
      ? classifyRoomType(track.cid, id, privacy, info)
      : fallbackRoom.type;
    const explicitType = String(
      info?.room_type || info?.roomType || info?.type || ""
    ).trim();
    // My Room com ID customizado (-297, etc.) continua My Room; o roomInfo
    // de sala privada de terceiro volta generico e nao pode rebaixar o tipo.
    room.type =
      fallbackRoom.type === ROOM_TYPE.MY_ROOM && !explicitType
        ? ROOM_TYPE.MY_ROOM
        : finalType;
    liveEntry.room = room;
    liveEntry.type = room.type;
    // O catvu pode ter entregado o snapshot/SSE enquanto roomInfo ainda
    // estava em voo. Roster HTTP vazio de sala privada (403) nao pode
    // apagar quem o catvu ja mostrou.
    if (people.length || liveEntry.occupants.size === 0) {
      liveEntry.occupants = this.buildOccupants(track, people);
    } else if (!liveEntry.occupants.has(track.cid)) {
      liveEntry.occupants.set(track.cid, occupantFromPerson(track.profile));
    }
    liveEntry.lastRefreshedAt = now();
    if (track.currentRoom?.id === id) {
      track.currentRoom.isPrivate =
        privacy === "private" || ownMyRoom;
      track.currentRoom.at = now();
    }
    this.selectPrimary(track);
    track.statusMsg = `Na sala ${room.name || id}`;

    const needsCatvuWatch =
      privacy === "private" ||
      room.restricted ||
      people.length === 0 ||
      via.startsWith("catvu_private");
    if (needsCatvuWatch && !catvuStarted) {
      // Snapshot = roster inicial; SSE = joined/left em tempo real.
      // Sem o watch, "com quem" ficava congelado no primeiro retrato.
      this.loadCatvuSnapshot(track, id).catch(() => {});
      this.startCatvuWatch(track, id);
    }

    this.broadcast(track, this.roomMessage(track));
    this.broadcast(track, this.statusMessage(track, "online", track.statusMsg));

    if (track.alerts.size) {
      const roomLabel = room.name || (privacy === "private" ? `Sala Privada (ID: ${id})` : `Sala ${id}`);
      this.pushTrack(track, {
        title: previousRoom?.roomId && previousRoom.roomId !== id ? "Entrou em outra sala" : "Está na sala",
        body: `${track.profile.displayName || track.nick} • ${roomLabel}${privacy === "private" ? " (privada)" : ""}`,
        tag: `room-${id}`,
        voice: this.voicePayload(track),
      });
    }

    return true;
  }

  /**
   * Captura o look atual quando o alvo e encontrado em uma sala.
   * No maximo uma vez por dia por cid (upsert no SQLite tambem deduplica).
   */
  captureLookHistory(track) {
    if (!track || this.tracks.get(track.cid) !== track) return null;
    const today = new Date().toISOString().slice(0, 10);
    if (track.lookHistoryDay === today) return null;
    if (track.lookHistoryPromise) return track.lookHistoryPromise;
    track.lookHistoryDay = today;
    track.lookHistoryPromise = (async () => {
      await sleep(1_500);
      if (this.tracks.get(track.cid) !== track) return;
      const look = await this.api
        .extractLook(track.nick, { currentOnly: true })
        .catch(() => null);
      const current = look?.avatars?.find((avatar) => avatar.current) || look?.avatars?.[0];
      // Perfis com outfit privado nao expoem "avatars", mas ainda tem o
      // render do avatar: salva mesmo sem a lista de itens.
      const imageUrl = current?.image_url || look?.avatar_image || "";
      if (!imageUrl) {
        track.lookHistoryDay = "";
        return;
      }
      const saved = saveLookHistory(track.cid, imageUrl, current?.items || []);
      if (saved) {
        this.log.info(
          `[look] historico capturado: ${track.nick} (${current?.item_count || 0} itens, ${
            current?.total_credits || 0
          } creditos)`
        );
      } else {
        // Banco indisponivel ou falha momentanea: libera nova tentativa.
        track.lookHistoryDay = "";
      }
    })()
      .catch(() => {})
      .finally(() => {
        track.lookHistoryPromise = null;
      });
    return track.lookHistoryPromise;
  }

  mergeOccupant(previous, incoming) {
    if (!previous) return incoming;
    return {
      ...previous,
      ...incoming,
      avatar: previous.avatar || incoming.avatar,
      avatarPortrait: previous.avatarPortrait || incoming.avatarPortrait,
      avatarImage: previous.avatarImage || incoming.avatarImage,
      render: previous.render || incoming.render,
      displayName: incoming.displayName || previous.displayName,
      username: incoming.username || previous.username,
      isVip: incoming.isVip || previous.isVip,
      isAp: incoming.isAp || previous.isAp,
    };
  }

  emitOccupantJoin(track, person, rid = "") {
    const id = String(rid || track.room?.roomId || track.catvuRoomId || "");
    const entry = track.rooms.get(id);
    const total = entry?.occupants.size ?? track.occupants.size;
    this.broadcast(track, {
      type: "occupant_join",
      target: track.profile,
      nick: track.nick,
      room: id,
      cid: person.cid,
      occupant: person,
      total,
      at: now(),
    });
    if (track.alerts.size) {
      const roomName = entry?.room?.name || track.room?.name || "sala";
      this.pushTrack(track, {
        title: "Entrou na sala",
        body: `${person.displayName || person.username} entrou em ${roomName}`,
        tag: `join-${person.cid}-${now()}`,
        occupants: true,
      });
    }
  }

  emitOccupantLeave(track, person, rid = "") {
    const id = String(rid || track.room?.roomId || track.catvuRoomId || "");
    const entry = track.rooms.get(id);
    const total = entry?.occupants.size ?? track.occupants.size;
    this.broadcast(track, {
      type: "occupant_leave",
      target: track.profile,
      nick: track.nick,
      room: id,
      cid: person.cid,
      nickOut: person.username,
      occupant: person,
      total,
      at: now(),
    });
    if (track.alerts.size) {
      const roomName = entry?.room?.name || track.room?.name || "sala";
      this.pushTrack(track, {
        title: "Saiu da sala",
        body: `${person.displayName || person.username} saiu de ${roomName}`,
        tag: `leave-${person.cid}-${now()}`,
        occupants: true,
      });
    }
  }

  /**
   * Roster SSE do catvu. Entra em cena quando o IMVU esconde o roster
   * (sala privada de terceiro) ou quando a sala foi descoberta pelo find
   * e ainda nao tem ocupantes legiveis.
   */
  startCatvuWatch(track, rid) {
    const id = String(rid || "");
    if (!id) return;
    if (track.catvuWatch && track.catvuRoomId === id) return;

    this.stopCatvuWatch(track);
    track.catvuRoomId = id;
    track.catvuHadSnapshot = false;

    track.catvuWatch = catvuWatch(id, {
      log: this.log,
      onSnapshot: (participants) => {
        if (this.tracks.get(track.cid) !== track) return;
        if (!track.rooms.has(id)) return;
        const people = (participants || []).map(catvuPerson).filter(Boolean);
        if (!people.length) return;
        this.applyCatvuPeople(track, people, { initial: !track.catvuHadSnapshot, rid: id });
        track.catvuHadSnapshot = true;
      },
      onJoin: (raw) => {
        if (this.tracks.get(track.cid) !== track) return;
        if (!track.rooms.has(id)) return;
        const person = catvuPerson(raw?.person || raw);
        if (person?.cid) this.applyCatvuJoin(track, person, id);
      },
      onLeave: (raw) => {
        if (this.tracks.get(track.cid) !== track) return;
        if (!track.rooms.has(id)) return;
        const person = catvuPerson(raw?.person || raw || {});
        if (person?.cid) this.applyCatvuLeave(track, person, id);
      },
      onStatus: (data) => {
        if (typeof data?.message === "string") {
          this.log.info(`[catvu] ${id}: ${data.message}`);
        }
      },
      onError: () => {
        /* reconecta sozinho; nao polui o log */
      },
    });
    this.log.info(`[catvu] observando roster de ${id}`);
  }

  /**
   * Roster inicial de sala privada em UMA request (catvu /api/room?lite=1).
   * Depois disso o IMQ (chat-<roomId>) mantem joined/left em tempo real.
   */
  async loadCatvuSnapshot(track, rid) {
    const id = String(rid || "");
    const entry = track.rooms.get(id);
    if (!entry) return;
    if (entry.catvuSnapshotLoading) return;
    // No Render a busca vai pelo Jina e é mais lenta: espaça mais.
    const minInterval = process.env.RENDER === "true" ? 60_000 : 15_000;
    if (entry.catvuSnapshotAt && now() - entry.catvuSnapshotAt < minInterval) return;
    entry.catvuSnapshotLoading = true;
    try {
      const snapshot = await catvuRoomSnapshot(id, track.nick, { timeout: 30_000 });
      if (this.tracks.get(track.cid) !== track) return;
      const live = track.rooms.get(id);
      if (!live) return;

      if (snapshot?.room?.name) {
        const currentName = String(live.room.name || "");
        if (!currentName || currentName === id || currentName.startsWith("Sala ")) {
          live.room = { ...live.room, name: String(snapshot.room.name) };
        }
      }
      if (snapshot?.room?.isPrivate && live.room.privacy !== "private") {
        live.room = { ...live.room, privacy: "private", privacyLabel: "Privada" };
      }
      live.room.type = classifyRoomType(track.cid, id, live.room.privacy, live.room);
      live.type = live.room.type;
      if (track.room?.roomId === id) track.room = live.room;

      const people = (snapshot?.participants || [])
        .map((person) => ({
          cid: String(person?.cid || ""),
          username: String(person?.username || person?.cid || ""),
          displayName: String(person?.displayName || person?.username || person?.cid || ""),
          avatar: "",
          portrait: "",
          render: "",
          isVip: false,
          isAp: false,
          online: true,
        }))
        .filter((person) => /^\d+$/.test(person.cid));

      if (people.length) {
        this.applyCatvuPeople(track, people, { initial: true, rid: id });
        this.enrichOccupants(track, people.map((person) => person.cid), id).catch(() => {});
      }

      live.catvuSnapshotAt = now();
      if (snapshot?.room?.name) this.broadcast(track, this.roomMessage(track));
    } catch (error) {
      this.log.warn(`[catvu] snapshot ${id} falhou: ${error?.message || error}`);
      const live = track.rooms.get(id);
      if (live) live.catvuSnapshotAt = now();
    } finally {
      const live = track.rooms.get(id);
      if (live) live.catvuSnapshotLoading = false;
    }
  }

  /** Completa os ocupantes do catvu com o avatar 2D do IMVU (api.imvu.com). */
  async enrichOccupants(track, cids, rid = track.room?.roomId) {
    const id = String(rid || "");
    const entry = track.rooms.get(id);
    if (!entry) return;
    const unique = [...new Set((cids || []).filter((cid) => /^\d+$/.test(String(cid))))];
    let index = 0;
    const workers = Array.from({ length: Math.min(4, unique.length || 1) }, async () => {
      while (true) {
        const i = index++;
        if (i >= unique.length) return;
        const live = track.rooms.get(id);
        if (this.tracks.get(track.cid) !== track || !live) return;
        const cid = unique[i];
        const current = live.occupants.get(cid);
        if (!current || current.avatarPortrait) continue;
        const person = await this.api.resolveCid(cid).catch(() => null);
        if (!person) continue;
        const after = track.rooms.get(id);
        if (this.tracks.get(track.cid) !== track || !after) return;
        const existing = after.occupants.get(cid);
        if (!existing) continue;
        after.occupants.set(cid, this.mergeOccupant(existing, occupantFromPerson(person)));
      }
    });
    await Promise.all(workers);
    if (this.tracks.get(track.cid) === track) {
      this.broadcast(track, this.roomMessage(track));
    }
  }

  applyCatvuPeople(track, people, { initial = false, rid = "" } = {}) {
    const id = String(rid || track.catvuRoomId || track.room?.roomId || "");
    const entry = track.rooms.get(id);
    if (!entry) return;
    const old = entry.occupants;
    const next = new Map();
    next.set(track.cid, old.get(track.cid) || occupantFromPerson(track.profile));

    for (const person of people) {
      if (!person?.cid) continue;
      const incoming = occupantFromPerson(person);
      next.set(person.cid, this.mergeOccupant(old.get(person.cid), incoming));
    }

    entry.occupants = next;
    this.syncPrimaryOccupants(track, id);

    if (!initial) {
      for (const person of next.values()) {
        if (person.cid === track.cid) continue;
        if (!old.has(person.cid)) this.emitOccupantJoin(track, person, id);
      }
      for (const person of old.values()) {
        if (person.cid === track.cid) continue;
        if (!next.has(person.cid)) this.emitOccupantLeave(track, person, id);
      }
    }

    this.broadcast(track, this.roomMessage(track));
  }

  applyCatvuJoin(track, person, rid = "") {
    if (person.cid === track.cid) return;
    const id = String(rid || track.catvuRoomId || track.room?.roomId || "");
    const entry = track.rooms.get(id);
    if (!entry) return;
    const previous = entry.occupants.get(person.cid);
    const occupant = this.mergeOccupant(previous, occupantFromPerson(person));
    entry.occupants.set(person.cid, occupant);
    this.syncPrimaryOccupants(track, id);
    if (!previous) this.emitOccupantJoin(track, occupant, id);
    this.broadcast(track, this.roomMessage(track));
  }

  applyCatvuLeave(track, person, rid = "") {
    if (person.cid === track.cid) return;
    const id = String(rid || track.catvuRoomId || track.room?.roomId || "");
    const entry = track.rooms.get(id);
    if (!entry) return;
    const existing = entry.occupants.get(person.cid);
    if (!existing) return;
    entry.occupants.delete(person.cid);
    this.syncPrimaryOccupants(track, id);
    this.emitOccupantLeave(track, existing, id);
    this.broadcast(track, this.roomMessage(track));
  }

  /**
   * Evento edge:participants de quem entrou numa sala que estamos vigiando.
   * Resolve o cid no IMVU e adiciona na hora — funciona mesmo quando o
   * roster HTTP da sala privada vem 403.
   */
  async ensureOccupant(track, cid, rid = "") {
    const id = String(cid || "");
    const roomId = String(rid || track.room?.roomId || "");
    if (!/^\d+$/.test(id) || !/^\d+-\d+$/.test(roomId)) return;
    if (this.tracks.get(track.cid) !== track) return;
    const entry = track.rooms.get(roomId);
    if (!entry) return;
    if (id === track.cid) return;
    const pendingKey = `${roomId}:${id}`;
    if (entry.occupants.has(id) || track.pendingJoins.has(pendingKey)) return;

    track.pendingJoins.add(pendingKey);
    try {
      const person = await this.api.resolveCid(id).catch(() => null);
      if (this.tracks.get(track.cid) !== track) return;
      const live = track.rooms.get(roomId);
      if (!live) return;
      if (live.occupants.has(id)) return;
      const occupant = person
        ? occupantFromPerson(person)
        : {
            cid: id,
            username: id,
            displayName: id,
            nick: id,
            avatar: "",
            avatarPortrait: "",
            avatarImage: "",
            render: "",
            isVip: false,
            isAp: false,
            online: true,
          };
      live.occupants.set(id, occupant);
      this.syncPrimaryOccupants(track, roomId);
      this.emitOccupantJoin(track, occupant, roomId);
      this.broadcast(track, this.roomMessage(track));
    } finally {
      track.pendingJoins.delete(pendingKey);
    }
  }

  clearRoom(track, reason = "left") {
    const rid = track.room?.roomId;
    if (!rid) return;
    this.removeRoom(track, rid, reason);
  }

  /** Remove UMA sala da lista ativa (evento deleted/left do IMQ). */
  removeRoom(track, rid, reason = "left") {
    const id = String(rid || "");
    const entry = track.rooms.get(id);
    if (!entry) return;
    // A sala atual so sai por evento deleted/left do IMQ. Fallbacks
    // (refresh, roster vazio, scanner) nunca apagam o estado atual.
    if (track.currentRoom?.id === id && reason !== "left") {
      this.log.info(`[IMQ] preservando sala atual ${id} de ${track.nick} (motivo: ${reason})`);
      return;
    }
    if (track.catvuRoomId === id) this.stopCatvuWatch(track);

    track.rooms.delete(id);
    this.releaseRoom(id);

    if (track.presenceRoom === id) {
      track.presenceRoom = "";
      track.presenceRoomAt = 0;
    }
    track.lastLeftRoom = id;
    track.lastLeftAt = now();
    track.locationHidden = false;
    track.locationHiddenAt = 0;

    const refresh = track.refreshTimers.get(id);
    if (refresh) {
      clearTimeout(refresh.timer);
      track.refreshTimers.delete(id);
    }

    const wasPrimary = track.room?.roomId === id;
    this.selectPrimary(track);
    if (wasPrimary && track.room) {
      track.detectedBy = track.rooms.get(track.room.roomId)?.detectedBy || "";
      track.state = "online";
      track.statusMsg = `Na sala ${track.room.name || track.room.roomId}`;
    } else if (!track.rooms.size) {
      track.detectedBy = "";
      track.state = "offline";
      track.statusMsg = "Fora de sala. Monitorando em tempo real...";
    }

    const oldRoom = entry.room;
    this.broadcast(track, {
      type: "room_leave",
      target: track.profile,
      nick: track.nick,
      room: oldRoom,
      rooms: this.roomList(track),
      reason,
      message: "Saiu da sala",
      voice: this.voicePayload(track, {
        kind: "leave",
        room: oldRoom,
        occupants: [],
      }),
      at: now(),
    });
    this.broadcast(track, this.roomMessage(track));
    this.broadcast(track, this.statusMessage(track, track.state, track.statusMsg));
    if (track.alerts.size) {
      const roomLabel =
        oldRoom.name || (oldRoom.privacy === "private" ? `Sala Privada (ID: ${id})` : `Sala ${id}`);
      this.pushTrack(track, {
        title: "Saiu da sala",
        body: `${track.profile.displayName || track.nick} saiu de ${roomLabel}`,
        tag: `left-${id}`,
        voice: this.voicePayload(track, {
          kind: "leave",
          room: oldRoom,
          occupants: [],
        }),
      });
    }

    if (typeof this.onRoomLeave === "function") {
      try {
        this.onRoomLeave(track, id, reason);
      } catch (error) {
        this.log.warn(`[tracker] onRoomLeave falhou: ${error?.message || error}`);
      }
    }

    // Pode ter trocado de sala direto; uma sondagem curta resolve.
    if (!track.rooms.size) {
      setTimeout(() => {
        if (this.tracks.get(track.cid) === track && !track.rooms.size) {
          this.probeTick(track).catch(() => {});
        }
      }, 2_500);
    }
  }

  async refreshRoom(track, options = {}) {
    const rid = track.room?.roomId;
    if (!rid) return;
    await this.refreshRoomById(track, rid, options);
  }

  async refreshRoomById(track, rid, { notify = false } = {}) {
    const id = String(rid || "");
    const entry = track.rooms.get(id);
    if (!entry) return;
    const [info, people] = await Promise.all([
      this.api.roomInfo(id, entry.room).catch(() => null),
      this.api.roster(id, 0).catch(() => []),
    ]);
    if (this.tracks.get(track.cid) !== track) return;
    const live = track.rooms.get(id);
    if (!live || live !== entry) return;
    live.lastRefreshedAt = now();

    if (info) {
      const isPrivate = info.privacy === "private";
      const ownMyRoom = id === `${track.cid}-1`;
      const infoName = displayRoomName(info.name, id, { ownMyRoom });
      const liveName = displayRoomName(live.room.name, id, { ownMyRoom });
      live.room = {
        ...live.room,
        ...info,
        name: liveName || infoName,
        privacy: isPrivate ? "private" : "public",
        privacyLabel: isPrivate ? "Privada" : "Pública",
        restricted: Boolean(info.restricted),
        occupancy: Math.max(Number(info.occupancy) || 0, people.length),
      };
      live.room.type = classifyRoomType(track.cid, id, live.room.privacy, info);
      live.type = live.room.type;
      if (track.room?.roomId === id) {
        track.room = live.room;
        track.statusMsg = `Na sala ${live.room.name || id}`;
      }
    }

    const needsPrivateFill = live.room.privacy === "private" || live.room.restricted;
    if (needsPrivateFill && (!live.catvuSnapshotAt || now() - live.catvuSnapshotAt > 60_000)) {
      this.loadCatvuSnapshot(track, id).catch(() => {});
    }

    // Sala publica onde o alvo nao aparece mais em rostes consecutivos:
    // sem evento deleted do IMQ, remove depois de 2 leituras para nao
    // manter assinatura de presenca de sala que ele ja deixou.
    const isPublicRoom = live.room.privacy !== "private" && !live.room.restricted;
    const targetInRoster = people.some((person) => person.cid === track.cid);
    if (isPublicRoom && people.length && !targetInRoster) {
      if (track.currentRoom?.id === id) {
        // State machine: roster de fallback nao derruba a sala atual.
        // Somente o evento deleted/left do IMQ limpa o estado.
        live.missedCount = 0;
        this.log.info(
          `[IMQ] mantendo sala atual ${id} de ${track.nick}; roster nao confirma (so deleted limpa)`
        );
      } else {
        live.missedCount = (live.missedCount || 0) + 1;
        if (live.missedCount >= 2) {
          this.removeRoom(track, id, "not_in_room");
          return;
        }
      }
    } else if (targetInRoster) {
      live.missedCount = 0;
    }

    // Roster vazio pode ser falha transitória (403/timeout) em sala privada.
    // Nesse caso preserva o snapshot anterior em vez de sumir com todo mundo.
    if (!people.length && live.occupants.size > 1) {
      if (notify) this.broadcast(track, this.roomMessage(track));
      return;
    }

    const old = live.occupants;
    const next = this.buildOccupants(track, people);
    const joins = [...next.values()].filter((person) => person.cid !== track.cid && !old.has(person.cid));
    const leaves = [...old.values()].filter((person) => person.cid !== track.cid && !next.has(person.cid));
    live.occupants = next;
    this.syncPrimaryOccupants(track, id);

    if (notify) {
      for (const person of joins) {
        this.broadcast(track, {
          type: "occupant_join",
          target: track.profile,
          nick: track.nick,
          room: id,
          cid: person.cid,
          occupant: person,
          total: next.size,
          at: now(),
        });
      }
      for (const person of leaves) {
        this.broadcast(track, {
          type: "occupant_leave",
          target: track.profile,
          nick: track.nick,
          room: id,
          cid: person.cid,
          nickOut: person.username,
          occupant: person,
          total: next.size,
          at: now(),
        });
      }
    }

    if (notify || joins.length || leaves.length) {
      this.broadcast(track, this.roomMessage(track));
    }
  }

  // ---------------- eventos do IMQ ----------------

  onImqEvent(event) {
    // Assento, pose ou movimento não mudam a sala do alvo nem o roster para
    // fins de alerta. O filtro principal está no ImqClient; aqui é a segunda
    // barreira para eventos antigos/reconectados.
    if (isNoiseEvent(event.action, event.props?.action, event.props?.event)) {
      return;
    }
    switch (event.type) {
      case "presence":
        this.onPresence(event);
        break;
      case "state":
        this.onState(event);
        break;
      case "imq_ready":
        this.log.info("[IMQ] conectado e pronto para eventos");
        break;
      case "imq_error":
        this.log.warn(`[IMQ] erro: ${event.message}`);
        break;
      default:
        break;
    }
  }

  onPresence(event) {
    const room = String(event.room || "");
    const cid = String(event.cid || "");
    const action = String(event.action || "");
    if (!room || !cid) return;

    for (const track of this.tracks.values()) {
      if (track.cid === cid) {
        if (isLiveAction(action)) {
          // O IMQ viu o alvo nesta sala: esta informacao vence a relation
          // quando ela estiver presa na My Room. Cada sala vira um card.
          track.presenceRoom = room;
          track.presenceRoomAt = now();
          track.lastImqRoomAt = now();
          const existing = track.rooms.get(room);
          if (existing) {
            existing.lastSeenAt = now();
            // IMQ confirmou a sala que o fallback ja tinha: promove a fonte
            // para imq (a partir daqui o scanner nao pode trocar o estado).
            this.applyCurrentRoom(track, room, {
              source: "imq",
              isPrivate:
                existing.room.privacy === "private" ||
                room.endsWith("-1"),
            });
          } else {
            const elapsed = now() - (track.imqWatchStartedAt || track.createdAt || now());
            this.log.info(
              `[IMQ] ${track.nick} (${track.cid}): sala ${room} via ${event.source || "imq"} em ${elapsed}ms`
            );
            this.scheduleRoomLoad(track, room, "imq", { immediate: true });
          }
        } else if (isLeftAction(action)) {
          this.log.info(
            `[IMQ] ${track.nick} (${track.cid}): saiu da sala ${room} (${event.source || "imq"})`
          );
          if (track.currentRoom?.id === room) {
            track.currentRoom = null;
            this.log.info(`[IMQ] ${track.nick}: estado atual limpo (deleted ${room})`);
          }
          if (track.presenceRoom === room) {
            track.presenceRoom = "";
            track.presenceRoomAt = 0;
          }
          // deleted chat-<cid>-<room_id>: remove SOMENTE essa sala.
          this.removeRoom(track, room, "left");
        }
        continue;
      }

      const entry = track.rooms.get(room);
      if (!entry) continue;

      if (isLiveAction(action)) {
        this.ensureOccupant(track, cid, room).catch(() => {});
        this.scheduleRefresh(track, room, true);
      } else if (isLeftAction(action)) {
        const person = entry.occupants.get(cid);
        if (person) {
          entry.occupants.delete(cid);
          this.syncPrimaryOccupants(track, room);
          this.broadcast(track, {
            type: "occupant_leave",
            target: track.profile,
            nick: track.nick,
            room,
            cid,
            nickOut: person.username,
            occupant: person,
            total: entry.occupants.size,
            at: now(),
          });
          this.broadcast(track, this.roomMessage(track));
        }
        this.scheduleRefresh(track, room, false);
      }
    }
  }

  onState(event) {
    const cid = String(event.cid || "");
    if (!cid) return;
    let room = parseRoomId(event.room);
    if (!room) {
      for (const key of ["room", "room_id", "location", "current_room", "chat_room"]) {
        room = parseRoomId(event.props?.[key]);
        if (room) break;
      }
    }
    if (!room) return;
    for (const track of this.tracks.values()) {
      if (track.cid !== cid) continue;
      track.presenceRoom = room;
      track.presenceRoomAt = now();
      track.lastImqRoomAt = now();
      const existing = track.rooms.get(room);
      if (existing) {
        existing.lastSeenAt = now();
        this.applyCurrentRoom(track, room, {
          source: "imq",
          isPrivate:
            existing.room.privacy === "private" ||
            room.endsWith("-1"),
        });
      } else {
        this.log.info(`[IMQ] ${track.nick} (${track.cid}): state aponta para sala ${room}`);
        this.scheduleRoomLoad(track, room, "presence", { immediate: true });
      }
    }
  }

  scheduleRoomLoad(track, rid, source, { immediate = false } = {}) {
    if (this.tracks.get(track.cid) !== track) return;
    const id = String(rid || "");
    if (!/^\d+-\d+$/.test(id)) return;
    if (track.rooms.has(id)) {
      track.rooms.get(id).lastSeenAt = now();
      return;
    }
    if (track.pendingRoomLoads.has(id)) return;
    const timer = setTimeout(() => {
      track.pendingRoomLoads.delete(id);
      if (this.tracks.get(track.cid) !== track) return;
      this.setRoom(track, id, { via: source, gen: track.gen }).catch((error) => {
        this.log.warn(`[tracker] setRoom(${id}) falhou: ${error?.message || error}`);
      });
    }, immediate ? 0 : 300);
    track.pendingRoomLoads.set(id, { timer, source });
  }

  scheduleRefresh(track, rid, notify = false) {
    if (this.tracks.get(track.cid) !== track) return;
    const id = String(rid || track.room?.roomId || "");
    if (!id) return;
    const previous = track.refreshTimers.get(id);
    const shouldNotify = Boolean(previous?.notify || notify);
    if (previous?.timer) clearTimeout(previous.timer);
    const timer = setTimeout(() => {
      track.refreshTimers.delete(id);
      if (this.tracks.get(track.cid) !== track) return;
      this.refreshRoomById(track, id, { notify: shouldNotify }).catch(() => {});
    }, 450);
    track.refreshTimers.set(id, { timer, notify: shouldNotify });
  }

  // ---------------- alertas Web Push ----------------

  validSubscription(subscription) {
    const endpoint = String(subscription?.endpoint || "");
    return (
      endpoint.startsWith("https://") &&
      endpoint.length < 1_200 &&
      typeof subscription?.keys?.p256dh === "string" &&
      subscription.keys.p256dh.length > 20 &&
      typeof subscription?.keys?.auth === "string" &&
      subscription.keys.auth.length > 5
    );
  }

  alertUrl(track) {
    return `${SITE_URL}/?nick=${encodeURIComponent(track.profile.username || track.nick)}`;
  }

  sendPushToAlert(alert, payload) {
    if (!pushAvailable() || !alert || alert.expiresAt <= now()) return;
    const body = {
      title: payload.title || "IMVU Radar",
      body: payload.body || "",
      tag: payload.tag || `imvu-radar-${alert.track.cid}`,
      url: this.alertUrl(alert.track),
      icon: `${SITE_URL}/icons/radar-icon-192.png`,
      voice: payload.voice || null,
    };
    sendPush(alert.subscription, body).catch((error) => {
      if (error?.statusCode === 404 || error?.statusCode === 410) {
        this.removeAlert(alert);
        return;
      }
      this.log.warn(`[push] falha ${error?.statusCode || ""}: ${error?.message || error}`);
    });
  }

  pushTrack(track, payload) {
    if (!pushAvailable() || !track.alerts?.size) return;
    for (const alert of [...track.alerts.values()]) {
      if (payload.occupants && !alert.settings.occupants) continue;
      this.sendPushToAlert(alert, payload);
    }
  }

  removeAlert(alert, { destroyIfEmpty = true } = {}) {
    if (!alert) return;
    if (alert.timer) clearTimeout(alert.timer);
    if (alert.welcomeTimer) clearTimeout(alert.welcomeTimer);
    this.alerts.delete(alert.endpoint);
    alert.track.alerts.delete(alert.endpoint);
    if (destroyIfEmpty && alert.track.watchers.size === 0 && alert.track.alerts.size === 0) {
      this.destroyTrack(alert.track);
    }
  }

  expireAlert(alert) {
    if (!this.alerts.has(alert.endpoint)) return;
    this.sendPushToAlert(alert, {
      title: "Alertas expiraram",
      body: `Os alertas de ${alert.track.profile.displayName || alert.track.nick} terminaram. Ative de novo no site.`,
      tag: `alert-expired-${alert.track.cid}`,
    });
    this.removeAlert(alert);
  }

  async startAlert(message) {
    const nick = safeNick(message?.nick);
    const subscription = message?.subscription;
    const settings = { occupants: Boolean(message?.settings?.occupants) };
    const clientId = String(message?.clientId || "").trim().slice(0, 80);
    if (!nick) throw new Error("nick obrigatorio");
    if (!this.validSubscription(subscription)) throw new Error("subscription invalida");
    if (!pushAvailable()) throw new Error("push nao configurado no servidor");

    const endpoint = subscription.endpoint;
    const existing = this.alerts.get(endpoint);
    if (existing) this.removeAlert(existing);
    if (!existing && this.alerts.size >= MAX_ALERTS) {
      throw new Error("limite de alertas atingido");
    }

    const logged = await this.ensureLogin();
    if (!logged) throw new Error(this.api.lastError || "falha no login do IMVU");
    const profile = await this.api.resolve(nick);
    if (!profile) throw new Error(`nick "${nick}" nao encontrado`);

    let track = this.tracks.get(profile.cid);
    const isNewTrack = !track;
    if (!track) {
      track = this.createTrack(profile);
      this.tracks.set(profile.cid, track);
    }

    const alert = {
      endpoint,
      subscription,
      settings,
      track,
      clientId,
      createdAt: now(),
      expiresAt: now() + ALERT_TTL_MS,
      timer: null,
      welcomeTimer: null,
    };
    track.alerts.set(endpoint, alert);
    this.alerts.set(endpoint, alert);
    alert.timer = setTimeout(() => this.expireAlert(alert), ALERT_TTL_MS);

    if (isNewTrack) {
      this.imq.addTarget(profile.cid);
      this.startTimers(track);
      this.startSync(track);
    }

    if (track.room) {
      this.sendPushToAlert(alert, {
        title: "Sala atual",
        body: `${track.profile.displayName || track.nick} • ${track.room.name || track.room.roomId}${track.room.privacy === "private" ? " (privada)" : ""}`,
        tag: `room-${track.room.roomId}`,
        voice: this.voicePayload(track),
      });
    } else {
      alert.welcomeTimer = setTimeout(() => {
        if (!this.alerts.has(endpoint) || track.room) return;
        this.sendPushToAlert(alert, {
          title: "Alertas ativados",
          body: `Vigiando ${track.profile.displayName || track.nick}. Aviso quando entrar em uma sala.`,
          tag: `alert-on-${track.cid}`,
        });
      }, 6_000);
    }

    this.log.info(`[push] alerta ativado para ${track.nick} (${track.cid}) expira em ${Math.round(ALERT_TTL_MS / 60_000)}min`);
    return {
      nick: track.profile.username || track.nick,
      displayName: track.profile.displayName || track.nick,
      cid: track.cid,
      expiresAt: alert.expiresAt,
      mode: "push",
    };
  }

  stopAlert(message) {
    const endpoint = String(message?.endpoint || "");
    if (!endpoint) return;
    const alert = this.alerts.get(endpoint);
    if (!alert) return;
    const clientId = String(message?.clientId || "").trim();
    if (alert.clientId && clientId && alert.clientId !== clientId) return;
    this.removeAlert(alert);
  }

  testAlert(message) {
    const endpoint = String(message?.endpoint || "");
    if (!endpoint) return;
    const alert = this.alerts.get(endpoint);
    if (!alert) return;
    const clientId = String(message?.clientId || "").trim();
    if (alert.clientId && clientId && alert.clientId !== clientId) return;
    this.sendPushToAlert(alert, {
      title: "Teste de alerta",
      body: "Se você recebeu esta notificação, o push está funcionando.",
      tag: `test-${now()}`,
    });
  }

  stats() {
    let watchers = 0;
    for (const track of this.tracks.values()) {
      for (const client of track.watchers) {
        // Watches internos (ex.: busca persistente do bot) nao ocupam
        // as vagas de MAX_WATCHERS do site.
        if (!client.internal) watchers += 1;
      }
    }
    return {
      loggedIn: this.api.loggedIn,
      imqReady: this.imq.ready,
      botCid: this.api.cid || "",
      tracks: this.tracks.size,
      watchers,
      alerts: this.alerts.size,
      rooms: this.roomRefs.size,
      lastError: this.api.lastError,
      catvu: catvuStats(),
    };
  }
}

export { sleep };

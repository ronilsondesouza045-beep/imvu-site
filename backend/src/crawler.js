import {
  upsertRoomCache,
  roomCacheDb,
  roomCacheStats,
} from "./roomCache.js";
import { recordVisit } from "./visitHistory.js";

/**
 * Crawler de salas publicas (modelo Crawler + Cache).
 *
 * Fica atras de ENABLE_CRAWLER=true e roda em background, sem bloquear o
 * Express. A cada ciclo varre um lote pequeno de salas publicas, le o roster
 * e grava cada participante em `room_cache`. O tracker tambem alimenta esse
 * cache quando encontra uma sala on-demand, entao o Tier 0 funciona mesmo
 * com o crawler desligado.
 *
 * O loop e auto-agendado (setTimeout) em vez de setInterval para:
 * - nao sobrepor ciclos lentos;
 * - permitir backoff em 429 sem recriar o interval a cada erro.
 */

const ENABLED = /^(1|true|yes|on)$/i.test(String(process.env.ENABLE_CRAWLER || ""));

const BASE_INTERVAL_MS = Math.max(
  1_000,
  Number(process.env.CRAWLER_INTERVAL_MS) || 5_000
);
const BATCH_SIZE = Math.max(
  1,
  Number(process.env.CRAWLER_BATCH_SIZE) || 10
);
const MAX_INTERVAL_MS = Math.max(
  BASE_INTERVAL_MS,
  Number(process.env.CRAWLER_MAX_INTERVAL_MS) || 60_000
);
const LIST_TTL_MS = Math.max(
  30_000,
  Number(process.env.CRAWLER_LIST_TTL_MS) || 120_000
);
const ROOM_LIMIT = Math.max(
  BATCH_SIZE,
  Number(process.env.CRAWLER_ROOM_LIMIT) || 1_200
);
const REQUEST_PAUSE_MS = Math.max(
  0,
  Number(process.env.CRAWLER_REQUEST_PAUSE_MS) || 120
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function clean(value, max = 160) {
  return String(value ?? "").trim().slice(0, max);
}

function normalizeRoom(room) {
  if (!room) return null;
  const rid = clean(room.rid || room.roomId, 40);
  if (!/^\d+-\d+$/.test(rid)) return null;
  if (String(room.privacy || "").toLowerCase() === "private") return null;
  return {
    rid,
    name: clean(room.name || room.roomName || "", 160),
    privacy: "public",
  };
}

export function initCrawler({ guardianBot, tracker, db, log } = {}) {
  const logger = log || console;
  const api = tracker?.api || null;
  const canRun = Boolean(
    api &&
      typeof api.roster === "function" &&
      (typeof api.publicRoomCandidates === "function" ||
        typeof api.allPublicRooms === "function")
  );

  const state = {
    timer: null,
    running: false,
    stopped: false,
    delay: BASE_INTERVAL_MS,
    cursor: 0,
    rooms: [],
    roomsAt: 0,
    stats: {
      cycles: 0,
      rooms: 0,
      users: 0,
      errors: 0,
      backoffs: 0,
      lastError: "",
      lastRunAt: 0,
      intervalMs: BASE_INTERVAL_MS,
    },
  };

  function schedule(ms) {
    if (state.stopped) return;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(cycle, Math.max(0, ms));
    state.timer.unref?.();
  }

  async function loadRooms() {
    let list = [];
    if (typeof api.publicRoomCandidates === "function") {
      list = await api
        .publicRoomCandidates({ limit: ROOM_LIMIT })
        .catch(() => []);
    }
    if ((!Array.isArray(list) || !list.length) && typeof api.allPublicRooms === "function") {
      list = await api
        .allPublicRooms({ pageSize: 100, concurrency: 5, ttl: 120_000 })
        .catch(() => []);
    }
    const seen = new Set();
    const rooms = [];
    for (const room of Array.isArray(list) ? list : []) {
      const normalized = normalizeRoom(room);
      if (!normalized || seen.has(normalized.rid)) continue;
      seen.add(normalized.rid);
      rooms.push(normalized);
    }
    state.rooms = rooms;
    state.roomsAt = Date.now();
    state.cursor = 0;
    if (rooms.length) {
      logger.info(`[crawler] lista de salas publicas carregada: ${rooms.length}`);
    }
    return rooms;
  }

  async function cycle() {
    if (!ENABLED || state.stopped || state.running) return;
    state.running = true;
    state.stats.lastRunAt = Date.now();
    let rateLimited = false;

    try {
      if (tracker?.ensureLogin) {
        const logged = await tracker.ensureLogin();
        if (!logged) {
          throw new Error(tracker?.api?.lastError || "login do IMVU falhou");
        }
      }
      if (!state.rooms.length || Date.now() - state.roomsAt > LIST_TTL_MS) {
        await loadRooms();
      }
      if (!state.rooms.length) {
        throw new Error("nenhuma sala publica disponivel");
      }

      const total = state.rooms.length;
      const count = Math.min(BATCH_SIZE, total);
      const batch = [];
      for (let index = 0; index < count; index += 1) {
        batch.push(state.rooms[(state.cursor + index) % total]);
      }
      state.cursor = (state.cursor + count) % total;

      for (const room of batch) {
        if (state.stopped) break;
        let people = [];
        try {
          // roster(rid, ttl=0) = nao usa cache de roster; o crawler precisa
          // do snapshot mais novo possivel para o Tier 0 ser confiavel.
          people = await api.roster(room.rid, 0);
        } catch (error) {
          state.stats.errors += 1;
          state.stats.lastError = error?.message || String(error);
        }
        state.stats.rooms += 1;

        if (Number(api.lastStatus) === 429) {
          rateLimited = true;
          state.stats.backoffs += 1;
          logger.warn("[crawler] IMVU respondeu 429; aumentando o intervalo");
          break;
        }

        for (const person of Array.isArray(people) ? people : []) {
          const wrote = upsertRoomCache({
            cid: person?.cid,
            nick: person?.username || person?.nick,
            roomId: room.rid,
            roomName: room.name,
          });
          if (wrote) state.stats.users += 1;
          recordVisit({
            cid: person?.cid,
            nick: person?.username || person?.nick,
            roomId: room.rid,
            roomName: room.name,
            privacy: "public",
          });
        }

        if (REQUEST_PAUSE_MS) await sleep(REQUEST_PAUSE_MS);
      }

      state.stats.cycles += 1;
      state.stats.lastError = "";
    } catch (error) {
      state.stats.errors += 1;
      state.stats.lastError = error?.message || String(error);
      logger.warn(`[crawler] ciclo falhou: ${state.stats.lastError}`);
    } finally {
      state.running = false;
      if (rateLimited) {
        state.delay = Math.min(Math.max(state.delay, BASE_INTERVAL_MS) * 3, MAX_INTERVAL_MS);
      } else {
        state.delay = BASE_INTERVAL_MS;
      }
      state.stats.intervalMs = state.delay;
      if (!state.stopped) schedule(state.delay);
    }
  }

  function start() {
    if (!ENABLED) {
      logger.info("[crawler] desligado (ENABLE_CRAWLER=false)");
      return false;
    }
    if (!canRun) {
      logger.warn("[crawler] sem API do tracker; crawler nao iniciado");
      return false;
    }
    if (state.timer || state.running) return true;
    state.stopped = false;
    state.delay = BASE_INTERVAL_MS;
    state.stats.intervalMs = BASE_INTERVAL_MS;
    logger.info(
      `[crawler] iniciado: lote ${BATCH_SIZE} salas a cada ${BASE_INTERVAL_MS}ms` +
        (guardianBot ? "" : " (tracker API)")
    );
    schedule(1_000);
    return true;
  }

  function stop() {
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    logger.info("[crawler] parado");
  }

  function stats() {
    return {
      enabled: ENABLED,
      running: state.running,
      available: canRun,
      roomsInRotation: state.rooms.length,
      listAgeMs: state.roomsAt ? Date.now() - state.roomsAt : 0,
      batchSize: BATCH_SIZE,
      db: Boolean(db || roomCacheDb),
      cache: roomCacheStats(),
      ...state.stats,
    };
  }

  return { enabled: ENABLED, start, stop, stats };
}

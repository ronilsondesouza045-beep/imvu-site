import "dotenv/config";
import "./src/proxy.js";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { WebSocket, WebSocketServer } from "ws";
import { RadarTracker } from "./src/tracker.js";
import { safeNick } from "./src/imvu.js";
import { pushAvailable, pushPublicKey } from "./src/push.js";
import { guardianBot } from "./src/guardianBot.js";
import { listSpeakers, speakerCount } from "./src/speakerLog.js";
import { conversationStats } from "./src/conversationLog.js";
import { proxyStatus } from "./src/proxy.js";
import { initDetective } from "./src/detective.js";
import { initGuardianCommands } from "./src/guardianCommands.js";
import {
  recordTrack as recordVisitTrack,
  visitHistoryStats,
  listVisits,
  listRoomVisitors,
} from "./src/visitHistory.js";
import { initTelegramBot } from "./src/telegramBot.js";
import { CinemaService } from "./src/cinema.js";
import { startRoomIndexWorker } from "./src/roomIndex.js";
import { initCrawler } from "./src/crawler.js";
import {
  getRoomCache,
  roomCacheDb,
  closeRoomCache,
  ROOM_CACHE_TTL_MS,
} from "./src/roomCache.js";
import { SITE_URL } from "./src/site.js";
import { createChristmasGift } from "./src/christmas.js";
import {
  createGitHubStateStore,
  parseGitHubDb,
} from "./src/githubState.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 8080;
const MAX_WATCHERS = Math.max(1, Number(process.env.MAX_WATCHERS) || 20);
// Sala fixa do Guardiao: o bot entra sozinho e volta se cair.
// 394019688-1 = My Room da conta tropinha2 (Guest_tropinha2).
const AUTO_ROOM_ID = String(
  process.env.GUARDIAN_AUTO_ROOM || "394019688-1"
).trim();
const AUTO_ROOM_BASE_MS = 60_000;
const AUTO_ROOM_CHECK_MS = 5 * 60_000;
const AUTO_ROOM_MAX_MS = 10 * 60_000;
const VERSION = "1.0.0";
const log = {
  info: (...args) => console.log(new Date().toISOString(), "[info]", ...args),
  warn: (...args) => console.warn(new Date().toISOString(), "[warn]", ...args),
  error: (...args) => console.error(new Date().toISOString(), "[error]", ...args),
};

let autoRoomTimer = null;
let autoRoomRetryMs = AUTO_ROOM_BASE_MS;
let shuttingDown = false;

const tracker = new RadarTracker({
  username: process.env.IMVU_USER,
  password: process.env.IMVU_PASS,
  log,
});

// Bot do Telegram: le/grava telegram_alvos e envia alertas quando o
// tracker detecta troca de sala (hook chamado dentro do setRoom).
const telegram = initTelegramBot({ tracker, log });

// Modo Detetive: vigia alvos por dono_id e envia a fofoca apenas para a
// sala do dono correspondente.
const detective = initDetective({ tracker, guardianBot, log });

// Comandos de chat (!vigiar, !localizar, !parar, !historico) + radar
// automatico para perguntas sobre pessoas.
const commands = initGuardianCommands({ tracker, guardianBot, detective, log });

// Presente de Natal: 1 item da wishlist de ate 600 creditos por pessoa a
// cada 24h. O modulo confere saldo real do bot e so envia depois de resolver
// o nick exato no IMVU e validar o item na wishlist.
let christmasGift = null;
const christmasDbSetting = String(process.env.CHRISTMAS_DB || "").trim();
try {
  let christmasStore = null;
  let christmasDbPath =
    process.env.GUARDIAN_DB || path.join(__dirname, "data", "radar.db");

  const githubState = parseGitHubDb(christmasDbSetting);
  if (githubState) {
    const token = String(process.env.CHRISTMAS_GITHUB_TOKEN || "").trim();
    if (!token) {
      throw new Error(
        "CHRISTMAS_GITHUB_TOKEN ausente para o estado persistente do Natal."
      );
    }
    christmasStore = createGitHubStateStore({
      token,
      ...githubState,
      log,
    });
    log.info(
      `[natal] estado persistente no GitHub: ${githubState.owner}/${githubState.repo}/${githubState.path}`
    );
  } else if (christmasDbSetting) {
    christmasDbPath = christmasDbSetting;
    log.info(`[natal] estado persistente em SQLite: ${christmasDbPath}`);
  }

  christmasGift = createChristmasGift({
    store: christmasStore,
    dbPath: christmasStore ? undefined : christmasDbPath,
    maxGiftCredits: process.env.CHRISTMAS_MAX_CREDITS || 600,
    dailyBudget: process.env.CHRISTMAS_DAILY_BUDGET || 0,
    resolveNick: async (nick) => {
      try {
        const logged = await tracker.ensureLogin();
        if (!logged) {
          throw new Error(tracker.api.lastError || "login do rastreador falhou");
        }
        return await tracker.api.resolve(nick);
      } catch (error) {
        log.warn?.(
          `[natal] resolve pelo rastreador falhou (${error?.message || error}); usando o bot`
        );
        return guardianBot.resolve(nick);
      }
    },
    getWishlist: (username, maxCredits) =>
      guardianBot.wishlist({ username, maxCredits }),
    getWallet: () => guardianBot.walletStatus(),
    giveGift: (payload) => guardianBot.giveGift(payload),
    log,
  });
} catch (error) {
  log.error(`[natal] init falhou: ${error?.message || error}`);
}

tracker.onRoomChange = (track, previousRoom) => {
  commands.recordTrackedRoom(track);
  recordVisitTrack(track);
  telegram.notifyRoomChange(track, previousRoom);
  void detective
    .notifyRoomChange(track, previousRoom)
    .catch((error) => log.warn(`[detective] hook falhou: ${error?.message || error}`));
};

tracker.onRoomLeave = (track, roomId, reason) => {
  detective.notifyRoomLeave(track, roomId, reason);
};

// Modo Cinema: observa o chat classico sem entrar na sala (bot invisivel).
const cinema = new CinemaService({ tracker, log });

// Indice de salas publicas: roda em background a cada 3 min e deixa a
// busca por nick em um SELECT no SQLite.
const roomIndex = startRoomIndexWorker({ tracker, log });

// Crawler + Cache (Tier 0). Desligado por padrao; ligue com
// ENABLE_CRAWLER=true. O tracker tambem alimenta o cache on-demand.
const crawler = initCrawler({ guardianBot, tracker, db: roomCacheDb, log });
if (crawler.enabled) crawler.start();

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);

const allowedOrigins = String(process.env.CORS_ORIGIN || "*")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
  })
);
app.use(express.json({ limit: "16kb" }));

app.get("/health", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({
    ok: true,
    service: "imvu-radar-backend",
    version: VERSION,
    uptime: Math.round(process.uptime()),
    siteUrl: SITE_URL,
    proxy: proxyStatus(),
    ...tracker.stats(),
    telegram: telegram.stats(),
    cinema: cinema.stats(),
    detective: detective.stats(),
    commands: commands.stats(),
    visitHistory: visitHistoryStats(),
    autoRoom: {
      id: AUTO_ROOM_ID,
      connected: guardianBot.isConnected(AUTO_ROOM_ID),
      armed: Boolean(guardianBot.rooms.get(AUTO_ROOM_ID)?.armed),
      lastError: guardianBot.rooms.get(AUTO_ROOM_ID)?.lastError || "",
    },
    roomIndex: roomIndex.stats(),
    crawler: crawler.stats(),
    conversations: conversationStats(),
    now: Date.now(),
  });
});

const apiRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    ok: false,
    error: "Muitas requisicoes. Aguarde um instante.",
  },
});
app.use("/api", apiRateLimiter);

const roomsRateLimiter = rateLimit({
  windowMs: 60_000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    ok: false,
    error: "Muitas buscas de salas. Aguarde um instante.",
  },
});
app.use("/api/rooms", roomsRateLimiter);

app.get("/api/status", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const status = guardianBot.status();
  res.json({
    ok: true,
    bot: {
      configured: status.configured,
      loggedIn: status.loggedIn,
      connected: status.connected,
      mode: status.mode,
      aiConfigured: status.aiConfigured,
      lastError: status.lastError || "",
    },
  });
});

app.get("/api/resolve", async (req, res) => {
  const nick = safeNick(req.query.nick);
  if (!nick) {
    res.status(400).json({ error: "nick obrigatorio" });
    return;
  }
  const logged = await tracker.ensureLogin();
  if (!logged) {
    res.status(503).json({ error: tracker.api.lastError || "login falhou" });
    return;
  }
  try {
    const person = await tracker.api.resolve(nick);
    if (!person) {
      res.status(404).json({ error: "nick nao encontrado" });
      return;
    }
    res.json({ ok: true, target: person });
  } catch (error) {
    res.status(500).json({ error: error?.message || String(error) });
  }
});

// Perfil completo para o modal do site (aceita nick ou cid).
app.get("/api/perfil/:nick", async (req, res) => {
  const raw = String(req.params.nick || "").trim();
  if (!raw) {
    res.status(400).json({ error: "nick ou cid obrigatorio" });
    return;
  }
  const logged = await tracker.ensureLogin();
  if (!logged) {
    res.status(503).json({ error: tracker.api.lastError || "login falhou" });
    return;
  }
  try {
    const profile = await tracker.api.profile(raw);
    if (!profile) {
      res.status(404).json({ error: "perfil nao encontrado" });
      return;
    }
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json({ ok: true, profile });
  } catch (error) {
    res.status(500).json({ error: error?.message || String(error) });
  }
});

app.get("/api/look/:nick", async (req, res) => {
  const raw = String(req.params.nick || "").trim();
  if (!raw) {
    res.status(400).json({ error: "nick obrigatorio" });
    return;
  }
  const logged = await tracker.ensureLogin();
  if (!logged) {
    res.status(503).json({ error: tracker.api.lastError || "login falhou" });
    return;
  }
  try {
    const look = await tracker.api.extractLook(raw);
    if (!look) {
      res.status(404).json({ error: "nick nao encontrado" });
      return;
    }
    res.setHeader("Cache-Control", "public, max-age=120");
    res.json({ ok: true, ...look });
  } catch (error) {
    res.status(500).json({ error: error?.message || String(error) });
  }
});

const CHRISTMAS_STATUS = {
  already_claimed: 409,
  no_balance: 503,
  not_found: 404,
  budget: 429,
  busy: 429,
  rate_limited: 429,
  lookup_failed: 503,
  wallet_unavailable: 503,
  persistence_unavailable: 503,
  two_factor: 503,
  email_verification: 422,
  recipient_unavailable: 422,
  gift_unavailable: 422,
  gift_invalid: 422,
  gift_failed: 502,
  wishlist_empty: 409,
  wishlist_unavailable: 503,
  product_not_allowed: 409,
  limit: 429,
  auth_failed: 503,
  invalid_nick: 400,
  transfer_failed: 502,
  unknown: 502,
  error: 500,
};

app.get("/api/christmas/wishlist", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!christmasGift) {
    res.status(503).json({
      ok: false,
      code: "disabled",
      error: "O presente de Natal esta desativado no momento.",
    });
    return;
  }

  const nick = safeNick(req.query.nick);
  if (!nick) {
    res.status(400).json({
      ok: false,
      code: "invalid_nick",
      error: "Digite um nick valido.",
    });
    return;
  }

  const ip = String(req.ip || req.socket.remoteAddress || "");
  if (!allowBotAction(`natal-wishlist:${ip}`, 1_200)) {
    res.status(429).json({
      ok: false,
      code: "rate_limited",
      error: "Calma! Tente de novo em alguns segundos.",
    });
    return;
  }

  try {
    const result = await christmasGift.wishlist({ nick });
    const status = result.ok ? 200 : CHRISTMAS_STATUS[result.code] || 500;
    if (!result.ok) {
      log.info(`[natal] wishlist ${result.code} nick=${nick} ip=${ip}`);
    }
    res.status(status).json(result);
  } catch (error) {
    log.error(`[natal] wishlist falhou: ${error?.stack || error}`);
    res.status(500).json({
      ok: false,
      code: "error",
      error: "Nao consegui ler a wishlist agora. Tente novamente.",
    });
  }
});

app.post("/api/christmas/claim", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (!christmasGift) {
    res.status(503).json({
      ok: false,
      code: "disabled",
      error: "O presente de Natal esta desativado no momento.",
    });
    return;
  }

  const nick = safeNick(req.body?.nick);
  if (!nick) {
    res.status(400).json({
      ok: false,
      code: "invalid_nick",
      error: "Digite um nick valido.",
    });
    return;
  }

  const ip = String(req.ip || req.socket.remoteAddress || "");
  if (!allowBotAction(`natal:${ip}`, 2_500)) {
    res.status(429).json({
      ok: false,
      code: "rate_limited",
      error: "Calma! Tente de novo em alguns segundos.",
    });
    return;
  }

  const clientId = readClientId(req.body?.clientId);
  const productId = String(req.body?.productId || "").trim().slice(0, 64);
  const rawFingerprint = String(req.body?.fingerprint || "").trim();
  const fingerprint = /^[A-Za-z0-9_-]{6,128}$/.test(rawFingerprint)
    ? rawFingerprint
    : "";

  try {
    const result = await christmasGift.claim({
      nick,
      productId,
      ip,
      clientId,
      fingerprint,
    });
    const status = result.ok ? 200 : CHRISTMAS_STATUS[result.code] || 500;
    if (!result.ok) {
      log.info(`[natal] ${result.code} nick=${nick} ip=${ip}`);
    }
    res.status(status).json(result);
  } catch (error) {
    log.error(`[natal] claim falhou: ${error?.stack || error}`);
    res.status(500).json({
      ok: false,
      code: "error",
      error: "Nao consegui processar o presente agora. Tente novamente.",
    });
  }
});

app.get("/api/push/key", (_req, res) => {
  res.json({ enabled: pushAvailable(), key: pushPublicKey() });
});

// ---------------- Guardião de Sala (bot de companhia) ----------------

const botActionTimes = new Map();

const CLIENT_ID = /^[A-Za-z0-9_-]{8,80}$/;

function readClientId(value) {
  const id = String(value || "").trim();
  return CLIENT_ID.test(id) ? id : "";
}

function allowBotAction(key, intervalMs) {
  const now = Date.now();
  const previous = botActionTimes.get(key) || 0;
  if (now - previous < intervalMs) return false;
  botActionTimes.set(key, now);
  if (botActionTimes.size > 500) {
    const oldest = botActionTimes.keys().next().value;
    if (oldest) botActionTimes.delete(oldest);
  }
  return true;
}

const keepaliveHandler = async (_req, res) => {
  try {
    const status = await guardianBot.keepalive();
    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      status: {
        connected: status.connected,
        mode: status.mode,
        aiConfigured: status.aiConfigured,
      },
    });
  } catch (error) {
    res.status(502).json({
      ok: false,
      error: error?.message || "Falha no keepalive do Guardiao.",
    });
  }
};

app.get("/api/bot/status", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const roomId = String(req.query.roomId || "").trim();
  const clientId = readClientId(req.query.clientId);
  if (!roomId || !clientId) {
    // Sem sala e sessao informadas, não expõe sala atual, contadores ou assinatura.
    res.json({ ok: true, visible: false, status: null });
    return;
  }
  if (!/^\d+-\d+$/.test(roomId)) {
    res.status(400).json({ ok: false, error: "roomId invalido. Use o formato 123456-1." });
    return;
  }
  const status = guardianBot.statusForRoom(roomId, clientId);
  res.json({ ok: true, visible: Boolean(status), status });
});

// Quem falou com o Guardiao na sala (gravado em guardiao_falantes).
app.get("/api/bot/speakers", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const roomId = String(req.query.roomId || "").trim();
  if (!/^\d+-\d+$/.test(roomId)) {
    res.status(400).json({ ok: false, error: "roomId invalido. Use o formato 123456-1." });
    return;
  }
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  res.json({
    ok: true,
    roomId,
    total: speakerCount(roomId),
    speakers: listSpeakers(roomId, limit),
  });
});

/**
 * Localizacao on-demand para clientes REST. O caminho real do site e o
 * WebSocket `watch`, que tambem usa o Tier 0. Aqui o cache responde na hora;
 * sem cache, um cliente fake do tracker roda o fluxo normal por ate `wait` ms.
 */
function locateOnDemand(nick, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const fake = {
      id: `locate-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      track: null,
      watchGen: 0,
      lastWatchAt: 0,
      lastAlertAt: 0,
      cinemaRooms: new Set(),
      send(payload) {
        if (done || !payload) return;
        if (payload.type === "room" && payload.room?.roomId) {
          finish({
            cid: fake.track?.cid || payload.target?.cid || "",
            nick: fake.track?.nick || payload.nick || nick,
            source: payload.detectedBy || payload.room.source || "on-demand",
            roomId: payload.room.roomId,
            roomName: payload.room.name || payload.room.roomId,
            room: payload.room,
          });
          return;
        }
        if (
          payload.type === "error" &&
          ["capacity", "nick_not_found", "invalid_nick", "login_failed"].includes(payload.code)
        ) {
          finish(null);
          return;
        }
        if (payload.type === "passive_tracking") finish(null);
        if (payload.type === "status" && payload.state === "offline") finish(null);
      },
    };
    function finish(result) {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      try {
        tracker.unwatch(fake, { silent: true });
      } catch {
        /* ignora */
      }
      resolve(result || null);
    }
    timer = setTimeout(() => finish(null), timeoutMs);
    tracker.watch(fake, nick).catch(() => finish(null));
  });
}

app.get("/api/radar/history/:nick", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const nick = safeNick(req.params.nick);
  if (!nick) {
    res.status(400).json({ ok: false, error: "nick invalido" });
    return;
  }
  const hours = Math.min(Math.max(Number(req.query.hours) || 48, 1), 240);
  const limit = Math.min(Math.max(Number(req.query.limit) || 30, 1), 100);
  const rows = listVisits({ nick, hours, limit });
  const entries = rows.map((row) => {
    const seen = Date.parse(row.last_seen_at) || 0;
    return {
      roomId: row.room_id,
      roomName: row.room_name || `Sala ${row.room_id}`,
      privacy: row.privacy || "",
      enteredAt: row.entered_at,
      lastSeenAt: row.last_seen_at,
      ageMinutes: seen > 0 ? Math.max(0, Math.round((Date.now() - seen) / 60_000)) : null,
    };
  });
  res.json({ ok: true, nick, hours, entries });
});

// Raio-X de salas: perfil + salas que o radar viu a pessoa + quem estava junto.
app.get("/api/rooms/:nick", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const raw = String(req.params.nick || "").trim();
  const clean = /^\d+$/.test(raw) ? raw.slice(0, 20) : safeNick(raw);
  if (!clean) {
    res.status(400).json({ ok: false, error: "nick ou cid invalido" });
    return;
  }

  const logged = await tracker.ensureLogin();
  if (!logged) {
    res.status(503).json({ ok: false, error: tracker.api.lastError || "login falhou" });
    return;
  }

  let profile = null;
  try {
    profile = await tracker.api.profile(clean);
  } catch (error) {
    res.status(500).json({ ok: false, error: error?.message || String(error) });
    return;
  }
  if (!profile || !/^\d+$/.test(String(profile.cid || ""))) {
    res.status(404).json({ ok: false, error: "perfil nao encontrado" });
    return;
  }

  const cid = String(profile.cid);
  const hours = Math.min(Math.max(Number(req.query.hours) || 720, 1), 24 * 90);
  const rows = listVisits({ cid, hours, limit: 100 });
  const map = new Map();

  for (const row of rows) {
    const roomId = String(row.room_id || "");
    if (!/^\d+-\d+$/.test(roomId)) continue;
    const seen = Date.parse(row.last_seen_at) || 0;
    const entered = Date.parse(row.entered_at) || seen;
    const current = map.get(roomId);
    if (!current) {
      map.set(roomId, {
        roomId,
        name: String(row.room_name || ""),
        privacy: String(row.privacy || ""),
        firstSeenAt: row.entered_at || "",
        lastSeenAt: row.last_seen_at || "",
        windowStart: row.entered_at || "",
        windowEnd: row.last_seen_at || "",
        visits: 1,
        source: "radar",
      });
      continue;
    }
    current.visits += 1;
    if (seen > (Date.parse(current.lastSeenAt) || 0)) {
      current.lastSeenAt = row.last_seen_at;
      current.windowStart = row.entered_at || current.windowStart;
      current.windowEnd = row.last_seen_at;
    }
    if (entered < (Date.parse(current.firstSeenAt) || Infinity)) {
      current.firstSeenAt = row.entered_at;
    }
  }

  const trackerCid = String(tracker.api?.cid || "");
  const botCid = String(guardianBot.botCid?.() || "");
  if (cid === trackerCid || cid === botCid) {
    try {
      const recent =
        cid === trackerCid
          ? await tracker.api.recentRooms(cid)
          : await guardianBot.recentRooms?.();
      for (const room of recent || []) {
        const roomId = String(room.roomId || "");
        if (!/^\d+-\d+$/.test(roomId) || map.has(roomId)) continue;
        map.set(roomId, {
          roomId,
          name: String(room.name || ""),
          privacy: String(room.privacy || ""),
          firstSeenAt: "",
          lastSeenAt: "",
          windowStart: "",
          windowEnd: "",
          visits: 0,
          source: "imvu",
        });
      }
    } catch {
      /* sem recent_rooms */
    }
  }

  let currentRoomId = "";
  try {
    currentRoomId = await tracker.api.currentRoom(cid);
  } catch {
    currentRoomId = "";
  }
  if (!/^\d+-\d+$/.test(currentRoomId)) currentRoomId = "";
  if (!currentRoomId && cid === botCid && guardianBot.isConnected(AUTO_ROOM_ID)) {
    currentRoomId = AUTO_ROOM_ID;
  }

  const nowIso = new Date().toISOString();
  if (currentRoomId) {
    const current = map.get(currentRoomId);
    if (current) {
      current.current = true;
      if (!current.lastSeenAt) current.lastSeenAt = nowIso;
    } else {
      map.set(currentRoomId, {
        roomId: currentRoomId,
        name: "",
        privacy: "",
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        windowStart: nowIso,
        windowEnd: nowIso,
        visits: 0,
        source: "current",
        current: true,
      });
    }
  }

  const normalizeImage = (value) => {
    const text = String(value || "").trim();
    if (!text) return "";
    return text.startsWith("//") ? `https:${text}` : text;
  };

  const enrichRoom = async (room) => {
    let meta = null;
    try {
      meta = await tracker.api.roomMeta(room.roomId);
    } catch {
      meta = null;
    }
    const data = meta && !meta.restricted ? meta : {};
    const visitors =
      room.windowStart && room.windowEnd
        ? listRoomVisitors({
            roomId: room.roomId,
            excludeCid: cid,
            start: room.windowStart,
            end: room.windowEnd,
            limit: 6,
          })
        : [];
    return {
      roomId: room.roomId,
      name: room.name || data.name || `Sala ${room.roomId}`,
      image: normalizeImage(
        data.rendered_image || data.image_url || data.preview_image || ""
      ),
      privacy: room.privacy || String(data.privacy || ""),
      owner: String(data.owner_avatarname || ""),
      occupancy: Number(data.occupancy) || 0,
      capacity: Number(data.capacity) || 0,
      restricted: Boolean(meta?.restricted),
      firstSeenAt: room.firstSeenAt || "",
      lastSeenAt: room.lastSeenAt || "",
      visits: room.visits,
      current: Boolean(room.current || room.roomId === currentRoomId),
      source: room.source,
      webLink: `https://www.imvu.com/next/chat/room-${room.roomId}/`,
      visitors: visitors.map((person) => ({
        cid: String(person.cid || ""),
        nick: String(person.nick || ""),
        lastSeenAt: person.last_seen_at || "",
      })),
    };
  };

  const uniqueRooms = [...map.values()];
  const enrichLimit = 30;
  const work = uniqueRooms.slice(0, enrichLimit);
  const enriched = new Array(work.length);
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, work.length || 1) }, async () => {
      while (true) {
        const i = index++;
        if (i >= work.length) return;
        enriched[i] = await enrichRoom(work[i]);
      }
    })
  );

  const rest = uniqueRooms.slice(enrichLimit).map((room) => ({
    roomId: room.roomId,
    name: room.name || `Sala ${room.roomId}`,
    image: "",
    privacy: room.privacy || "",
    owner: "",
    occupancy: 0,
    capacity: 0,
    restricted: false,
    firstSeenAt: room.firstSeenAt || "",
    lastSeenAt: room.lastSeenAt || "",
    visits: room.visits,
    current: Boolean(room.current || room.roomId === currentRoomId),
    source: room.source,
    webLink: `https://www.imvu.com/next/chat/room-${room.roomId}/`,
    visitors: [],
  }));

  const rooms = [...enriched, ...rest].sort((a, b) => {
    const bySeen =
      (Date.parse(b.lastSeenAt) || 0) - (Date.parse(a.lastSeenAt) || 0);
    if (bySeen) return bySeen;
    return (Number(b.visits) || 0) - (Number(a.visits) || 0);
  });

  const timestamps = rooms
    .flatMap((room) => [room.firstSeenAt, room.lastSeenAt])
    .filter(Boolean)
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value));

  res.json({
    ok: true,
    profile,
    rooms,
    stats: {
      totalRooms: rooms.length,
      totalVisits: rows.length,
      firstSeenAt: timestamps.length
        ? new Date(Math.min(...timestamps)).toISOString()
        : "",
      lastSeenAt: timestamps.length
        ? new Date(Math.max(...timestamps)).toISOString()
        : "",
      currentRoomId,
      windowHours: hours,
    },
    windowHours: hours,
    generatedAt: nowIso,
    note: "O radar mostra apenas as salas que conseguiu observar.",
  });
});

app.get("/api/radar/locate/:nick", async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const nick = safeNick(req.params.nick);
  if (!nick) {
    res.status(400).json({ ok: false, error: "nick invalido" });
    return;
  }

  const cached = getRoomCache(nick, ROOM_CACHE_TTL_MS);
  if (cached) {
    res.json({
      ok: true,
      source: "cache",
      speed: "instant",
      nick,
      cid: cached.user_cid,
      roomId: cached.room_id,
      roomName: cached.room_name,
      lastSeen: cached.last_seen,
      ttlMs: ROOM_CACHE_TTL_MS,
    });
    return;
  }

  const ip = String(req.ip || req.socket.remoteAddress || "unknown");
  if (!allowBotAction(`locate:${ip}`, 1_000)) {
    res.status(429).json({ ok: false, error: "Aguarde um instante para localizar outro nick." });
    return;
  }

  const waitMs = Math.min(Math.max(Number(req.query.wait) || 15_000, 1_000), 25_000);
  const result = await locateOnDemand(nick, waitMs);
  if (!result) {
    res.status(404).json({
      ok: false,
      source: "miss",
      speed: "timeout",
      nick,
      message: "Nao encontrado agora. O cache pode estar frio; tente de novo em instantes.",
    });
    return;
  }
  res.json({
    ok: true,
    source: result.source,
    speed: result.source === "cache" ? "instant" : "normal",
    nick: result.nick,
    cid: result.cid,
    roomId: result.roomId,
    roomName: result.roomName,
    room: result.room,
  });
});

app.post("/api/bot/join", async (req, res) => {
  const roomId = String(req.body?.roomId || "").trim();
  const modo = String(req.body?.modo || "guardiao").trim().toLowerCase();
  const clientId = readClientId(req.body?.clientId);
  if (!/^\d+-\d+$/.test(roomId)) {
    res.status(400).json({ ok: false, error: "ID de sala invalido. Use o formato 123456-1." });
    return;
  }
  if (modo !== "guardiao") {
    res.status(400).json({ ok: false, error: "Modo invalido. Use modo=guardiao." });
    return;
  }
  if (!clientId) {
    res.status(400).json({ ok: false, error: "Sessao ausente. Recarregue a pagina." });
    return;
  }

  const ip = String(req.ip || req.socket.remoteAddress || "unknown");
  if (!allowBotAction(`join:${ip}`, 8_000)) {
    res.status(429).json({ ok: false, error: "Aguarde alguns segundos antes de mover o bot de novo." });
    return;
  }

  try {
    const status = await guardianBot.join(roomId, { modo, clientId });
    res.json({ ok: true, status });
  } catch (error) {
    const status = guardianBot.statusForRoom(roomId, clientId);
    const code = Number(error?.statusCode) || (status?.configured ? 502 : 503);
    res.status(code).json({
      ok: false,
      error: error?.message || "Falha ao entrar na sala.",
      status,
    });
  }
});

app.post("/api/bot/leave", async (req, res) => {
  // O Guardiao fica fixo na sala. Saida so com token de admin no .env.
  const adminToken = String(process.env.BOT_ADMIN_TOKEN || "").trim();
  const provided = String(req.get("x-admin-token") || "").trim();
  if (!adminToken || provided !== adminToken) {
    res.status(403).json({
      ok: false,
      error: "O Guardião está fixo na sala. Saída desativada.",
    });
    return;
  }

  const roomId = String(req.body?.roomId || "").trim();
  const clientId = readClientId(req.body?.clientId);
  if (!/^\d+-\d+$/.test(roomId)) {
    res.status(400).json({
      ok: false,
      error: "roomId obrigatorio no formato 123456-1.",
    });
    return;
  }
  if (!clientId) {
    res.status(400).json({ ok: false, error: "Sessao ausente. Recarregue a pagina." });
    return;
  }

  const ip = String(req.ip || req.socket.remoteAddress || "unknown");
  if (!allowBotAction(`leave:${ip}`, 2_500)) {
    res.status(429).json({ ok: false, error: "Aguarde um instante para desconectar." });
    return;
  }

  try {
    const status = await guardianBot.leave({ roomId, logout: true, clientId });
    res.json({ ok: true, status });
  } catch (error) {
    res.status(Number(error?.statusCode) || 502).json({
      ok: false,
      error: error?.message || "Falha ao desconectar o Guardiao.",
      status: guardianBot.statusForRoom(roomId, clientId),
    });
  }
});

// Ping externo (ex.: cron-job.org) para manter o Fly acordado 24h.
app.get("/api/bot/keepalive", keepaliveHandler);
app.post("/api/bot/keepalive", keepaliveHandler);

// ---------------- Modo Detetive (fofoca multi-tenant) ----------------

app.get("/api/detetive/status", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const donoId = String(req.query.donoId || "").trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(donoId)) {
    res.json({ ok: true, detectives: [] });
    return;
  }
  res.json({ ok: true, detectives: detective.listar(donoId) });
});

app.post("/api/detetive/ativar", async (req, res) => {
  const donoId = String(req.body?.donoId || "").trim();
  const salaDoDono = String(req.body?.salaDoDono || "").trim();
  const rawNick = String(req.body?.nickAlvo || "").trim();
  const nick = safeNick(rawNick);

  if (!/^[A-Za-z0-9_-]{8,80}$/.test(donoId)) {
    res.status(400).json({ ok: false, error: "donoId invalido. Recarregue a pagina." });
    return;
  }
  if (!/^\d+-\d+$/.test(salaDoDono)) {
    res.status(400).json({ ok: false, error: "Sala do dono invalida." });
    return;
  }
  if (!nick) {
    res.status(400).json({ ok: false, error: "Digite o nick de quem quer vigiar." });
    return;
  }

  const ip = String(req.ip || req.socket.remoteAddress || "unknown");
  if (!allowBotAction(`detetive:${ip}`, 3_000)) {
    res.status(429).json({ ok: false, error: "Aguarde alguns segundos antes de ativar outro detetive." });
    return;
  }

  if (!guardianBot.isConnected(salaDoDono)) {
    res.status(409).json({
      ok: false,
      error: "Ative o Guardiao nessa sala primeiro.",
    });
    return;
  }

  if (!guardianBot.isRoomOwner(salaDoDono, donoId)) {
    res.status(409).json({
      ok: false,
      error: "Ative o Guardiao nesta sala pelo mesmo navegador antes de usar o Detetive.",
    });
    return;
  }

  const logged = await tracker.ensureLogin();
  if (!logged) {
    res.status(503).json({ ok: false, error: tracker.api.lastError || "login falhou" });
    return;
  }

  const profile = await tracker.api.resolve(nick).catch(() => null);
  if (!profile?.cid) {
    res.status(404).json({ ok: false, error: "Nick nao encontrado no IMVU." });
    return;
  }

  try {
    const row = await detective.ativar({
      donoId,
      salaDoDono,
      nickAlvo: profile.username || nick,
      cidAlvo: profile.cid,
    });
    const relato = await detective.relatarAlvo(profile).catch(() => "");
    const mensagem =
      relato ||
      `🕵️ Modo Detetive ativado: vigiando ${
        profile.displayName || profile.username || nick
      }. Quando ele entrar em uma sala privada, eu aviso aqui.`;
    guardianBot.sendToRoom(salaDoDono, mensagem).catch(() => {});
    res.json({ ok: true, detective: row, mensagem });
  } catch (error) {
    res.status(500).json({ ok: false, error: error?.message || "Falha ao ativar o detetive." });
  }
});

app.post("/api/detetive/desativar", (req, res) => {
  const ip = String(req.ip || req.socket.remoteAddress || "unknown");
  if (!allowBotAction(`detetive-off:${ip}`, 1_500)) {
    res.status(429).json({ ok: false, error: "Aguarde um instante para desativar." });
    return;
  }
  const donoId = String(req.body?.donoId || "").trim();
  const id = Number(req.body?.id);
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(donoId) || !Number.isInteger(id)) {
    res.status(400).json({ ok: false, error: "Dados invalidos." });
    return;
  }
  if (!detective.desativar(donoId, id)) {
    res.status(404).json({ ok: false, error: "Detetive nao encontrado para este navegador." });
    return;
  }
  res.json({ ok: true });
});

app.get("/api/avatar", async (req, res) => {
  const url = String(req.query.u || "");
  if (!url) {
    res.status(400).json({ error: "parametro u obrigatorio" });
    return;
  }
  const image = await tracker.api.fetchImage(url);
  if (image.error) {
    res.status(image.status || 502).json({ error: image.error });
    return;
  }
  res.setHeader("Content-Type", image.contentType || "image/png");
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(image.buffer);
});

// Modo Cinema: fundo 2D da sala + roster (o chat vem pelo WebSocket).
app.get("/api/sala-2d/:roomId", async (req, res) => {
  const roomId = String(req.params.roomId || "").trim();
  if (!/^\d+-\d+$/.test(roomId)) {
    res.status(400).json({ error: "ID de sala invalido. Use o formato 123456-1." });
    return;
  }
  const logged = await tracker.ensureLogin();
  if (!logged) {
    res.status(503).json({ error: tracker.api.lastError || "login falhou" });
    return;
  }
  try {
    const [info, people, chatEnv] = await Promise.all([
      tracker.api.roomInfo(roomId).catch(() => null),
      tracker.api.roster(roomId, 0).catch(() => []),
      tracker.api.getJson(`/chat/chat-${roomId}`).catch(() => null),
    ]);
    if (!info) {
      res.status(404).json({ error: "sala nao encontrada" });
      return;
    }

    const banned = new Set([String(tracker.api.cid || "")]);
    const botCid = guardianBot.client?.rest?.cid;
    if (botCid) banned.add(String(botCid));

    const occupants = people
      .filter((person) => person?.cid && !banned.has(String(person.cid)))
      .map((person) => ({
        cid: person.cid,
        username: person.username,
        displayName: person.displayName,
        avatar: person.avatar || "",
        portrait: person.avatarPortrait || person.portrait || "",
        lookImage: person.lookImage || "",
        lookThumbnail: person.lookThumbnail || "",
        seatNumber: person.seatNumber || 0,
        isVip: Boolean(person.isVip),
        isAp: Boolean(person.isAp),
        online: Boolean(person.online),
      }));

    const chatNode = Object.values(chatEnv?.denormalized || {}).find(
      (node) => node?.data?.imq_queue
    );

    res.setHeader("Cache-Control", "no-store");
    res.json({
      ok: true,
      room: {
        roomId,
        name: info.name || `Sala ${roomId}`,
        privacy: info.privacy,
        privacyLabel: info.privacyLabel,
        is_public: info.privacy !== "private",
        owner: info.owner,
        occupancy: Math.max(Number(info.occupancy) || 0, occupants.length),
        capacity: info.capacity,
        image: info.render || info.cover || "",
        thumbnail: info.cover || "",
        chat: Boolean(chatNode?.data?.imq_queue),
        occupants,
      },
    });
  } catch (error) {
    res.status(500).json({ error: error?.message || String(error) });
  }
});

// Proxy dos assets 3D do IMVU (mesh JSON, texturas) com a sessao do bot.
app.get("/api/sala-3d/asset", async (req, res) => {
  const raw = String(req.query.url || "");
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    res.status(400).json({ error: "url invalida" });
    return;
  }
  const host = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:" ||
    (host !== "imvu.com" && !host.endsWith(".imvu.com")) ||
    !parsed.pathname.startsWith("/asset/")
  ) {
    res.status(400).json({ error: "asset nao permitido" });
    return;
  }
  const logged = await tracker.ensureLogin();
  if (!logged) {
    res.status(503).json({ error: tracker.api.lastError || "login falhou" });
    return;
  }
  try {
    const headers = { "User-Agent": "Mozilla/5.0", Accept: "*/*" };
    const cookie = tracker.api.cookieHeader();
    if (cookie) headers.Cookie = cookie;
    const upstream = await fetch(parsed.toString(), {
      headers,
      signal: AbortSignal.timeout(45_000),
    });
    if (!upstream.ok) {
      res.status(upstream.status).json({ error: `asset upstream ${upstream.status}` });
      return;
    }
    const buffer = Buffer.from(await upstream.arrayBuffer());
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "application/octet-stream");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(buffer);
  } catch (error) {
    res.status(502).json({ error: error?.message || "falha no asset" });
  }
});

// Modo Cinema 3D (experimental): shell/scene, moveis e texturas.
app.get("/api/sala-3d/:roomId", async (req, res) => {
  const roomId = String(req.params.roomId || "").trim();
  if (!/^\d+-\d+$/.test(roomId)) {
    res.status(400).json({ error: "ID de sala invalido. Use o formato 123456-1." });
    return;
  }
  const ip = String(req.ip || req.socket.remoteAddress || "");
  if (!allowBotAction(`room3d:${ip}`, 1_200)) {
    res.status(429).json({ error: "Aguarde um instante para abrir outra sala em 3D." });
    return;
  }
  const logged = await tracker.ensureLogin();
  if (!logged) {
    res.status(503).json({ error: tracker.api.lastError || "login falhou" });
    return;
  }
  try {
    const room = await tracker.api.room3d(roomId);
    if (!room) {
      res.status(404).json({ error: "sala 3D nao encontrada" });
      return;
    }
    res.setHeader("Cache-Control", "public, max-age=60");
    res.json({ ok: true, room });
  } catch (error) {
    res.status(500).json({ error: error?.message || String(error) });
  }
});

app.use(
  express.static(path.join(__dirname, "..", "frontend"), {
    extensions: ["html"],
    maxAge: "1h",
  })
);

const server = http.createServer(app);
// Sem timeout para o stream de rádio ficar aberto no IMVU.
server.requestTimeout = 0;
server.headersTimeout = 0;
server.keepAliveTimeout = 0;
server.timeout = 0;
const wss = new WebSocketServer({
  server,
  maxPayload: 16 * 1024,
  clientTracking: true,
});

let nextClientId = 1;

wss.on("connection", (ws, req) => {
  const client = {
    id: nextClientId++,
    ws,
    alive: true,
    track: null,
    cinemaRooms: new Set(),
    watchGen: 0,
    lastWatchAt: 0,
    lastAlertAt: 0,
    ip: String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || ""),
    send(payload) {
      if (ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(JSON.stringify(payload));
        return true;
      } catch {
        return false;
      }
    },
  };

  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });

  log.info(`[ws] cliente ${client.id} conectado (${client.ip})`);
  client.send({
    type: "hello",
    service: "imvu-radar",
    version: VERSION,
    status: tracker.stats(),
    at: Date.now(),
  });

  ws.on("message", async (raw) => {
    if (raw.length > 8 * 1024) {
      client.send({ type: "error", code: "message_too_large", message: "Mensagem grande demais." });
      return;
    }
    let message;
    try {
      message = JSON.parse(String(raw));
    } catch {
      client.send({ type: "error", code: "bad_json", message: "JSON invalido." });
      return;
    }
    if (!message || typeof message !== "object") return;

    switch (message.type) {
      case "watch": {
        const nick = safeNick(message.nick);
        if (!nick) {
          client.send({ type: "error", code: "invalid_nick", message: "Digite um nick valido." });
          return;
        }
        const current = tracker.stats();
        const alreadyWatching = Boolean(
          client.track &&
            String(client.track.nick || "").toLowerCase() === nick.toLowerCase()
        );
        if (!alreadyWatching && current.watchers >= MAX_WATCHERS) {
          client.send({
            type: "error",
            code: "capacity",
            message: "Servidor cheio de vigias agora. Tente em instantes.",
          });
          return;
        }
        const at = Date.now();
        if (!alreadyWatching && at - client.lastWatchAt < 1_200) {
          client.send({ type: "error", code: "rate_limit", message: "Aguarde um instante antes de vigiar outro nick." });
          return;
        }
        client.lastWatchAt = at;
        try {
          await tracker.watch(client, nick);
        } catch (error) {
          log.error(`[ws] watch falhou: ${error?.stack || error}`);
          client.send({
            type: "error",
            code: "watch_failed",
            message: "Falha ao iniciar o rastreamento.",
          });
        }
        break;
      }
      case "alert_start": {
        const at = Date.now();
        if (at - client.lastAlertAt < 3_000) {
          client.send({ type: "alert_error", code: "rate_limit", message: "Aguarde um instante para alterar os alertas." });
          break;
        }
        client.lastAlertAt = at;
        try {
          const result = await tracker.startAlert(message);
          client.send({ type: "alert_active", ...result, at: Date.now() });
        } catch (error) {
          client.send({
            type: "alert_error",
            code: "alert_failed",
            message: error?.message || "Falha ao ativar os alertas.",
          });
        }
        break;
      }
      case "alert_stop":
        tracker.stopAlert(message);
        client.send({ type: "alert_stopped", at: Date.now() });
        break;
      case "alert_test":
        tracker.testAlert(message);
        break;
      case "cinema_join": {
        try {
          await cinema.join(client, message.roomId);
        } catch (error) {
          client.send({
            type: "cinema_error",
            roomId: String(message.roomId || ""),
            message: error?.message || "Falha ao iniciar o Modo Cinema.",
          });
        }
        break;
      }
      case "cinema_leave":
        cinema.leave(client, message.roomId);
        break;
      case "stop":
        tracker.unwatch(client);
        break;
      case "ping":
        client.send({ type: "pong", at: Date.now() });
        break;
      default:
        client.send({ type: "error", code: "unknown_type", message: "Tipo de mensagem desconhecido." });
        break;
    }
  });

  ws.on("close", () => {
    cinema.leaveAll(client);
    tracker.unwatch(client, { silent: true });
    log.info(`[ws] cliente ${client.id} desconectado`);
  });

  ws.on("error", (error) => {
    log.warn(`[ws] erro cliente ${client.id}: ${error?.message || error}`);
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      /* ignora */
    }
  }
}, 30_000);

/**
 * Mantem o Guardiao na sala fixa. Se o login/join falhar (ex.: IMVU 429),
 * tenta de novo com backoff e nunca derruba o resto do backend.
 */
async function autoRoomTick() {
  autoRoomTimer = null;
  if (shuttingDown || !/^\d+-\d+$/.test(AUTO_ROOM_ID)) return;

  const state = guardianBot.rooms?.get?.(AUTO_ROOM_ID);
  const blockedFor = Number(guardianBot.loginBlockedUntil || 0) - Date.now();
  let delay = AUTO_ROOM_CHECK_MS;

  if (state?.armed || guardianBot.isConnected(AUTO_ROOM_ID)) {
    autoRoomRetryMs = AUTO_ROOM_BASE_MS;
  } else if (blockedFor > 0) {
    // O IMVU pediu pausa no login: nao insiste e acorda quando liberar.
    delay = Math.max(AUTO_ROOM_BASE_MS, blockedFor);
    log.warn(
      `[guardian] auto-join em espera por rate limit; nova tentativa em ${Math.round(
        delay / 1000
      )}s`
    );
  } else {
    try {
      await guardianBot.join(AUTO_ROOM_ID, {
        modo: "guardiao",
        ownerClientId: "system",
      });
      autoRoomRetryMs = AUTO_ROOM_BASE_MS;
      log.info(`[guardian] auto-join: bot na sala fixa ${AUTO_ROOM_ID}`);
    } catch (error) {
      delay = autoRoomRetryMs;
      autoRoomRetryMs = Math.min(autoRoomRetryMs * 2, AUTO_ROOM_MAX_MS);
      log.warn(
        `[guardian] auto-join ${AUTO_ROOM_ID} falhou: ${
          error?.message || error
        } (proxima tentativa em ${Math.round(delay / 1000)}s)`
      );
    }
  }

  if (!shuttingDown) {
    autoRoomTimer = setTimeout(() => {
      void autoRoomTick();
    }, delay);
    autoRoomTimer.unref?.();
  }
}

function shutdown(signal) {
  log.info(`[server] ${signal} recebido, encerrando...`);
  shuttingDown = true;
  if (autoRoomTimer) {
    clearTimeout(autoRoomTimer);
    autoRoomTimer = null;
  }
  clearInterval(heartbeat);
  try {
    wss.close();
  } catch {
    /* ignora */
  }
  detective.stop();
  crawler.stop();
  roomIndex.stop();
  tracker.destroy();
  cinema.shutdown();
  telegram.stop();
  void guardianBot.shutdown().catch(() => {});
  closeRoomCache();
  christmasGift?.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("uncaughtException", (error) => {
  log.error(`[server] uncaughtException: ${error?.stack || error}`);
});
process.on("unhandledRejection", (error) => {
  log.error(`[server] unhandledRejection: ${error?.stack || error}`);
});

server.listen(PORT, () => {
  log.info(`[server] IMVU Radar backend v${VERSION} em http://localhost:${PORT}`);
  log.info(`[server] WebSocket no mesmo host/porta · max watchers ${MAX_WATCHERS}`);
  log.info(`[server] Telegram bot: ${telegram.enabled ? "ativo" : "desligado (sem token)"}`);
  guardianBot
    .resume()
    .catch((error) => {
      log.warn(`[guardian] resume falhou: ${error?.message || error}`);
    })
    .finally(() => {
      void autoRoomTick();
    });
});

// Modo Cinema 3D: hotfix de overlay (deploy 2026-11-27).

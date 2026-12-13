import "dotenv/config";
import { Client, User } from "@imvu/client";
import { Bot } from "@imvu/bot";
import {
  gerarResposta,
  podeResponder,
  registrarResposta,
  hidratarHistorico,
  COOLDOWN_MS,
  isAiConfigured,
  isTavilyConfigured,
  aiModelName,
} from "./aiEngine.js";
import { pickWelcomeJoke, pickFarewellJoke } from "./roomJokes.js";
import {
  ensureSubscription,
  getSubscription,
  isSubscriptionActive,
  setGuardianRoom,
  clearGuardianRoom,
  listGuardianRooms,
} from "./subscriptions.js";
import { parseRecentRoomsEnvelope } from "./imvu.js";
import { recordSpeaker } from "./speakerLog.js";
import {
  recordConversation,
  loadConversation,
} from "./conversationLog.js";

/**
 * Guardião de Sala multi-sala.
 *
 * Um único Client/Bot (uma conta) mantém várias BotRooms ao mesmo tempo.
 * O @imvu/bot cuida de presença, keepalive, rate limit por sala/conta,
 * joins escalonados e rejoin. Aqui ficam as regras do Guardião: IA,
 * boas-vindas, outfit, assinatura e eventos para o Modo Detetive.
 */

const clean = (value) => String(value ?? "").trim();

function creditTransferFault(code, message, cause) {
  const error = new Error(message);
  error.name = "CreditTransferFault";
  error.code = code;
  if (cause) error.cause = cause;
  return error;
}

const PLACEHOLDERS = new Set([
  "seu_email_do_bot@gmail.com",
  "sua_senha_do_bot",
  "nome_do_bot",
]);

const isPlaceholder = (value) => {
  const normalized = clean(value).toLowerCase();
  return !normalized || PLACEHOLDERS.has(normalized);
};

const MIN_SEND_INTERVAL_MS = Math.max(
  1_000,
  Number(process.env.BOT_SEND_INTERVAL_MS) || 1_500
);
const MAX_CHAT_TEXT = 400;
const WELCOME_COOLDOWN_MS = 60_000;
const FAREWELL_COOLDOWN_MS = 60_000;
const SUBSCRIPTION_CHECK_MS = 60_000;
const REJOIN_BASE_DELAY_MS = 15_000;
const REJOIN_MAX_DELAY_MS = 5 * 60_000;
const ROOM_ID = /^\d+-\d+$/;
const CLIENT_ID = /^[A-Za-z0-9_-]{8,80}$/;

function roomConflictError(message) {
  const error = new Error(message);
  error.statusCode = 409;
  return error;
}

// O @imvu/client envia POST {} em /participants; o IMVU exige o id.
// O patch é aplicado uma única vez por Client para funcionar com joins
// concorrentes em várias salas.
const patchedClients = new WeakSet();

function patchParticipantJoin(client) {
  if (!client || patchedClients.has(client)) return;
  const originalRequest = client.request.bind(client);

  client.request = function patchedRequest(url, options = {}) {
    const method = String(options.method || "GET").toUpperCase();
    const cleanUrl = String(url).split("?")[0].replace(/\/+$/, "");
    const data = options.data;
    const emptyData =
      !data ||
      (typeof data === "object" &&
        !Array.isArray(data) &&
        Object.keys(data).length === 0);

    if (method === "POST" && cleanUrl.endsWith("/participants") && emptyData) {
      return originalRequest(url, {
        ...options,
        data: { id: `https://api.imvu.com/user/user-${client.rest.cid}` },
      });
    }
    return originalRequest(url, options);
  };

  patchedClients.add(client);
}

// Mensagens em que o IMQ/servidor recusa a fala porque a sessão de chat
// morreu por baixo (participante removido, cookie velho, socket reautenticado).
const DEAD_SESSION_RE =
  /not_allowed_to_perform_operation|not authenticated|not authorized|chat session is closed|participant.*(?:not found|missing|invalid)/i;

export function isDeadSessionError(message) {
  return DEAD_SESSION_RE.test(String(message || ""));
}

// O @imvu/bot resolve o autor de CADA mensagem via REST antes de emitir
// `message`. Se esse GET falhar (rede/oscilação), a mensagem é descartada e o
// Guardião nem fica sabendo que alguém falou com ele. Este patch mantém o chat
// vivo: usa o participante da sala ou um User mínimo quando o perfil não vier.
const patchedUserFetch = new WeakSet();

export function patchUserFetch(client, bot) {
  if (!client?.users || patchedUserFetch.has(client)) return;
  const originalFetch = client.users.fetch.bind(client.users);

  client.users.fetch = async function patchedFetch(id, options) {
    const key = String(id || "");
    try {
      return await originalFetch(id, options);
    } catch (error) {
      const cached = client.users.resolve(key);
      if (cached) return cached;

      for (const room of bot?.rooms?.values?.() || []) {
        const participant = room.participant?.(key);
        if (!participant) continue;
        const source = participant.user;
        const user = new User(client);
        user._id = key;
        user.username = String(source?.username || "");
        user.displayName = String(source?.displayName || "");
        return user;
      }

      // Uma segunda chance para falhas passageiras de rede.
      try {
        await new Promise((resolve) => setTimeout(resolve, 350));
        return await originalFetch(id, options);
      } catch {
        const user = new User(client);
        user._id = key;
        return user;
      }
    }
  };

  patchedUserFetch.add(client);
}

class GuardianBot {
  constructor() {
    this.client = null;
    this.bot = null;
    this.loginPromise = null;
    this.loginBlockedUntil = 0;
    this.loginFailures = 0;
    this.recentRoomsCache = new Map();
    this.username = "";
    this.botDisplayName = "";
    this.lastError = "";
    this.rooms = new Map();
    this.joiningRooms = new Map();
    // Pares (sala:cid) cuja memoria ja foi reposta do SQLite neste processo.
    this.hydratedConversations = new Set();
    this.onParticipantEvent = null;
    // Callbacks injetados pelo roteador de comandos (server.js).
    this.onCommand = null;
    this.onRadarQuery = null;
    this.watchdog = null;
    this.stopping = false;
    this.startWatchdog();
  }

  credentials() {
    const username = clean(process.env.BOT_USERNAME);
    const email = clean(process.env.BOT_EMAIL);
    const password = clean(process.env.BOT_PASSWORD);
    const validUsername = !isPlaceholder(username) ? username : "";
    const validEmail = !isPlaceholder(email) ? email : "";
    const validPassword = !isPlaceholder(password) ? password : "";

    return {
      username: validUsername,
      email: validEmail,
      password: validPassword,
      configured: Boolean(validPassword && (validUsername || validEmail)),
    };
  }

  botCid() {
    return String(this.client?.rest?.cid || "");
  }

  /** Salas recentes da conta do bot (o IMVU só expõe para a própria conta). */
  async recentRooms(ttl = 120_000) {
    const cid = this.botCid();
    if (!/^\d+$/.test(cid) || !this.client?.authenticated) return [];
    const cached = this.recentRoomsCache.get(cid);
    if (cached && Date.now() - cached.at < ttl) return cached.rooms;

    try {
      const env = await this.client.request(
        `https://api.imvu.com/user/user-${cid}/recent_rooms`
      );
      const rooms = parseRecentRoomsEnvelope(env);
      this.recentRoomsCache.set(cid, { at: Date.now(), rooms });
      if (this.recentRoomsCache.size > 20) {
        const oldest = this.recentRoomsCache.keys().next().value;
        if (oldest) this.recentRoomsCache.delete(oldest);
      }
      return rooms;
    } catch (error) {
      console.warn(
        `[guardian] recent_rooms do bot falhou: ${error?.message || error}`
      );
      return [];
    }
  }

  botNames() {
    const names = [this.username, "Guardião", "Guardiao"];
    if (this.username) names.push(this.username.replace(/\d+$/, ""));

    for (const room of this.bot?.rooms?.values?.() || []) {
      const self = room.participant?.(this.botCid());
      if (!self?.user) continue;
      names.push(self.user.displayName, self.user.username);
      break;
    }

    names.push(this.botDisplayName);
    return [...new Set(names.map(clean).filter(Boolean))];
  }

  mentionName() {
    return clean(this.username) || clean(this.botDisplayName) || "Guardião";
  }

  isAddressed(text) {
    const normalized = String(text || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
    if (!normalized) return false;

    return this.botNames().some((name) => {
      const normalizedName = String(name || "")
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .trim();
      if (!normalizedName) return false;
      const escaped = normalizedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(
        `(^|[^a-z0-9_])${escaped}([^a-z0-9_]|$)`,
        "i"
      ).test(normalized);
    });
  }

  attachBot(bot) {
    bot.on("message", (message) => {
      this.onMessage(message).catch((error) => {
        const roomId = String(message?.source?.id || "");
        this.setRoomError(roomId, error);
        console.warn(`[guardian] IA falhou: ${error?.message || error}`);
      });
    });

    bot.on("participantJoin", (participant, room) => {
      this.onJoin(room.id, participant);
    });

    bot.on("participantLeave", (event, room) => {
      this.onParticipantLeave(room.id, event);
    });

    // participantUpdate traz outfit/seat; nenhum dos dois é evento de
    // entrada/saída e o Detetive não deve avisar movimento de assento.

    bot.on("roomLeave", (room, reason) => {
      this.onRoomLeave(room.id, reason);
    });

    bot.on("roomRejoin", (room) => {
      this.onRoomRejoin(room.id);
    });

    bot.on("booted", (room, by) => {
      this.onBooted(room.id, by);
    });

    bot.on("error", (error, source) => {
      const roomId = String(source?.id || "");
      this.setRoomError(roomId, error);
      console.warn(`[guardian] erro no bot: ${error?.message || error}`);
    });
  }

  createState(botRoom, ownerClientId = "") {
    return {
      roomId: botRoom.id,
      roomName: botRoom.name || botRoom.id,
      ownerClientId: clean(ownerClientId),
      armed: true,
      joining: false,
      rejoining: false,
      joinedAt: Date.now(),
      welcomeCount: 0,
      replyCount: 0,
      lastWelcomeAt: 0,
      lastReplyAt: 0,
      welcomed: new Map(),
      farewelled: new Map(),
      events: [],
      subscription: null,
      lastError: "",
      rejoinTimer: null,
      rejoinAttempts: 0,
      mode: "guardiao",
      context: {
        roomId: botRoom.id,
        name: botRoom.name || botRoom.id,
        owner: clean(botRoom.room?.ownerUsername),
        privacy: String(botRoom.room?.privacy || ""),
        occupants: new Map(),
        count: 0,
        updatedAt: 0,
      },
    };
  }

  async ensureBot() {
    if (this.client?.authenticated && this.bot) return this.bot;
    if (this.loginPromise) return this.loginPromise;

    const blockedFor = Number(this.loginBlockedUntil || 0) - Date.now();
    if (blockedFor > 0) {
      const seconds = Math.ceil(blockedFor / 1000);
      this.lastError = `Login do bot em espera por rate limit (${seconds}s).`;
      throw new Error(this.lastError);
    }

    const credentials = this.credentials();
    if (!credentials.configured) {
      throw new Error(
        "Bot nao configurado. Preencha BOT_USERNAME (ou BOT_EMAIL) e BOT_PASSWORD no backend/.env."
      );
    }

    const trackerUser = clean(process.env.IMVU_USER);
    const allowSameAccount = /^(1|true|yes|on)$/i.test(
      String(process.env.BOT_ALLOW_SAME_ACCOUNT || "").trim()
    );
    if (
      !allowSameAccount &&
      credentials.username &&
      trackerUser &&
      credentials.username.toLowerCase() === trackerUser.toLowerCase()
    ) {
      throw new Error(
        "A conta do bot e a mesma do rastreador (IMVU_USER). Use uma conta separada para o bot ou defina BOT_ALLOW_SAME_ACCOUNT=1."
      );
    }

    const candidates = [
      ...new Set([credentials.username, credentials.email].filter(Boolean)),
    ];

    this.loginPromise = (async () => {
      let lastError = null;
      let blocked = false;
      for (const loginName of candidates) {
        const client = new Client();
        try {
          await client.login(loginName, credentials.password);
          patchParticipantJoin(client);

          const bot = new Bot({
            client,
            prefix: "!",
            admins: [process.env.ADMIN_CID].filter(Boolean),
            help: false,
            ims: false,
            joinInterval: 1_500,
            maxQueue: 20,
            rateLimit: { messages: 1, perMs: MIN_SEND_INTERVAL_MS },
            globalRateLimit: { messages: 20, perMs: 10_000 },
            rejoin: { afterBoot: false, delays: [5_000, 15_000, 60_000] },
            join: {
              observeParticipants: true,
              ignoreOwnMessages: true,
              leaveWhenBooted: true,
              keepAliveInterval: 45_000,
            },
          });
          patchUserFetch(client, bot);
          this.attachBot(bot);

          this.client = client;
          this.bot = bot;
          this.username = loginName;
          this.lastError = "";
          this.loginFailures = 0;
          this.loginBlockedUntil = 0;
          console.log(`[guardian] login ok (${loginName})`);
          return bot;
        } catch (error) {
          lastError = error;
          const message = String(error?.message || error);
          console.warn(`[guardian] login falhou (${loginName}): ${message}`);
          try {
            await client.logout();
          } catch {
            /* ignora */
          }
          if (/\b429\b|too many attempts|rate limit|resource exhausted/i.test(message)) {
            this.scheduleLoginBackoff();
            blocked = true;
            break;
          }
        }
      }

      if (blocked) {
        const seconds = Math.max(
          1,
          Math.ceil((Number(this.loginBlockedUntil) - Date.now()) / 1000)
        );
        this.lastError = `Login do bot bloqueado por rate limit do IMVU. Nova tentativa em ${seconds}s.`;
        throw new Error(this.lastError);
      }

      this.lastError =
        "Login do bot falhou. Confira BOT_USERNAME/BOT_EMAIL e BOT_PASSWORD.";
      throw new Error(
        `${this.lastError}${lastError?.message ? ` (${lastError.message})` : ""}`
      );
    })().finally(() => {
      this.loginPromise = null;
    });

    return this.loginPromise;
  }

  async walletStatus() {
    await this.ensureBot();
    if (!this.client?.authenticated) throw new Error("Bot nao conectado.");
    return this.client.account.wallet.status();
  }

  async giveCredits({ username, amount, transactionId } = {}) {
    const preflight = (message) => {
      const error = new Error(message);
      error.code = "CREDIT_PREFLIGHT";
      return error;
    };

    try {
      await this.ensureBot();
    } catch (error) {
      throw preflight(error?.message || "Bot nao conectado.");
    }
    if (!this.client?.authenticated) throw preflight("Bot nao conectado.");

    const to = clean(username);
    const value = Math.floor(Number(amount));
    const tx = clean(transactionId);
    if (!to) throw preflight("Username do destinatario ausente.");
    if (!Number.isFinite(value) || value < 1) {
      throw preflight("Valor de creditos invalido.");
    }
    if (!tx) throw preflight("Transaction ID ausente.");

    let recipientId = "";
    try {
      recipientId = clean(await this.client.utils.id(to, true));
    } catch (error) {
      throw creditTransferFault(
        "recipient_not_found",
        `Nao encontrei o usuario ${to} no IMVU.`,
        error
      );
    }
    if (!recipientId) {
      throw creditTransferFault(
        "recipient_not_found",
        `Nao encontrei o usuario ${to} no IMVU.`
      );
    }

    const giverId = clean(
      this.client.rest?.cid || this.client.account?.id || ""
    );
    if (!giverId) throw preflight("ID da conta do bot indisponivel.");

    // Endpoint normal do site (Next Gift), nao o gateway de reseller.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const result = await this.client.request(`/user/user-${giverId}/gifts`, {
        method: "POST",
        signal: controller.signal,
        data: {
          message: "",
          is_thank_you: false,
          txn_id: tx,
          type: 0,
          credit_amount: value,
          id: `https://api.imvu.com/user/user-${recipientId}`,
        },
      });
      const preview = Array.isArray(result)
        ? result.map((item) => String(item)).join(" | ").slice(0, 300)
        : String(JSON.stringify(result)).slice(0, 300);
      console.log(
        `[guardian] creditos enviados: ${value} -> ${to} (${tx}) ${preview}`
      );
      return result;
    } catch (error) {
      const apiCode = clean(
        error?.apiCode ||
          error?.response?.api_error_code ||
          error?.body?.api_error_code ||
          ""
      ).toLowerCase();
      const text = `${apiCode} ${String(error?.message || "")}`.toLowerCase();

      if (/user_gift-204|transferring credits.*(not available|unavailable)/.test(text)) {
        throw creditTransferFault(
          "recipient_unavailable",
          "O IMVU nao esta liberando o recebimento de creditos para essa conta agora.",
          error
        );
      }
      if (/email|e-mail|verif/.test(text)) {
        throw creditTransferFault(
          "recipient_email_unverified",
          "O destinatario precisa verificar o e-mail no IMVU antes de receber creditos.",
          error
        );
      }
      if (/insufficient|not enough|sem saldo|no credits/.test(text)) {
        throw creditTransferFault(
          "insufficient_credits",
          "O bot ficou sem saldo para esse envio.",
          error
        );
      }
      if (
        /not found|no users|unknown user|invalid.*user|user.*not found|invalid.*recipient/.test(
          text
        )
      ) {
        throw creditTransferFault(
          "recipient_not_found",
          `Nao encontrei o usuario ${to} no IMVU.`,
          error
        );
      }
      if (/24 hours|limit|too many|exceeded|transfer.*blocked/.test(text)) {
        throw creditTransferFault(
          "rate_limited",
          "O IMVU limitou a transferencia agora.",
          error
        );
      }
      if (/2fa|two.factor|two factor/.test(text)) {
        throw creditTransferFault(
          "two_factor",
          "O envio de creditos do bot esta bloqueado por 2FA.",
          error
        );
      }
      if (/password|login|credentials|auth/.test(text)) {
        throw creditTransferFault(
          "auth_failed",
          "O IMVU recusou as credenciais do bot.",
          error
        );
      }
      if (error?.name === "AbortError") {
        throw creditTransferFault(
          "transfer_failed",
          "O envio demorou demais para responder.",
          error
        );
      }
      throw creditTransferFault(
        "transfer_failed",
        String(error?.message || "O IMVU recusou o envio do presente."),
        error
      );
    } finally {
      clearTimeout(timer);
    }
  }

  async resolve(username) {
    await this.ensureBot();
    if (!this.client?.authenticated) throw new Error("Bot nao conectado.");

    const nick = clean(username);
    if (!nick) return null;

    let recipientId = "";
    try {
      recipientId = clean(await this.client.utils.id(nick, true));
    } catch (error) {
      if (
        /no users|not found|unknown user|does not exist/i.test(
          String(error?.message || "")
        )
      ) {
        return null;
      }
      throw error;
    }
    if (!recipientId) return null;

    const user = await this.client.users.fetch(recipientId, { force: true });
    if (!user) return null;
    return {
      cid: recipientId,
      username: clean(user.username || nick),
      displayName: clean(user.displayName || user.username || nick),
    };
  }

  async wishlist({ username, maxCredits = 600, limit = 100 } = {}) {
    await this.ensureBot();
    if (!this.client?.authenticated) throw new Error("Bot nao conectado.");

    const to = clean(username);
    if (!to) throw new Error("Username do destinatario ausente.");

    let recipientId = "";
    try {
      recipientId = clean(await this.client.utils.id(to, true));
    } catch (error) {
      throw creditTransferFault(
        "recipient_not_found",
        `Nao encontrei o usuario ${to} no IMVU.`,
        error
      );
    }
    if (!recipientId) {
      throw creditTransferFault(
        "recipient_not_found",
        `Nao encontrei o usuario ${to} no IMVU.`
      );
    }

    const user = await this.client.users.fetch(recipientId, { force: true });
    if (!user) {
      throw creditTransferFault(
        "recipient_not_found",
        `Nao encontrei o usuario ${to} no IMVU.`
      );
    }

    const max = Math.max(
      1,
      Math.min(100_000, Math.floor(Number(maxCredits) || 600))
    );
    const pageSize = Math.max(
      1,
      Math.min(200, Math.floor(Number(limit) || 100))
    );
    const wishlist = await user.wishlist();
    const items = await wishlist.page({ offset: 0, limit: pageSize });

    const normalized = items
      .map((item) => {
        const listPrice = Number(item.price);
        const salePrice = Number(item.discountPrice);
        const price =
          Number.isFinite(salePrice) && salePrice >= 0
            ? salePrice
            : listPrice;
        return {
          id: clean(item.id),
          name: clean(item.name, 120),
          price: Number.isFinite(price) ? price : -1,
          listPrice: Number.isFinite(listPrice) ? listPrice : -1,
          image: clean(item.image, 500),
          page: clean(item.page, 500),
          isPurchasable: item.isPurchasable !== false,
        };
      })
      .filter(
        (item) =>
          item.id &&
          item.isPurchasable &&
          item.price > 0 &&
          item.price <= max
      );

    return {
      ok: true,
      id: recipientId,
      username: clean(user.username || to),
      displayName: clean(user.displayName),
      maxCredits: max,
      items: normalized,
    };
  }

  async giveGift({ username, productId, message = "", transactionId } = {}) {
    const preflight = (messageText) => {
      const error = new Error(messageText);
      error.code = "CREDIT_PREFLIGHT";
      return error;
    };

    try {
      await this.ensureBot();
    } catch (error) {
      throw preflight(error?.message || "Bot nao conectado.");
    }
    if (!this.client?.authenticated) throw preflight("Bot nao conectado.");

    const to = clean(username);
    const rawProduct = clean(productId);
    const tx = clean(transactionId);
    const id = Number(rawProduct);
    if (!to) throw preflight("Username do destinatario ausente.");
    if (!Number.isFinite(id) || id < 1) {
      throw preflight("ID do presente invalido.");
    }
    if (!tx) throw preflight("Transaction ID ausente.");

    let recipientId = "";
    try {
      recipientId = clean(await this.client.utils.id(to, true));
    } catch (error) {
      throw creditTransferFault(
        "recipient_not_found",
        `Nao encontrei o usuario ${to} no IMVU.`,
        error
      );
    }
    if (!recipientId) {
      throw creditTransferFault(
        "recipient_not_found",
        `Nao encontrei o usuario ${to} no IMVU.`
      );
    }

    const giverId = clean(
      this.client.rest?.cid || this.client.account?.id || ""
    );
    if (!giverId) throw preflight("ID da conta do bot indisponivel.");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const result = await this.client.request(`/user/user-${giverId}/gifts`, {
        method: "POST",
        signal: controller.signal,
        data: {
          id: `https://api.imvu.com/user/user-${recipientId}`,
          product_id: id,
          is_thank_you: false,
          txn_id: tx,
          type: 1,
          message: clean(message, 200),
        },
      });
      console.log(
        `[guardian] presente enviado: product=${id} -> ${to} (${tx})`
      );
      return result;
    } catch (error) {
      const apiCode = clean(
        error?.apiCode ||
          error?.response?.api_error_code ||
          error?.body?.api_error_code ||
          ""
      ).toLowerCase();
      const text = `${apiCode} ${String(error?.message || "")}`.toLowerCase();

      if (/insufficient|not enough|sem saldo|no credits/.test(text)) {
        throw creditTransferFault(
          "insufficient_credits",
          "O bot ficou sem saldo para enviar esse presente.",
          error
        );
      }
      if (/not found|no users|unknown user|invalid.*user|user.*not found/.test(text)) {
        throw creditTransferFault(
          "recipient_not_found",
          `Nao encontrei o usuario ${to} no IMVU.`,
          error
        );
      }
      if (/not giftable|already owned|recipient.*restricted|gift.*unavailable|user_gift-204/.test(text)) {
        throw creditTransferFault(
          "gift_unavailable",
          "O IMVU nao esta liberando esse presente para essa conta agora.",
          error
        );
      }
      if (/validation|product_id|invalid.*product/.test(text)) {
        throw creditTransferFault(
          "gift_invalid",
          "Esse item da wishlist nao pode ser enviado agora.",
          error
        );
      }
      if (/24 hours|limit|too many|exceeded|transfer.*blocked/.test(text)) {
        throw creditTransferFault(
          "rate_limited",
          "O IMVU limitou o envio agora.",
          error
        );
      }
      if (/2fa|two.factor|two factor/.test(text)) {
        throw creditTransferFault(
          "two_factor",
          "O envio do bot esta bloqueado por 2FA.",
          error
        );
      }
      if (/password|login|credentials|auth/.test(text)) {
        throw creditTransferFault(
          "auth_failed",
          "O IMVU recusou as credenciais do bot.",
          error
        );
      }
      if (error?.name === "AbortError") {
        throw creditTransferFault(
          "gift_failed",
          "O envio demorou demais para responder.",
          error
        );
      }
      throw creditTransferFault(
        "gift_failed",
        String(error?.message || "O IMVU recusou o envio do presente."),
        error
      );
    } finally {
      clearTimeout(timer);
    }
  }

  scheduleLoginBackoff() {
    this.loginFailures += 1;
    const delay = Math.min(
      5 * 60_000 * 2 ** (this.loginFailures - 1),
      60 * 60_000
    );
    this.loginBlockedUntil = Date.now() + delay;
    console.warn(
      `[guardian] rate limit no login; pausando ${Math.round(delay / 1000)}s`
    );
  }

  async join(
    roomId,
    {
      modo = "guardiao",
      resume = false,
      rejoin = false,
      clientId = "",
      ownerClientId = "",
    } = {}
  ) {
    const id = clean(roomId);
    const requester = clean(clientId);
    if (!ROOM_ID.test(id)) {
      throw new Error("ID de sala invalido. Use o formato 123456-1.");
    }
    if (modo !== "guardiao") {
      throw new Error("Modo invalido. Use modo=guardiao.");
    }
    if (requester && !CLIENT_ID.test(requester)) {
      throw new Error("Sessao invalida. Recarregue a pagina.");
    }
    if (this.stopping) {
      throw new Error("O Guardiao esta encerrando. Tente novamente em instantes.");
    }

    const state = this.rooms.get(id);
    const owner = clean(state?.ownerClientId);
    const ownedByOther = Boolean(owner && requester && owner !== requester);
    if (!resume && !rejoin) {
      if (ownedByOther) {
        // Sala ativa: so a sessao dona controla. Sala expirada/desligada
        // pode ser ativada por outro navegador.
        if (state?.armed || isSubscriptionActive(id)) {
          throw roomConflictError(
            "Essa sala ja esta com o Guardiao ativo em outro navegador. Desligue por la ou aguarde a assinatura expirar."
          );
        }
        state.ownerClientId = requester;
      } else if (!owner && requester && state) {
        state.ownerClientId = requester;
      }
    }

    const pending = this.joiningRooms.get(id);
    if (pending) {
      if (requester && pending.ownerClientId && pending.ownerClientId !== requester) {
        throw roomConflictError(
          "Essa sala esta sendo ativada em outro navegador. Tente novamente em instantes."
        );
      }
      return pending;
    }

    const current = this.bot?.rooms.get(id);
    if (state?.armed && current && !current.session.closed) {
      this.clearRejoin(id);
      state.joining = false;
      state.rejoining = false;
      state.lastError = "";
      const forcedOwner = clean(ownerClientId);
      if (forcedOwner) state.ownerClientId = forcedOwner;
      else if (!state.ownerClientId && requester) state.ownerClientId = requester;
      if (!resume) state.subscription = ensureSubscription(id);
      setGuardianRoom(id, state.ownerClientId || "");
      return this.statusForRoom(id, requester);
    }

    if (resume && !isSubscriptionActive(id)) {
      clearGuardianRoom(id);
      this.rooms.delete(id);
      throw new Error("Assinatura expirada; Guardiao nao retomou a sala.");
    }

    const promise = this.doJoin(id, {
      resume,
      rejoin,
      clientId: requester,
      ownerClientId: clean(ownerClientId),
    });
    promise.ownerClientId = requester || clean(ownerClientId) || owner;
    this.joiningRooms.set(id, promise);
    try {
      return await promise;
    } finally {
      if (this.joiningRooms.get(id) === promise) this.joiningRooms.delete(id);
    }
  }

  async doJoin(
    id,
    { resume = false, rejoin = false, clientId = "", ownerClientId = "" } = {}
  ) {
    const previous = this.rooms.get(id);
    const requester = clean(clientId);
    const persistedOwner = clean(ownerClientId);
    const previousOwner = clean(previous?.ownerClientId);
    const nextOwner = persistedOwner || previousOwner || (resume || rejoin ? "" : requester);
    this.clearRejoin(id);
    if (previous) {
      previous.joining = true;
      previous.lastError = "";
    }

    try {
      const bot = await this.ensureBot();
      if (this.stopping) throw new Error("O Guardiao esta encerrando.");

      // Se uma sessão antiga ficou fechada no mapa do Bot (rejoin em curso),
      // remove antes de abrir uma nova; bot.join() devolveria a sala fechada.
      const stale = bot.rooms.get(id);
      if (stale?.session.closed) {
        await bot.leave(id).catch(() => {});
      }

      const botRoom = await bot.join(id);
      if (!botRoom || botRoom.session.closed) {
        throw new Error("O chat da sala fechou logo apos a entrada.");
      }

      const subscription = resume
        ? getSubscription(id)
        : ensureSubscription(id);

      if (resume && !subscription?.active) {
        await bot.leave(id).catch(() => {});
        clearGuardianRoom(id);
        this.rooms.delete(id);
        throw new Error("Assinatura expirada; Guardiao nao retomou a sala.");
      }

      const next = previous || this.createState(botRoom, nextOwner);
      if (!next.ownerClientId && nextOwner) next.ownerClientId = nextOwner;
      const wasArmed = Boolean(previous?.armed);
      if (previous && !wasArmed) {
        next.events = [];
        next.welcomeCount = 0;
        next.replyCount = 0;
        next.lastWelcomeAt = 0;
        next.lastReplyAt = 0;
        next.welcomed.clear();
        next.farewelled.clear();
      }

      next.roomName = botRoom.name || id;
      next.armed = true;
      next.joining = false;
      next.rejoining = false;
      next.rejoinAttempts = 0;
      next.subscription = subscription;
      next.lastError = "";
      next.joinedAt = Date.now();
      this.rooms.set(id, next);

      const self = botRoom.participant(this.botCid());
      this.botDisplayName = clean(
        self?.user?.displayName ||
          self?.user?.username ||
          this.botDisplayName
      );
      this.refreshRoomContext(id);

      setGuardianRoom(id, next.ownerClientId || "");
      this.pushEvent(
        id,
        rejoin ? "rejoin" : "connect",
        rejoin
          ? `🔄 Guardiao voltou para a sala ${next.roomName}`
          : `🛡️ Guardiao entrou na sala ${next.roomName}`
      );

      console.log(
        `[guardian] entrou na sala ${id} (${next.roomName}); assinatura=${
          subscription?.active ? "ativa" : "inativa"
        }; salas=${this.rooms.size}`
      );

      await this.anunciarOutfit(id).catch(() => {});

      if (!rejoin) {
        const mention = this.mentionName();
        await this.sendToRoom(
          id,
          `🛡️ Guardião ativo! Para conversar comigo, me chame pelo nome (${mention} ou Guardião) e diga o assunto. Ex: "${mention}, me conta uma piada".`
        ).catch(() => {});
      }

      return this.statusForRoom(id, requester);
    } catch (error) {
      const state = this.rooms.get(id);
      if (state) {
        state.joining = false;
        state.rejoining = false;
        state.lastError = error?.message || String(error);
      }
      this.lastError = error?.message || String(error);

      const apiCode = String(error?.apiCode || error?.response?.error || "");
      const message = String(error?.message || "");
      if (apiCode === "CHAT_PARTICIPANT-011") {
        this.lastError =
          "O IMVU recusou a entrada (CHAT_PARTICIPANT-011). Use uma conta registrada (nao Guest) e uma sala que permita o bot.";
        throw new Error(this.lastError);
      }
      if (/not eligible to view/i.test(message)) {
        this.lastError =
          "O IMVU recusou a entrada: a conta do bot (Guest) nao tem a idade/verificacao exigida por essa sala. Use uma conta registrada e verificada ou libere a sala para a conta do bot.";
        throw new Error(this.lastError);
      }
      throw error;
    }
  }

  async leave({ logout = false, preserveState = false, roomId = "", clientId = "" } = {}) {
    const id = clean(roomId);
    if (id) {
      return this.leaveRoom(id, { preserveState, logout, clientId });
    }

    const ids = new Set([
      ...this.rooms.keys(),
      ...(this.bot?.rooms?.keys?.() || []),
    ]);
    for (const rid of ids) {
      await this.leaveRoom(rid, {
        preserveState,
        silent: true,
        keepState: false,
      });
    }
    if (logout) await this.logout();
    return this.status();
  }

  async leaveRoom(
    roomId,
    {
      preserveState = false,
      silent = false,
      keepState = false,
      logout = false,
      clientId = "",
    } = {}
  ) {
    const id = clean(roomId);
    const requester = clean(clientId);
    const state = this.rooms.get(id);
    if (requester) {
      if (!state) {
        const error = new Error("Sessao nao encontrada para esta sala.");
        error.statusCode = 404;
        throw error;
      }
      const owner = clean(state.ownerClientId);
      if (!owner) {
        state.ownerClientId = requester;
        setGuardianRoom(id, requester);
      } else if (owner !== requester) {
        const error = new Error("Essa sala pertence a outra sessao do Guardiao.");
        error.statusCode = 403;
        throw error;
      }
    }
    if (state) {
      state.armed = false;
      state.joining = false;
      state.rejoining = false;
      this.clearRejoin(id);
    }

    if (this.bot?.rooms.has(id)) {
      try {
        await this.bot.leave(id);
      } catch (error) {
        this.lastError = error?.message || String(error);
      }
    }

    if (!keepState) this.rooms.delete(id);
    if (!preserveState) clearGuardianRoom(id);

    const hasLiveRoom =
      [...this.rooms.values()].some((room) => room.armed) ||
      this.joiningRooms.size > 0 ||
      Boolean(this.bot?.rooms?.size);
    if (logout && !hasLiveRoom) await this.logout();

    if (!silent) console.log(`[guardian] saiu da sala ${id}`);
    return this.statusForRoom(id, requester);
  }

  async logout() {
    try {
      await this.bot?.stop();
    } catch (error) {
      console.warn(`[guardian] parada do bot falhou: ${error?.message || error}`);
    }
    try {
      await this.client?.logout();
    } catch (error) {
      console.warn(`[guardian] logout falhou: ${error?.message || error}`);
    }

    this.bot = null;
    this.client = null;
    this.username = "";
    this.botDisplayName = "";
    this.rooms.clear();
    this.joiningRooms.clear();
  }

  async shutdown() {
    this.stopping = true;
    this.stopWatchdog();
    this.clearAllRejoins();

    try {
      await this.bot?.stop();
    } catch (error) {
      console.warn(`[guardian] shutdown do bot falhou: ${error?.message || error}`);
    }
    try {
      await this.client?.logout();
    } catch (error) {
      console.warn(`[guardian] shutdown logout falhou: ${error?.message || error}`);
    }

    this.bot = null;
    this.client = null;
    this.username = "";
    this.botDisplayName = "";
    this.rooms.clear();
    this.joiningRooms.clear();
    this.stopping = false;
  }

  /**
   * Depois de um restart do processo, retoma todas as salas armadas cuja
   * assinatura ainda esteja valida.
   */
  async resume() {
    const states = listGuardianRooms();
    if (!states.length) return null;

    const active = [];
    const owners = new Map();
    for (const state of states) {
      if (!state?.room_id || !ROOM_ID.test(String(state.room_id))) continue;
      if (!isSubscriptionActive(state.room_id)) {
        clearGuardianRoom(state.room_id);
        continue;
      }
      active.push(String(state.room_id));
      owners.set(String(state.room_id), String(state.owner_client || ""));
    }
    if (!active.length) return null;

    try {
      await this.ensureBot();
    } catch (error) {
      this.lastError = error?.message || String(error);
      console.warn(`[guardian] resume sem login: ${this.lastError}`);
      return null;
    }

    // Cada join faz POST /participants, e o IMVU responde 429 quando varias
    // salas entram em sequencia no mesmo segundo. Sem espacar, o resume
    // derrubava o bot justamente das salas que ja estavam armadas.
    const RESUME_GAP_MS = Math.max(
      0,
      Number(process.env.GUARDIAN_RESUME_GAP_MS ?? 4_000) || 0
    );
    const RESUME_MAX_RETRIES = Math.max(
      0,
      Number(process.env.GUARDIAN_RESUME_RETRIES ?? 2) || 0
    );
    let resumed = 0;

    for (const roomId of active) {
      if (this.stopping) break;
      if (resumed > 0 && RESUME_GAP_MS > 0) {
        await new Promise((resolve) => setTimeout(resolve, RESUME_GAP_MS));
      }
      resumed += 1;

      for (let retry = 0; ; retry += 1) {
        try {
          console.log(`[guardian] retomando sala ${roomId} apos restart`);
          await this.join(roomId, {
            modo: "guardiao",
            resume: true,
            ownerClientId: owners.get(roomId) || "",
          });
          this.pushEvent(roomId, "resume", `🔄 Sala ${roomId} retomada apos restart`);
          break;
        } catch (error) {
          const message = error?.message || String(error);
          const rateLimited = /\b429\b|rate limit|too many attempts/i.test(message);
          if (rateLimited && retry < RESUME_MAX_RETRIES) {
            const wait = RESUME_GAP_MS * (retry + 1) * 2;
            console.warn(
              `[guardian] 429 ao retomar ${roomId}; nova tentativa em ${Math.round(wait / 1000)}s`
            );
            await new Promise((resolve) => setTimeout(resolve, wait));
            continue;
          }
          if (/not authorized for request/i.test(message)) {
            // Sala deletada, privada ou bot removido: retentar a cada restart so
            // polui o log e mente no status. O cliente reativa pela pagina.
            clearGuardianRoom(roomId);
            console.warn(
              `[guardian] sala ${roomId} recusou o bot (${message}); estado removido.`
            );
          } else {
            this.setRoomError(roomId, error);
            console.warn(
              `[guardian] nao consegui retomar ${roomId}: ${message}`
            );
          }
          break;
        }
      }
    }

    return this.status();
  }

  setRoomError(roomId, error) {
    const id = String(roomId || "");
    const message = error?.message || String(error || "");
    if (id) {
      const state = this.rooms.get(id);
      if (state) state.lastError = message;
    }
    this.lastError = message;
  }

  onRoomRejoin(roomId) {
    const state = this.rooms.get(roomId);
    if (!state) return;
    state.roomName = this.bot?.rooms.get(roomId)?.name || state.roomName;
    state.armed = true;
    state.rejoining = false;
    state.rejoinAttempts = 0;
    state.lastError = "";
    state.joinedAt = Date.now();
    this.refreshRoomContext(roomId);
    this.pushEvent(roomId, "rejoin", `🔄 Guardiao reconectou na sala ${state.roomName}`);
    this.clearRejoin(roomId);
    void this.anunciarOutfit(roomId).catch(() => {});
  }

  onRoomLeave(roomId, reason) {
    const state = this.rooms.get(roomId);
    if (!state) return;

    const labels = {
      booted: "O Guardiao foi expulso da sala.",
      removed: "O Guardiao foi removido da sala.",
      left: "O Guardiao saiu da sala.",
    };
    state.lastError = labels[reason] || "O chat da sala fechou.";
    state.rejoining = false;
    this.pushEvent(roomId, "leave", `⚠️ ${state.lastError}`);

    if (state.armed && isSubscriptionActive(roomId)) {
      this.scheduleRejoin(roomId);
      return;
    }

    state.armed = false;
    clearGuardianRoom(roomId);
  }

  onBooted(roomId, by) {
    const state = this.rooms.get(roomId);
    if (!state) return;
    state.lastError = `O Guardiao foi expulso da sala${by ? ` por ${by}` : ""}.`;
    this.pushEvent(roomId, "booted", `⚠️ ${state.lastError}`);
  }

  resolveParticipantName(participant) {
    const cached = participant?.user;
    const direct = clean(cached?.displayName || cached?.username);
    if (direct) return Promise.resolve(direct);
    if (typeof participant?.fetchUser !== "function") {
      return Promise.resolve(`user-${participant?.userId || ""}`);
    }
    return participant
      .fetchUser()
      .then(
        (user) =>
          clean(user?.displayName || user?.username) ||
          `user-${participant.userId}`
      )
      .catch(() => `user-${participant?.userId || ""}`);
  }

  async resolveParticipantInfo(participant) {
    const cached = participant?.user;
    const directName = clean(cached?.displayName || cached?.username);
    const directGender = clean(cached?.gender);
    if (directName && directGender) {
      return { name: directName, gender: directGender };
    }

    if (typeof participant?.fetchUser === "function") {
      const user = await participant.fetchUser().catch(() => null);
      return {
        name:
          clean(user?.displayName || user?.username) ||
          directName ||
          `user-${participant?.userId || ""}`,
        gender: clean(user?.gender) || directGender,
      };
    }

    return {
      name: directName || `user-${participant?.userId || ""}`,
      gender: directGender,
    };
  }

  onJoin(roomId, participant) {
    const state = this.rooms.get(roomId);
    if (!state?.armed) return;

    const userId = String(participant?.userId || "");
    if (!userId || userId === this.botCid()) return;

    this.refreshRoomContext(roomId, { join: participant });
    this.emitParticipantEvent(roomId, "join", participant);

    const now = Date.now();
    const last = state.welcomed.get(userId) || 0;
    if (now - last < WELCOME_COOLDOWN_MS) return;
    state.welcomed.set(userId, now);
    if (state.welcomed.size > 500) {
      const oldest = state.welcomed.keys().next().value;
      if (oldest) state.welcomed.delete(oldest);
    }

    this.resolveParticipantInfo(participant)
      .then((info) => {
        const current = this.rooms.get(roomId);
        if (!current?.armed) return;
        const name = clean(info?.name).slice(0, 40) || `user-${userId}`;
        const gender = clean(info?.gender);
        if (current.context) {
          current.context.occupants.set(userId, name);
          if (gender) current.context.genders.set(userId, gender);
          else current.context.genders.delete(userId);
          current.context.count = current.context.occupants.size;
          current.context.updatedAt = Date.now();
        }
        current.welcomeCount += 1;
        current.lastWelcomeAt = Date.now();
        this.pushEvent(roomId, "welcome", `👋 ${name} entrou na sala`);
        return this.sendToRoom(roomId, pickWelcomeJoke(name, gender));
      })
      .catch(() => {});
  }

  onParticipantLeave(roomId, event) {
    const userId = String(event?.userId || "");
    if (!userId || userId === this.botCid()) return;
    const state = this.rooms.get(roomId);
    const participant =
      event?.participant ||
      this.bot?.rooms.get(roomId)?.participant?.(userId);
    const cachedName =
      clean(state?.context?.occupants?.get(userId)) ||
      clean(participant?.user?.displayName || participant?.user?.username) ||
      `user-${userId}`;
    const cachedGender =
      clean(state?.context?.genders?.get(userId)) ||
      clean(participant?.user?.gender);

    this.refreshRoomContext(roomId, { leave: participant || { userId } });
    this.emitParticipantEvent(
      roomId,
      "leave",
      participant || { userId }
    );

    if (!state?.armed) return;
    if (!state.farewelled) state.farewelled = new Map();
    const now = Date.now();
    const last = state.farewelled.get(userId) || 0;
    if (now - last < FAREWELL_COOLDOWN_MS) return;
    state.farewelled.set(userId, now);
    if (state.farewelled.size > 500) {
      const oldest = state.farewelled.keys().next().value;
      if (oldest) state.farewelled.delete(oldest);
    }

    const name = clean(cachedName).slice(0, 40) || `user-${userId}`;
    this.pushEvent(roomId, "farewell", `👋 ${name} saiu da sala`);
    void this.sendToRoom(roomId, pickFarewellJoke(name, cachedGender)).catch(
      () => {}
    );
  }

  profileFromParticipant(participant) {
    const user = participant?.user;
    const cid = String(participant?.userId || "");
    const username = String(user?.username || "");
    const displayName = String(user?.displayName || username || "");
    const avatar = String(
      user?.avatarImage ||
        participant?.lookImage ||
        participant?.renderedImage ||
        participant?.lookThumbnail ||
        ""
    );
    const portrait = String(user?.avatarPortraitImage || "");
    const profileUrl = username
      ? `https://www.imvu.com/next/u/${encodeURIComponent(username)}/`
      : cid
        ? `https://www.imvu.com/next/u/${encodeURIComponent(cid)}/`
        : "";
    return {
      cid,
      username,
      displayName,
      gender: String(user?.gender || ""),
      avatar,
      portrait,
      profileUrl,
    };
  }

  emitParticipantEvent(roomId, type, participant, extra = {}) {
    const profile = this.profileFromParticipant(participant);
    if (!profile.cid || profile.cid === this.botCid()) return;
    if (typeof this.onParticipantEvent !== "function") return;
    try {
      this.onParticipantEvent(roomId, type, profile, extra);
    } catch (error) {
      console.warn(
        `[guardian] onParticipantEvent falhou: ${error?.message || error}`
      );
    }
  }

  async onMessage(message) {
    const roomId = String(message?.source?.id || "");
    const state = this.rooms.get(roomId);
    if (!state?.armed) return;
    if (message?.source?.type !== "room") return;
    if (!message || message.whisper || message.action) return;

    const text = clean(message.text).slice(0, MAX_CHAT_TEXT);
    if (!text) return;

    const userId = String(message.author?.id || message.userId || "");
    if (!userId || userId === this.botCid()) return;

    const authorName = clean(
      message.author?.displayName ||
        message.author?.username ||
        message.participant?.user?.displayName ||
        message.participant?.user?.username ||
        ""
    );

    // Grava o nome de quem fala com o bot (mensagem dirigida ou comando).
    const addressed = this.isAddressed(text);
    const command = text.startsWith("!");
    if (addressed || command) {
      try {
        recordSpeaker({
          cid: userId,
          nick: authorName,
          roomId,
          roomName: state.roomName || "",
          text,
          addressed,
        });
      } catch (error) {
        console.warn(
          `[guardian] falha ao gravar falante: ${error?.message || error}`
        );
      }
    }

    // Comandos (!) são roteados aqui e nunca vão para a IA.
    if (command) {
      if (typeof this.onCommand !== "function") return;
      try {
        const resposta = await this.onCommand({
          roomId,
          text,
          userId,
          author: message.author || null,
          participant: message.participant || null,
        });
        if (resposta) await this.sendToRoom(roomId, resposta);
      } catch (error) {
        state.lastError = `Comando falhou: ${error?.message || error}`;
        console.warn(
          `[guardian] comando falhou: ${error?.message || error}`
        );
      }
      return;
    }

    if (!addressed) return;

    // Isola memória e cooldown por sala + usuário para não misturar conversas.
    const userKey = `${roomId}:${userId}`;
    if (!podeResponder(userKey)) return;

    if (!isSubscriptionActive(roomId)) {
      state.lastError = "Assinatura do Guardiao expirou. O bot saiu da sala.";
      state.armed = false;
      this.pushEvent(roomId, "expired", "⚠️ Assinatura expirada; Guardiao desligado.");
      clearGuardianRoom(roomId);
      await this.leaveRoom(roomId, {
        preserveState: true,
        keepState: true,
        silent: true,
      });
      return;
    }

    // Reserva o cool-down antes da chamada da IA para duas mensagens
    // seguidas da mesma pessoa não gerarem duas requisições concorrentes.
    registrarResposta(userKey);

    // Contexto ao vivo da sala (quem está aqui, dono, total).
    const contextoDaSala = this.roomContext(roomId);

    // Pergunta sobre alguém? Aciona o radar nos bastidores. Se falhar,
    // a conversa normal continua sem o contexto extra.
    let contextoDoRadar = "";
    if (typeof this.onRadarQuery === "function") {
      contextoDoRadar = await this.onRadarQuery(text, roomId).catch((error) => {
        console.warn(
          `[guardian] radar automatico falhou: ${error?.message || error}`
        );
        return "";
      });
    }

    // Repoe a memoria do disco uma vez por par (sala:cid) neste processo.
    // Sem isso o bot esquecia tudo a cada restart do backend.
    if (!this.hydratedConversations.has(userKey)) {
      this.hydratedConversations.add(userKey);
      try {
        const lembrancas = loadConversation(roomId, userId, 20);
        if (lembrancas.length) hidratarHistorico(userKey, lembrancas);
      } catch (error) {
        console.warn(
          `[guardian] falha ao repor memoria de ${authorName}: ${error?.message || error}`
        );
      }
    }

    const resposta = await gerarResposta(
      text,
      contextoDaSala,
      contextoDoRadar,
      userKey,
      authorName
    );
    if (!resposta) return;

    // Grava a conversa em disco: quem falou e o que o bot respondeu.
    try {
      recordConversation({
        cid: userId,
        roomId,
        nick: authorName,
        role: "user",
        text,
      });
      recordConversation({
        cid: userId,
        roomId,
        nick: authorName,
        role: "assistant",
        text: resposta,
      });
    } catch (error) {
      console.warn(
        `[guardian] falha ao gravar conversa: ${error?.message || error}`
      );
    }

    const current = this.rooms.get(roomId);
    const botRoom = this.bot?.rooms.get(roomId);
    if (!current?.armed || !botRoom || botRoom.session.closed) return;
    if (!isSubscriptionActive(roomId)) return;

    current.replyCount += 1;
    current.lastReplyAt = Date.now();
    this.pushEvent(roomId, "reply", `💬 Respondeu: ${resposta}`);
    await this.sendToRoom(roomId, resposta).catch((error) => {
      current.lastError = error?.message || String(error);
    });
  }

  /**
   * Anuncia o outfit atual do bot na sala, como o cliente oficial faz.
   * Sem isso o cliente 3D dos outros pode deixar o avatar no "Loading".
   */
  async anunciarOutfit(roomId = "") {
    const id = clean(roomId);
    const botRoom = this.bot?.rooms.get(id);
    const cid = this.botCid();
    if (!botRoom || botRoom.session.closed || !this.client || !/^\d+$/.test(cid)) {
      return false;
    }

    try {
      const outfit = await this.client.resource(
        `https://api.imvu.com/profile_outfit/profile_outfit-${cid}`
      );
      const products = Array.isArray(outfit?.data?.products)
        ? outfit.data.products
        : [];
      const pids = [
        ...new Set(
          products
            .map((product) => {
              const direct = String(product?.product_id || "");
              if (/^\d+$/.test(direct)) return direct;
              const match = String(product?.id || "").match(/product-(\d+)/);
              return match ? match[1] : "";
            })
            .filter(Boolean)
        ),
      ].slice(0, 100);

      if (!pids.length) return false;
      await this.sendToRoom(id, `*putOnOutfit ${pids.join(" ")}`);
      console.log(`[guardian] outfit anunciado em ${id} (${pids.length} pids)`);
      return true;
    } catch (error) {
      console.warn(
        `[guardian] nao consegui anunciar o outfit: ${error?.message || error}`
      );
      return false;
    }
  }

  /**
   * Participantes vivos de uma sala, via observador IMQ do ChatSession.
   */
  getRoomParticipants(roomId) {
    const botRoom = this.bot?.rooms.get(String(roomId || ""));
    if (!botRoom || botRoom.session.closed) return [];
    const participants = botRoom.participants;
    if (!participants || typeof participants.entries !== "function") return [];

    const list = [];
    for (const [cid, participant] of participants.entries()) {
      const profile = this.profileFromParticipant(participant);
      if (!profile.cid) profile.cid = String(cid || "");
      if (profile.cid) list.push(profile);
    }
    return list;
  }

  /**
   * Contexto da sala em memoria: nome/ID, dono, ocupantes e total.
   * Sem `join`/`leave`, refaz a foto completa pelo observador IMQ.
   * Com `join`/`leave`, aplica o delta do evento para nao perder a
   * atualizacao caso o mapa de participantes ainda nao tenha assentado.
   */
  refreshRoomContext(roomId, { join = null, leave = null } = {}) {
    const id = String(roomId || "");
    const state = this.rooms.get(id);
    if (!state) return null;

    if (!state.context) {
      state.context = {
        roomId: id,
        name: state.roomName || id,
        owner: "",
        privacy: "",
        occupants: new Map(),
        genders: new Map(),
        count: 0,
        updatedAt: 0,
      };
    }

    const context = state.context;
    if (!context.genders) context.genders = new Map();
    const botRoom = this.bot?.rooms.get(id);
    if (botRoom && !botRoom.session.closed) {
      const room = botRoom.room || {};
      context.name =
        clean(room.name) || botRoom.name || state.roomName || context.name || id;
      context.owner = clean(room.ownerUsername) || context.owner || "";
      context.privacy = String(room.privacy || context.privacy || "");
      state.roomName = context.name;
    } else if (state.roomName) {
      context.name = state.roomName;
    }

    if (join || leave) {
      const participant = join || leave;
      const cid = String(participant?.userId || participant?.cid || "");
      if (cid && cid !== this.botCid()) {
        if (join) {
          const user = participant?.user;
          const name =
            clean(user?.displayName || user?.username) || `user-${cid}`;
          context.occupants.set(cid, name);
          const gender = clean(user?.gender);
          if (gender) context.genders.set(cid, gender);
          else context.genders.delete(cid);
        } else {
          context.occupants.delete(cid);
          context.genders.delete(cid);
        }
      }
    } else {
      const occupants = new Map();
      const genders = new Map();
      for (const person of this.getRoomParticipants(id)) {
        const cid = String(person?.cid || "");
        if (!cid || cid === this.botCid()) continue;
        const name =
          clean(person.displayName || person.username) || `user-${cid}`;
        occupants.set(cid, name);
        const gender = clean(person.gender);
        if (gender) genders.set(cid, gender);
      }
      context.occupants = occupants;
      context.genders = genders;
    }

    context.count = context.occupants.size;
    context.updatedAt = Date.now();
    return context;
  }

  /** Payload serializavel do contexto da sala para a IA. */
  roomContext(roomId) {
    const id = String(roomId || "");
    const state = this.rooms.get(id);
    if (!state) return null;

    // A foto completa e refeita no join/rejoin e os deltas entram pelos
    // eventos de participante. Aqui so atualiza metadados leves, para nao
    // sobrescrever um join/leave que o mapa de participantes ainda nao viu.
    if (!state.context || !state.context.updatedAt) {
      this.refreshRoomContext(id);
    }
    const context = state.context;
    if (!context) return null;

    const botRoom = this.bot?.rooms.get(id);
    if (botRoom && !botRoom.session.closed) {
      const room = botRoom.room || {};
      context.name =
        clean(room.name) || botRoom.name || context.name || state.roomName || id;
      context.owner = clean(room.ownerUsername) || context.owner || "";
      context.privacy = String(room.privacy || context.privacy || "");
    }

    const people = this.getRoomParticipants(id)
      .map((person) => ({
        cid: String(person?.cid || ""),
        username: clean(person?.username),
        displayName: clean(person?.displayName || person?.username),
        profileUrl: clean(person?.profileUrl),
      }))
      .filter(
        (person) =>
          person.cid &&
          person.cid !== this.botCid() &&
          (person.username || person.displayName)
      );

    return {
      roomId: id,
      name: context.name || state.roomName || id,
      owner: context.owner || "",
      privacy: context.privacy || "",
      occupants: [...context.occupants.values()],
      people,
      count: context.occupants.size,
      updatedAt: context.updatedAt || 0,
    };
  }

  isConnected(roomId) {
    const id = String(roomId || "");
    const state = this.rooms.get(id);
    const botRoom = this.bot?.rooms.get(id);
    return Boolean(
      state?.armed && state?.joinedAt && botRoom && !botRoom.session.closed
    );
  }

  roomNameFor(roomId) {
    const id = String(roomId || "");
    return String(
      this.rooms.get(id)?.roomName ||
        this.bot?.rooms.get(id)?.name ||
        ""
    );
  }

  roomInfoFor(roomId) {
    const id = String(roomId || "");
    const botRoom = this.bot?.rooms.get(id);
    if (!botRoom) return null;
    const room = botRoom.room;
    const privacy = String(room?.privacy || "").toLowerCase();
    const type = String(room?.type || "");
    return {
      roomId: id,
      name: room?.name || botRoom.name || this.rooms.get(id)?.roomName || "",
      privacy,
      privacy_type: String(room?.privacy_type || privacy),
      type,
      room_type: type,
    };
  }

  findParticipantRoom(cid) {
    const target = String(cid || "");
    if (!/^\d+$/.test(target)) return null;

    for (const [roomId, botRoom] of this.bot?.rooms?.entries?.() || []) {
      if (!botRoom || botRoom.session.closed) continue;
      if (!botRoom.participant(target)) continue;
      return {
        roomId,
        name: botRoom.name || roomId,
        privacy: String(botRoom.room?.privacy || ""),
        participants: this.getRoomParticipants(roomId),
      };
    }
    return null;
  }

  /**
   * Envia apenas se o bot estiver exatamente na sala informada.
   * Usado pelo Modo Detetive para nunca vazar alerta para outra sala.
   */
  sendToRoom(roomId, text) {
    const id = String(roomId || "");
    const message = clean(text);
    if (!message) return Promise.resolve(false);

    const botRoom = this.bot?.rooms.get(id);
    if (!botRoom || botRoom.session.closed) return Promise.resolve(false);

    return botRoom
      .say(message)
      .then(() => true)
      .catch(async (error) => {
        const state = this.rooms.get(id);
        const detail = error?.message || String(error);
        if (state) state.lastError = `Falha ao enviar no chat: ${detail}`;
        console.warn(`[guardian] ${this.rooms.get(id)?.lastError || error}`);

        // Sessão "aberta" mas sem permissão de fala = participante perdido no
        // servidor (keepalive falhou) ou IMQ reautenticado. Reentra e tenta 1x.
        if (isDeadSessionError(detail) && (await this.forceRejoin(id))) {
          const fresh = this.bot?.rooms.get(id);
          if (fresh && !fresh.session.closed) {
            try {
              await fresh.say(message);
              if (state) state.lastError = "";
              return true;
            } catch (retryError) {
              if (state) {
                state.lastError = `Falha ao enviar no chat: ${
                  retryError?.message || retryError
                }`;
              }
              console.warn(`[guardian] ${state?.lastError || retryError}`);
            }
          }
        }
        return false;
      });
  }

  sendChat(roomId, text) {
    return this.sendToRoom(roomId, text);
  }

  pushEvent(roomId, type, text) {
    const state = this.rooms.get(String(roomId || ""));
    if (!state) return;
    state.events.unshift({ type, text, at: new Date().toISOString() });
    if (state.events.length > 12) state.events.length = 12;
  }

  startWatchdog() {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => {
      this.watchdogTick().catch((error) => {
        this.lastError = error?.message || String(error);
      });
    }, SUBSCRIPTION_CHECK_MS);
    this.watchdog.unref?.();
  }

  stopWatchdog() {
    if (this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }

  async watchdogTick() {
    if (this.stopping) return;
    const expired = [];

    for (const [roomId, state] of this.rooms) {
      if (!state.armed) continue;
      const subscription = getSubscription(roomId);
      state.subscription = subscription;
      if (!subscription?.active) {
        state.armed = false;
        state.lastError = "Assinatura do Guardiao expirou. O bot saiu da sala.";
        this.pushEvent(roomId, "expired", "⚠️ Assinatura expirada; Guardiao desligado.");
        clearGuardianRoom(roomId);
        expired.push(roomId);
        continue;
      }

      // Rede de seguranca: se a sala sumiu do Bot sem evento de saida,
      // agenda a reentrada em vez de ficar armada e ausente para sempre.
      const botRoom = this.bot?.rooms.get(roomId);
      if (!botRoom && !this.joiningRooms.has(roomId) && !state.rejoinTimer) {
        this.scheduleRejoin(roomId);
      }
    }

    for (const roomId of expired) {
      await this.leaveRoom(roomId, {
        preserveState: true,
        keepState: true,
        silent: true,
      });
    }
  }

  clearRejoin(roomId) {
    const state = this.rooms.get(String(roomId || ""));
    if (!state?.rejoinTimer) return;
    clearTimeout(state.rejoinTimer);
    state.rejoinTimer = null;
  }

  clearAllRejoins() {
    for (const roomId of this.rooms.keys()) this.clearRejoin(roomId);
  }

  /**
   * Reentrada forçada quando o servidor recusa a fala mas o ChatSession local
   * ainda parece aberto. Fecha a sessão antiga, entra de novo e devolve se a
   * sala está utilizável. Tem cooldown para não virar loop em sala restrita.
   */
  async forceRejoin(roomId) {
    const id = String(roomId || "");
    const state = this.rooms.get(id);
    if (!state?.armed || this.stopping) return false;
    if (this.joiningRooms.has(id)) return false;
    if (Date.now() - Number(state.lastForceRejoinAt || 0) < 15_000) {
      return false;
    }
    state.lastForceRejoinAt = Date.now();
    try {
      await this.bot?.leave(id).catch(() => {});
      this.clearRejoin(id);
      await this.join(id, { modo: "guardiao", rejoin: true });
      return true;
    } catch (error) {
      state.lastError = error?.message || String(error);
      this.scheduleRejoin(id);
      return false;
    }
  }

  scheduleRejoin(roomId) {
    const id = String(roomId || "");
    const state = this.rooms.get(id);
    if (!state || state.rejoinTimer || !state.armed) return;

    const delay = Math.min(
      REJOIN_BASE_DELAY_MS * 2 ** state.rejoinAttempts,
      REJOIN_MAX_DELAY_MS
    );
    state.rejoinAttempts += 1;
    state.rejoining = true;
    this.pushEvent(
      id,
      "rejoin",
      `🔄 Reconectando em ${Math.round(delay / 1000)}s...`
    );

    state.rejoinTimer = setTimeout(() => {
      state.rejoinTimer = null;
      if (!state.armed || this.stopping) return;
      if (!isSubscriptionActive(id)) {
        state.armed = false;
        state.lastError = "Assinatura do Guardiao expirou.";
        this.pushEvent(id, "expired", "⚠️ Assinatura expirada; Guardiao desligado.");
        clearGuardianRoom(id);
        return;
      }
      this.join(id, { modo: "guardiao", rejoin: true }).catch((error) => {
        state.lastError = error?.message || String(error);
        this.scheduleRejoin(id);
      });
    }, delay);
    state.rejoinTimer.unref?.();
  }

  /** Renova a presença no chat e serve de ping para o keepalive do Fly. */
  async keepalive() {
    // O @imvu/bot mantém o keepalive de cada ChatSession (45s).
    return this.status();
  }

  status() {
    const credentials = this.credentials();
    const states = [...this.rooms.values()];
    const active = states.filter((state) => state.armed);
    const connected = states.some((state) => this.isConnected(state.roomId));
    const joining =
      this.joiningRooms.size > 0 ||
      states.some(
        (state) =>
          state.joining ||
          state.rejoining ||
          this.bot?.rooms.get(state.roomId)?.session.closed
      );
    const first = states.find((state) => state.armed) || states[0] || null;

    return {
      configured: credentials.configured,
      loggedIn: Boolean(this.client?.authenticated),
      joining,
      connected,
      armed: active.length > 0,
      mode: "guardiao",
      roomId: first?.roomId || "",
      roomName: first?.roomName || "",
      roomCount: states.length,
      activeRoomCount: active.length,
      joinedAt: first?.joinedAt || 0,
      welcomeCount: states.reduce((sum, state) => sum + state.welcomeCount, 0),
      replyCount: states.reduce((sum, state) => sum + state.replyCount, 0),
      lastWelcomeAt: Math.max(0, ...states.map((state) => state.lastWelcomeAt || 0)),
      lastReplyAt: Math.max(0, ...states.map((state) => state.lastReplyAt || 0)),
      cooldownMs: COOLDOWN_MS,
      aiConfigured: isAiConfigured(),
      aiModel: aiModelName(),
      webSearchConfigured: isTavilyConfigured(),
      sendIntervalMs: MIN_SEND_INTERVAL_MS,
      pendingMessages: 0,
      subscription: first?.subscription || null,
      events: first?.events?.slice(0, 8) || [],
      warning: "",
      lastError: this.lastError,
    };
  }

  /**
   * Status com escopo de sala e de sessao. So devolve os detalhes reais
   * para o navegador que ativou o Guardiao naquela sala.
   */
  isRoomOwner(roomId, clientId) {
    const id = String(roomId || "");
    const requester = clean(clientId);
    if (!ROOM_ID.test(id) || !CLIENT_ID.test(requester)) return false;
    const state = this.rooms.get(id);
    if (!state) return false;
    const owner = clean(state.ownerClientId);
    if (!owner) {
      state.ownerClientId = requester;
      setGuardianRoom(id, requester);
      return true;
    }
    return owner === requester;
  }

  statusForRoom(roomId, clientId = "") {
    const id = String(roomId || "");
    const requester = clean(clientId);
    if (!ROOM_ID.test(id) || !CLIENT_ID.test(requester)) return null;

    const state = this.rooms.get(id);
    if (!state) return null;
    const owner = clean(state.ownerClientId);
    if (!owner) {
      state.ownerClientId = requester;
      setGuardianRoom(id, requester);
    } else if (owner !== requester) {
      return null;
    }
    const botRoom = this.bot?.rooms.get(id);
    const connected = this.isConnected(id);
    const subscription = getSubscription(id) || state?.subscription || null;
    const base = {
      configured: this.credentials().configured,
      loggedIn: Boolean(this.client?.authenticated),
      joining:
        !connected &&
        (this.joiningRooms.has(id) ||
          Boolean(state?.joining || state?.rejoining || botRoom?.session?.closed)),
      connected,
      armed: Boolean(state?.armed),
      mode: "guardiao",
      roomId: id,
      roomName:
        state?.roomName ||
        botRoom?.name ||
        `Sala ${id}`,
      joinedAt: state?.joinedAt || 0,
      welcomeCount: state?.welcomeCount || 0,
      replyCount: state?.replyCount || 0,
      lastWelcomeAt: state?.lastWelcomeAt || 0,
      lastReplyAt: state?.lastReplyAt || 0,
      cooldownMs: COOLDOWN_MS,
      aiConfigured: isAiConfigured(),
      aiModel: aiModelName(),
      webSearchConfigured: isTavilyConfigured(),
      sendIntervalMs: MIN_SEND_INTERVAL_MS,
      pendingMessages: 0,
      subscription,
      events: state?.events?.slice(0, 8) || [],
      warning: "",
      lastError: state?.lastError || "",
    };

    return base;
  }
}

export const guardianBot = new GuardianBot();

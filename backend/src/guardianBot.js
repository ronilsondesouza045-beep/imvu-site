import "dotenv/config";
import { Client } from "@imvu/client";
import {
  gerarResposta,
  podeResponder,
  registrarResposta,
  COOLDOWN_MS,
  isGeminiConfigured,
  isTavilyConfigured,
  geminiModelName,
} from "./aiEngine.js";
import {
  ensureSubscription,
  getSubscription,
  isSubscriptionActive,
  setGuardianState,
  getGuardianState,
  clearGuardianState,
} from "./subscriptions.js";

/**
 * Guardião de Sala: bot de companhia que fica online na sala do usuário,
 * dá boas-vindas a quem entra e responde no chat com a IA do Google Gemini.
 *
 * Usa a mesma biblioteca oficial do antigo DJ (@imvu/client), que já
 * mantém presença via keepalive de 45s e reconecta o IMQ sozinha. Aqui
 * adicionamos: boas-vindas, respostas, anti-flood e reentrada automática
 * enquanto a assinatura da sala estiver ativa.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clean = (value) => String(value ?? "").trim();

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
  1_500,
  Number(process.env.BOT_SEND_INTERVAL_MS) || 1_500
);
const MAX_PENDING_MESSAGES = 12;
const MAX_CHAT_TEXT = 400;
const WELCOME_COOLDOWN_MS = 10 * 60_000;
const SUBSCRIPTION_CHECK_MS = 60_000;
const REJOIN_BASE_DELAY_MS = 15_000;
const REJOIN_MAX_DELAY_MS = 5 * 60_000;
const ROOM_ID = /^\d+-\d+$/;

class GuardianBot {
  constructor() {
    this.client = null;
    this.session = null;
    this.loginPromise = null;
    this.joining = false;
    this.connected = false;
    this.armed = false;
    this.mode = "guardiao";
    this.roomId = "";
    this.roomName = "";
    this.desiredRoomId = "";
    this.joinedAt = 0;
    this.lastError = "";
    this.lastSentAt = 0;
    this.sendChain = Promise.resolve();
    this.pendingSends = 0;
    this.username = "";
    this.botDisplayName = "";
    this.onParticipantEvent = null;
    this.rejoinTimer = null;
    this.rejoinAttempts = 0;
    this.watchdog = null;
    this.welcomed = new Map();
    this.welcomeCount = 0;
    this.replyCount = 0;
    this.lastWelcomeAt = 0;
    this.lastReplyAt = 0;
    this.subscription = null;
    this.events = [];
    this.leaving = false;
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

  botNames() {
    const names = [this.username, "Guardião", "Guardiao"];
    if (this.username) names.push(this.username.replace(/\d+$/, ""));
    const self = this.session?.participant?.(this.botCid());
    names.push(self?.user?.displayName, self?.user?.username, this.botDisplayName);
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

  async ensureClient() {
    if (this.client?.authenticated) return this.client;
    if (this.loginPromise) return this.loginPromise;

    const credentials = this.credentials();
    if (!credentials.configured) {
      throw new Error(
        "Bot nao configurado. Preencha BOT_USERNAME (ou BOT_EMAIL) e BOT_PASSWORD no backend/.env."
      );
    }

    const trackerUser = clean(process.env.IMVU_USER);
    if (
      !process.env.BOT_ALLOW_SAME_ACCOUNT &&
      credentials.username &&
      trackerUser &&
      credentials.username.toLowerCase() === trackerUser.toLowerCase()
    ) {
      throw new Error(
        "A conta do bot e a mesma do rastreador (IMVU_USER). Use uma conta separada para o bot ou defina BOT_ALLOW_SAME_ACCOUNT=1."
      );
    }

    const candidates = [...new Set([credentials.username, credentials.email].filter(Boolean))];
    this.loginPromise = (async () => {
      let lastError = null;
      for (const loginName of candidates) {
        const client = new Client();
        try {
          await client.login(loginName, credentials.password);
          this.client = client;
          this.username = loginName;
          this.lastError = "";
          console.log(`[guardian] login ok (${loginName})`);
          return client;
        } catch (error) {
          lastError = error;
          console.warn(`[guardian] login falhou (${loginName}): ${error?.message || error}`);
          try {
            await client.logout();
          } catch {
            /* ignora */
          }
        }
      }
      this.lastError =
        "Login do bot falhou. Confira BOT_USERNAME/BOT_EMAIL e BOT_PASSWORD.";
      throw new Error(`${this.lastError}${lastError?.message ? ` (${lastError.message})` : ""}`);
    })().finally(() => {
      this.loginPromise = null;
    });

    return this.loginPromise;
  }

  attachSession(session) {
    session.on("message", (message) => {
      this.onMessage(message).catch((error) => {
        this.lastError = error?.message || String(error);
        console.warn(`[guardian] IA falhou: ${this.lastError}`);
      });
    });
    session.on("join", (participant) => this.onJoin(participant));
    session.on("leave", (event) => this.onParticipantLeave(event));
    session.on("seat", (event) => this.onParticipantSeat(event));
    session.on("close", (event) => this.onSessionClose(session, event));
    session.on("error", (error) => {
      this.lastError = error?.message || String(error);
      console.warn(`[guardian] erro no chat: ${this.lastError}`);
    });
  }

  async join(roomId, { modo = "guardiao" } = {}) {
    const id = clean(roomId);
    if (!ROOM_ID.test(id)) {
      throw new Error("ID de sala invalido. Use o formato 123456-1.");
    }
    if (modo && modo !== "guardiao") {
      throw new Error("Modo invalido. Use modo=guardiao.");
    }
    if (this.joining) {
      throw new Error("O Guardiao ja esta entrando em uma sala. Aguarde.");
    }

    this.mode = "guardiao";
    this.lastError = "";
    this.clearRejoin();
    this.joining = true;
    try {
      if (this.session) await this.leave({ logout: false });

      const client = await this.ensureClient();
      const room = await client.rooms.fetch(id, { force: true });
      if (!room) throw new Error("Sala nao encontrada.");

      const chat = await room.chat();
      if (!chat) throw new Error("Essa sala nao tem chat classico para o Guardiao entrar.");

      // O @imvu/client envia POST {} em /participants; o IMVU exige o id.
      const originalRequest = client.request;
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
          return originalRequest.call(client, url, {
            ...options,
            data: { id: `https://api.imvu.com/user/user-${client.rest.cid}` },
          });
        }
        return originalRequest.call(client, url, options);
      };

      let session;
      try {
        session = await room.join({
          observeParticipants: true,
          ignoreOwnMessages: true,
          leaveWhenBooted: true,
          keepAliveInterval: 45_000,
        });
      } finally {
        delete client.request;
      }

      this.attachSession(session);
      this.session = session;
      this.connected = true;
      const self = session.participant?.(this.botCid());
      this.botDisplayName = clean(
        self?.user?.displayName || self?.user?.username || ""
      );
      this.armed = true;
      this.roomId = id;
      this.roomName = room.name || id;
      this.desiredRoomId = id;
      this.joinedAt = Date.now();
      this.lastSentAt = Date.now();
      this.rejoinAttempts = 0;
      this.welcomeCount = 0;
      this.replyCount = 0;
      this.lastWelcomeAt = 0;
      this.lastReplyAt = 0;
      this.welcomed.clear();
      this.events = [];
      this.subscription = ensureSubscription(id);
      setGuardianState(id);
      this.startWatchdog();

      console.log(
        `[guardian] entrou na sala ${id} (${this.roomName}); modo=${this.mode}; assinatura=${
          this.subscription?.active ? "ativa" : "inativa"
        }`
      );
      this.pushEvent("connect", `🛡️ Guardiao entrou na sala ${this.roomName}`);
      await this.anunciarOutfit();
      const mention = this.mentionName();
      await this.sendChat(
        `🛡️ Guardião ativo! Para conversar comigo, me chame pelo nome (${mention} ou Guardião) e diga o assunto. Ex: "${mention}, me conta uma piada".`
      );
      return this.status();
    } catch (error) {
      const apiCode = String(error?.apiCode || error?.response?.error || "");
      if (apiCode === "CHAT_PARTICIPANT-011") {
        this.lastError =
          "O IMVU recusou a entrada (CHAT_PARTICIPANT-011). Use uma conta registrada (nao Guest) e uma sala que permita o bot.";
        throw new Error(this.lastError);
      }
      this.lastError = error?.message || String(error);
      throw error;
    } finally {
      this.joining = false;
    }
  }

  async leave({ logout = false, preserveState = false } = {}) {
    if (this.leaving) return this.status();
    this.leaving = true;
    try {
      this.armed = false;
      this.desiredRoomId = "";
      this.clearRejoin();
      this.stopWatchdog();
      if (!preserveState) clearGuardianState();

      const session = this.session;
      const previousRoom = this.roomId;
      this.session = null;
      this.connected = false;
      this.roomId = "";
      this.roomName = "";
      this.joinedAt = 0;

      if (session) {
        try {
          await session.leave();
        } catch (error) {
          this.lastError = error?.message || String(error);
        }
      }

      if (logout && this.client) {
        try {
          await this.client.logout();
        } catch (error) {
          console.warn(`[guardian] logout falhou: ${error?.message || error}`);
        }
        this.client = null;
        this.username = "";
      }

      if (previousRoom) console.log(`[guardian] saiu da sala ${previousRoom}`);
      return this.status();
    } finally {
      this.leaving = false;
    }
  }

  shutdown() {
    this.armed = false;
    this.clearRejoin();
    this.stopWatchdog();
    return this.leave({ logout: true, preserveState: true });
  }

  /**
   * Depois de um restart do processo (deploy/crash), retoma a sala que estava
   * ativa se a assinatura ainda estiver valida.
   */
  async resume() {
    const state = getGuardianState();
    if (!state?.armed || !state.room_id) return null;
    if (this.connected || this.joining) return this.status();
    if (!isSubscriptionActive(state.room_id)) {
      clearGuardianState();
      this.lastError = "Assinatura expirada; Guardiao nao retomou a sala.";
      return null;
    }
    try {
      console.log(`[guardian] retomando sala ${state.room_id} apos restart`);
      const status = await this.join(state.room_id, { modo: "guardiao" });
      this.pushEvent("resume", `🔄 Sala ${state.room_id} retomada apos restart`);
      return status;
    } catch (error) {
      this.lastError = error?.message || String(error);
      console.warn(`[guardian] nao consegui retomar a sala: ${this.lastError}`);
      return null;
    }
  }

  onSessionClose(session, event) {
    if (this.session !== session) return;
    const previousRoom = this.roomId;
    this.session = null;
    this.connected = false;
    this.roomId = "";
    this.roomName = "";
    this.joinedAt = 0;

    if (event?.reason === "booted") this.lastError = "O Guardiao foi expulso da sala.";
    else if (event?.reason === "removed") this.lastError = "O Guardiao foi removido da sala.";
    console.log(`[guardian] chat fechado (${event?.reason || "desconhecido"})`);

    if (this.armed && previousRoom) this.scheduleRejoin(previousRoom);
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
      .then((user) => clean(user?.displayName || user?.username) || `user-${participant.userId}`)
      .catch(() => `user-${participant?.userId || ""}`);
  }

  onJoin(participant) {
    if (!this.armed || !this.connected) return;
    const userId = String(participant?.userId || "");
    if (!userId || userId === this.botCid()) return;

    this.emitParticipantEvent("join", participant);

    const now = Date.now();
    const last = this.welcomed.get(userId) || 0;
    if (now - last < WELCOME_COOLDOWN_MS) return;
    this.welcomed.set(userId, now);
    if (this.welcomed.size > 500) {
      const oldest = this.welcomed.keys().next().value;
      if (oldest) this.welcomed.delete(oldest);
    }

    this.resolveParticipantName(participant)
      .then((rawName) => {
        if (!this.connected) return;
        const name = clean(rawName).slice(0, 40) || `user-${userId}`;
        this.welcomeCount += 1;
        this.lastWelcomeAt = Date.now();
        this.pushEvent("welcome", `👋 ${name} entrou na sala`);
        const mention = this.mentionName();
        return this.sendChat(
          `👋 Bem-vindo(a), ${name}! Se quiser conversar, me chame por ${mention} ou Guardião e diga o assunto.`
        );
      })
      .catch(() => {});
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
    return { cid, username, displayName, avatar, portrait, profileUrl };
  }

  emitParticipantEvent(type, participant, extra = {}) {
    const profile = this.profileFromParticipant(participant);
    if (!profile.cid || profile.cid === this.botCid()) return;
    if (typeof this.onParticipantEvent !== "function") return;
    try {
      this.onParticipantEvent(type, profile, extra);
    } catch (error) {
      console.warn(
        `[guardian] onParticipantEvent falhou: ${error?.message || error}`
      );
    }
  }

  onParticipantLeave(event) {
    const userId = String(event?.userId || "");
    if (!userId || userId === this.botCid()) return;
    const participant = event?.participant || this.session?.participant?.(userId);
    this.emitParticipantEvent("leave", participant || { userId });
  }

  onParticipantSeat(event) {
    const userId = String(event?.userId || "");
    if (!userId || userId === this.botCid()) return;
    const participant = this.session?.participant?.(userId);
    this.emitParticipantEvent("seat", participant || { userId }, {
      seatNumber: Number(event?.seatNumber) || 0,
    });
  }

  async onMessage(message) {
    if (!this.armed || !this.connected) return;
    if (!message || message.whisper || message.action) return;

    const text = clean(message.text).slice(0, MAX_CHAT_TEXT);
    if (!text || text.startsWith("!")) return;

    const userId = String(message.userId || "");
    if (!userId || userId === this.botCid()) return;
    if (!this.isAddressed(text)) return;
    if (!podeResponder(userId)) return;

    if (!isSubscriptionActive(this.roomId)) {
      this.lastError = "Assinatura do Guardiao expirou. O bot saiu da sala.";
      this.pushEvent("expired", "⚠️ Assinatura expirada; Guardiao desligado.");
      void this.leave({ logout: false });
      return;
    }

    // Reserva o cool-down antes da chamada da IA para duas mensagens
    // seguidas da mesma pessoa não gerarem duas requisições concorrentes.
    registrarResposta(userId);

    const resposta = await gerarResposta(text, userId);
    if (!resposta) return;
    if (!this.armed || !this.connected || !this.session || this.session.closed) return;
    if (!isSubscriptionActive(this.roomId)) return;

    this.replyCount += 1;
    this.lastReplyAt = Date.now();
    this.pushEvent("reply", `💬 Respondeu: ${resposta}`);
    this.sendChat(resposta).catch((error) => {
      this.lastError = error?.message || String(error);
    });
  }

  /**
   * Anuncia o outfit atual do bot na sala, como o cliente oficial faz.
   * Sem isso o cliente 3D dos outros pode deixar o avatar no "Loading".
   */
  async anunciarOutfit() {
    const cid = this.botCid();
    if (!this.session || this.session.closed || !this.client || !/^\d+$/.test(cid)) {
      return false;
    }

    try {
      const outfit = await this.client.resource(
        `https://api.imvu.com/profile_outfit/profile_outfit-${cid}`
      );
      const products = Array.isArray(outfit?.data?.products) ? outfit.data.products : [];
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
      await this.sendChat(`*putOnOutfit ${pids.join(" ")}`);
      console.log(`[guardian] outfit anunciado (${pids.length} pids)`);
      return true;
    } catch (error) {
      console.warn(
        `[guardian] nao consegui anunciar o outfit: ${error?.message || error}`
      );
      return false;
    }
  }

  /**
   * Participantes vivos da sala do bot, via observador IMQ do ChatSession.
   * Usado pelo Detetive quando o alvo esta na mesma sala do Guardiao.
   */
  getRoomParticipants(roomId) {
    if (!this.session || this.session.closed) return [];
    if (String(this.roomId || "") !== String(roomId || "")) return [];
    const participants = this.session.participants;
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
   * Envia apenas se o bot estiver exatamente na sala informada.
   * Usado pelo Modo Detetive para nunca vazar alerta para outra sala.
   */
  sendToRoom(roomId, text) {
    if (!this.connected || !this.session || this.session.closed) {
      return Promise.resolve(false);
    }
    if (String(this.roomId) !== String(roomId || "")) {
      return Promise.resolve(false);
    }
    return this.sendChat(text);
  }

  /**
   * Fila anti-ban: nenhuma mensagem sai antes de 1500 ms da anterior,
   * medida depois do ACK do servidor.
   */
  sendChat(text) {
    const message = clean(text);
    if (!message) return Promise.resolve(false);
    if (!this.session || this.session.closed) return Promise.resolve(false);
    if (this.pendingSends >= MAX_PENDING_MESSAGES) {
      console.warn("[guardian] fila de mensagens cheia; mensagem descartada");
      return Promise.resolve(false);
    }

    this.pendingSends += 1;
    this.sendChain = this.sendChain.then(async () => {
      try {
        const wait = Math.max(0, MIN_SEND_INTERVAL_MS - (Date.now() - this.lastSentAt));
        if (wait > 0) await sleep(wait);
        if (!this.session || this.session.closed) return;
        await this.session.send(message);
        this.lastSentAt = Date.now();
      } catch (error) {
        this.lastError = `Falha ao enviar no chat: ${error?.message || error}`;
        console.warn(`[guardian] ${this.lastError}`);
      } finally {
        this.pendingSends = Math.max(0, this.pendingSends - 1);
      }
    });

    return this.sendChain.then(() => true);
  }

  pushEvent(type, text) {
    this.events.unshift({ type, text, at: new Date().toISOString() });
    if (this.events.length > 12) this.events.length = 12;
  }

  startWatchdog() {
    this.stopWatchdog();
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
    if (!this.armed) return;
    const roomId = this.roomId || this.desiredRoomId;
    if (!roomId) return;

    const subscription = getSubscription(roomId);
    this.subscription = subscription;
    if (!subscription?.active) {
      this.lastError = "Assinatura do Guardiao expirou. O bot saiu da sala.";
      this.pushEvent("expired", "⚠️ Assinatura expirada; Guardiao desligado.");
      await this.leave({ logout: false });
      return;
    }

    if (!this.session || this.session.closed) {
      this.scheduleRejoin(roomId);
      return;
    }

    await this.keepalive().catch(() => {});
  }

  scheduleRejoin(roomId) {
    if (this.rejoinTimer || !this.armed) return;
    const delay = Math.min(
      REJOIN_BASE_DELAY_MS * 2 ** this.rejoinAttempts,
      REJOIN_MAX_DELAY_MS
    );
    this.rejoinAttempts += 1;
    this.pushEvent("rejoin", `🔄 Reconectando em ${Math.round(delay / 1000)}s...`);
    this.rejoinTimer = setTimeout(() => {
      this.rejoinTimer = null;
      if (!this.armed) return;
      if (!isSubscriptionActive(roomId)) {
        this.armed = false;
        this.desiredRoomId = "";
        this.lastError = "Assinatura do Guardiao expirou.";
        this.pushEvent("expired", "⚠️ Assinatura expirada; Guardiao desligado.");
        return;
      }
      this.join(roomId).catch((error) => {
        this.lastError = error?.message || String(error);
        this.scheduleRejoin(roomId);
      });
    }, delay);
    this.rejoinTimer.unref?.();
  }

  clearRejoin() {
    if (this.rejoinTimer) {
      clearTimeout(this.rejoinTimer);
      this.rejoinTimer = null;
    }
  }

  /** Renova a presença no chat e serve de ping para o keepalive do Render. */
  async keepalive() {
    if (this.session && !this.session.closed && this.client?.request) {
      try {
        await this.client.request(this.session.participantUrl, {
          method: "POST",
          data: {},
        });
      } catch (error) {
        this.lastError = `Keepalive falhou: ${error?.message || error}`;
      }
    }
    return this.status();
  }

  status() {
    const credentials = this.credentials();
    const subscription = this.roomId ? getSubscription(this.roomId) : this.subscription;

    return {
      configured: credentials.configured,
      loggedIn: Boolean(this.client?.authenticated),
      joining: this.joining,
      connected: Boolean(this.connected && this.session && !this.session.closed),
      armed: this.armed,
      mode: this.mode,
      roomId: this.roomId,
      roomName: this.roomName,
      joinedAt: this.joinedAt,
      welcomeCount: this.welcomeCount,
      replyCount: this.replyCount,
      lastWelcomeAt: this.lastWelcomeAt,
      lastReplyAt: this.lastReplyAt,
      cooldownMs: COOLDOWN_MS,
      aiConfigured: isGeminiConfigured(),
      aiModel: geminiModelName(),
      webSearchConfigured: isTavilyConfigured(),
      sendIntervalMs: MIN_SEND_INTERVAL_MS,
      pendingMessages: this.pendingSends,
      subscription,
      events: this.events.slice(0, 8),
      warning: "",
      lastError: this.lastError,
    };
  }

  /**
   * Status com escopo de sala. Só devolve os detalhes reais (nome, contadores,
   * eventos) quando o bot está conectado exatamente à sala consultada. Para
   * qualquer outra sala, devolve uma visão genérica sem vazar a sala atual.
   */
  statusForRoom(roomId) {
    const id = String(roomId || "");
    if (!ROOM_ID.test(id)) return null;

    const full = this.status();
    if (full.connected && full.roomId === id) return full;

    return {
      configured: full.configured,
      loggedIn: full.loggedIn,
      joining: full.joining,
      connected: false,
      armed: false,
      mode: full.mode,
      roomId: id,
      roomName: `Sala ${id}`,
      joinedAt: 0,
      welcomeCount: 0,
      replyCount: 0,
      lastWelcomeAt: 0,
      lastReplyAt: 0,
      cooldownMs: full.cooldownMs,
      aiConfigured: full.aiConfigured,
      aiModel: full.aiModel,
      webSearchConfigured: full.webSearchConfigured,
      sendIntervalMs: full.sendIntervalMs,
      pendingMessages: 0,
      subscription: getSubscription(id),
      events: [],
      warning: full.warning,
      lastError: "",
    };
  }
}

export const guardianBot = new GuardianBot();

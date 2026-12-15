(() => {
  "use strict";

  const $ = (selector) => document.querySelector(selector);
  const params = new URLSearchParams(window.location.search);

  const explicitBackend = String(params.get("backend") || "").trim();
  const configuredBackend = String(explicitBackend || window.RADAR_BACKEND || "").trim();
  const isHttpPage = window.location.protocol === "http:" || window.location.protocol === "https:";
  const defaultBackend = (configuredBackend || (isHttpPage ? window.location.origin : "http://localhost:8080")).replace(/\/+$/, "");

  function wsUrlFromBase(base) {
    try {
      const url = new URL(base);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.pathname = "/";
      url.search = "";
      url.hash = "";
      return url.toString().replace(/\/$/, "");
    } catch {
      return "ws://localhost:8080";
    }
  }

  let HTTP_BASE = defaultBackend;
  let WS_URL = wsUrlFromBase(HTTP_BASE);
  window.RADAR_HTTP_BASE = HTTP_BASE;

  // O tunel quick do Cloudflare troca de URL quando cai. O app descobre a URL
  // nova sozinho (API do GitHub + config.js do Pages) e reconecta sem reload.
  const backendTracker = {
    discovering: false,
    lastDiscoverAt: 0,
  };

  const state = {
    ws: null,
    connected: false,
    reconnectTimer: null,
    reconnectDelay: 1000,
    reconnectAttempts: 0,
    lastMessageAt: 0,
    currentNick: "",
    passive: false,
    passiveMessage: "",
    watching: false,
    target: null,
    room: null,
    rooms: [],
    occupants: [],
    status: "idle",
    statusText: "Aguardando",
    watchStartedAt: 0,
    serverStatus: null,
    catalogNick: "",
    catalog: [],
    catalogWatching: new Set(),
  };

  const alerts = {
    enabled: false,
    mode: "",
    permission: typeof Notification !== "undefined" ? Notification.permission : "unsupported",
    settings: { occupants: false },
    subscription: null,
    nick: "",
    expiresAt: 0,
    ttlMs: 0,
    registration: null,
    publicKey: "",
    pushEnabled: false,
    busy: false,
    boundToBackend: false,
    clientId: "",
    pendingTimer: null,
    expiryTimer: null,
    closeTimer: null,
    ctaDismissedNick: "",
    log: [],
  };

  const profileModal = {
    open: false,
    cid: "",
    requestId: 0,
    cache: new Map(),
  };


  const els = {
    connection: $("#connection"),
    connectionText: $("#connectionText"),
    watchForm: $("#watchForm"),
    nickInput: $("#nickInput"),
    watchBtn: $("#watchBtn"),
    stopBtn: $("#stopBtn"),
    targetBadges: $("#targetBadges"),
    targetEmpty: $("#targetEmpty"),
    targetEmptyAvatar: $("#targetEmptyAvatar"),
    targetEmptyTitle: $("#targetEmptyTitle"),
    targetEmptyText: $("#targetEmptyText"),
    targetContent: $("#targetContent"),
    targetAvatar: $("#targetAvatar"),
    targetName: $("#targetName"),
    targetUser: $("#targetUser"),
    targetCid: $("#targetCid"),
    targetOnline: $("#targetOnline"),
    targetSince: $("#targetSince"),
    roomBackdrop: $("#roomBackdrop"),
    roomStatus: $("#roomStatus"),
    roomStatusText: $("#roomStatusText"),
    roomEmpty: $("#roomEmpty"),
    roomEmptyTitle: $("#roomEmptyTitle"),
    roomEmptyText: $("#roomEmptyText"),
    roomContent: $("#roomContent"),
    roomsList: $("#roomsList"),
    roomCountBadge: $("#roomCountBadge"),
    occupantCount: $("#occupantCount"),
    occupantHint: $("#occupantHint"),
    occupants: $("#occupants"),
    toasts: $("#toasts"),
    alertsBtn: $("#alertsBtn"),
    alertsDot: $("#alertsDot"),
    alertsOverlay: $("#alertsOverlay"),
    alertsPanel: $("#alertsPanel"),
    closeAlertsBtn: $("#closeAlertsBtn"),
    enableAlertsBtn: $("#enableAlertsBtn"),
    testAlertBtn: $("#testAlertBtn"),
    disableAlertsBtn: $("#disableAlertsBtn"),
    alertOccupants: $("#alertOccupants"),
    alertsStatus: $("#alertsStatus"),
    alertsStatusText: $("#alertsStatusText"),
    alertsInfo: $("#alertsInfo"),
    alertLog: $("#alertLog"),
    clearAlertsLogBtn: $("#clearAlertsLogBtn"),
    catalogCard: $("#catalogCard"),
    catalogList: $("#catalogList"),
    catalogCount: $("#catalogCount"),
    alertCta: $("#alertCta"),
    alertCtaTitle: $("#alertCtaTitle"),
    alertCtaText: $("#alertCtaText"),
    alertCtaBtn: $("#alertCtaBtn"),
    alertCtaClose: $("#alertCtaClose"),
    profileOverlay: $("#profileOverlay"),
    profileModal: $("#profileModal"),
    profileCloseBtn: $("#profileCloseBtn"),
    profileAvatar: $("#profileAvatar"),
    profileModalName: $("#profileModalName"),
    profileUsername: $("#profileUsername"),
    profileCid: $("#profileCid"),
    profileBadges: $("#profileBadges"),
    profileLoading: $("#profileLoading"),
    profileError: $("#profileError"),
    profileInfo: $("#profileInfo"),
    profileFollowers: $("#profileFollowers"),
    profileFollowing: $("#profileFollowing"),
    profileJoined: $("#profileJoined"),
    profileAge: $("#profileAge"),
    profileStatusBox: $("#profileStatusBox"),
    profileStatus: $("#profileStatus"),
    profileBioBox: $("#profileBioBox"),
    profileBio: $("#profileBio"),
    profileWebLink: $("#profileWebLink"),
    profileAppLink: $("#profileAppLink"),
    profileCopyBtn: $("#profileCopyBtn"),
    lookForm: $("#lookForm"),
    lookInput: $("#lookInput"),
    lookBtn: $("#lookBtn"),
    lookStatus: $("#lookStatus"),
    lookError: $("#lookError"),
    lookResult: $("#lookResult"),
    lookPrivacyNote: $("#lookPrivacyNote"),
    lookSingle: $("#lookSingle"),
    lookGallery: $("#lookGallery"),
    lookModal: $("#lookModal"),
    lookModalBody: $("#lookModalBody"),
    lookModalClose: $("#lookModalClose"),
    natalForm: $("#natalForm"),
    natalInput: $("#natalInput"),
    natalBtn: $("#natalBtn"),
    natalStatus: $("#natalStatus"),
    natalStatusText: $("#natalStatusText"),
    natalWishlistWrap: $("#natalWishlistWrap"),
    natalWishlist: $("#natalWishlist"),
    natalWishlistTitle: $("#natalWishlistTitle"),
    natalWishlistMeta: $("#natalWishlistMeta"),
    natalError: $("#natalError"),
    natalSuccess: $("#natalSuccess"),
    natalSuccessText: $("#natalSuccessText"),
    natalSuccessCode: $("#natalSuccessCode"),
    roomsForm: $("#roomsForm"),
    roomsInput: $("#roomsInput"),
    roomsBtn: $("#roomsBtn"),
    roomsHint: $("#roomsHint"),
    roomsStatus: $("#roomsStatus"),
    roomsStatusText: $("#roomsStatusText"),
    roomsError: $("#roomsError"),
    roomsResult: $("#roomsResult"),
    roomsProfileAvatar: $("#roomsProfileAvatar"),
    roomsProfileName: $("#roomsProfileName"),
    roomsProfileUsername: $("#roomsProfileUsername"),
    roomsProfileCid: $("#roomsProfileCid"),
    roomsProfileLink: $("#roomsProfileLink"),
    roomsProfileBadges: $("#roomsProfileBadges"),
    roomsProfileStats: $("#roomsProfileStats"),
    roomsProfileCurrent: $("#roomsProfileCurrent"),
    roomsCount: $("#roomsCount"),
    roomsWindow: $("#roomsWindow"),
    roomsSort: $("#roomsSort"),
    roomsGrid: $("#roomsGrid"),
    roomsEmpty: $("#roomsEmpty"),
    rooms3dOverlay: $("#rooms3dOverlay"),
    rooms3dModal: $("#rooms3dModal"),
    rooms3dClose: $("#rooms3dClose"),
    rooms3dTitle: $("#rooms3dTitle"),
    rooms3dMeta: $("#rooms3dMeta"),
    rooms3dWebLink: $("#rooms3dWebLink"),
    rooms3dViewport: $("#rooms3dViewport"),
    rooms3dWrap: $("#rooms3dWrap"),
    rooms3dLoading: $("#rooms3dLoading"),
    rooms3dLoadingText: $("#rooms3dLoadingText"),
    rooms3dFallback: $("#rooms3dFallback"),
    rooms3dFallbackImage: $("#rooms3dFallbackImage"),
    rooms3dFallbackLink: $("#rooms3dFallbackLink"),
  };

  // ---------------- utilidades ----------------

  const timeOf = (value) => {
    const date = value ? new Date(value) : new Date();
    return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  };

  const readableLink = (value) => {
    const link = String(value || "");
    if (!link) return "";
    try {
      return decodeURIComponent(link.replace(/\+/g, "%20"));
    } catch {
      return link;
    }
  };

  const initialsOf = (person) => {
    const raw = String(person?.displayName || person?.username || person?.nick || "?").trim();
    const clean = raw.replace(/[^\p{L}\p{N}]+/gu, "");
    return (clean.slice(0, 2) || "?").toUpperCase();
  };

  const isImvuApiImage = (url) => {
    try {
      const host = new URL(url, window.location.href).hostname.toLowerCase();
      return host === "api.imvu.com" || host.endsWith(".api.imvu.com");
    } catch {
      return false;
    }
  };

  const proxiedImage = (raw) => {
    const url = String(raw || "").trim();
    if (!url) return "";
    if (url.startsWith("/") || url.startsWith("data:") || url.startsWith("blob:")) return url;
    if (!isImvuApiImage(url)) return url;
    return `${HTTP_BASE}/api/avatar?u=${encodeURIComponent(url)}`;
  };

  const avatarSources = (person) => {
    const raw = [
      person?.thumbnail,
      person?.avatarImage,
      person?.avatar,
      person?.lookThumbnail,
      person?.portrait,
      person?.avatarPortrait,
      person?.render,
      person?.lookImage,
    ]
      .map((value) => String(value || "").trim())
      .filter(Boolean);
    const unique = [...new Set(raw)];
    const direct = unique.filter((url) => !isImvuApiImage(url));
    const viaProxy = unique.filter((url) => isImvuApiImage(url));
    return [...new Set([...direct, ...viaProxy])].map(proxiedImage).filter(Boolean);
  };

  const setClass = (element, className) => {
    if (element) element.className = className;
  };

  const safeStorage = {
    get(key) {
      try {
        return localStorage.getItem(key);
      } catch {
        return null;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, value);
      } catch {
        /* modo privado */
      }
    },
    remove(key) {
      try {
        localStorage.removeItem(key);
      } catch {
        /* modo privado */
      }
    },
  };

  const CLIENT_ID_KEY = "radar:clientId";
  let memoryClientId = "";

  function createClientId() {
    try {
      if (window.crypto?.randomUUID) return crypto.randomUUID();
      const bytes = new Uint8Array(16);
      if (window.crypto?.getRandomValues) crypto.getRandomValues(bytes);
      else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      return `m${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    }
  }

  function getRadarClientId() {
    const stored = String(safeStorage.get(CLIENT_ID_KEY) || "");
    if (/^[A-Za-z0-9_-]{8,80}$/.test(stored)) return stored;
    if (!memoryClientId) memoryClientId = createClientId();
    safeStorage.set(CLIENT_ID_KEY, memoryClientId);
    return memoryClientId;
  }

  // ---------------- conexao WebSocket ----------------

  function setConnection(kind) {
    const map = {
      online: ["conn conn-online", "online"],
      connecting: ["conn conn-connecting", "conectando"],
      offline: ["conn conn-offline", "offline"],
    };
    const [className, label] = map[kind] || map.offline;
    setClass(els.connection, className);
    if (els.connectionText) els.connectionText.textContent = label;
  }

  function wsSend(payload) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false;
    try {
      state.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  const CONFIG_CONTENTS_API =
    "https://api.github.com/repos/ronilsondesouza045-beep/imvu-site/contents/frontend/config.js";

  function parseBackendFromConfig(text) {
    const match = String(text || "").match(/RADAR_BACKEND\s*=\s*["'](https?:\/\/[^"']+)["']/);
    return match ? match[1].trim().replace(/\/+$/, "") : "";
  }

  async function probeBackend(base, timeoutMs = 6000) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const response = await fetch(`${base}/health?t=${Date.now()}`, {
        cache: "no-store",
        signal: controller.signal,
      }).finally(() => clearTimeout(timer));
      if (!response.ok) return false;
      const json = await response.json().catch(() => null);
      return Boolean(json && json.ok === true);
    } catch {
      return false;
    }
  }

  async function fetchPublishedBackend() {
    // API de contents enxerga o commit novo na hora, sem esperar Pages/CDN.
    try {
      const response = await fetch(`${CONFIG_CONTENTS_API}?ref=main&t=${Date.now()}`, {
        cache: "no-store",
        headers: { Accept: "application/vnd.github+json" },
      });
      if (response.ok) {
        const json = await response.json().catch(() => null);
        if (json?.content) {
          const text = atob(String(json.content).replace(/\s+/g, ""));
          const found = parseBackendFromConfig(text);
          if (found) return found;
        }
      }
    } catch {
      /* rede/cors/limite: cai para o config.js do Pages */
    }
    try {
      const url = new URL("config.js", document.baseURI);
      url.searchParams.set("t", String(Date.now()));
      const response = await fetch(url, { cache: "no-store" });
      if (response.ok) return parseBackendFromConfig(await response.text());
    } catch {
      /* ignora */
    }
    return "";
  }

  function applyBackend(nextBase, { persist = true } = {}) {
    const clean = String(nextBase || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(clean)) return false;
    const ws = wsUrlFromBase(clean);
    if (clean === HTTP_BASE && ws === WS_URL) return false;
    HTTP_BASE = clean;
    WS_URL = ws;
    window.RADAR_BACKEND = clean;
    window.RADAR_HTTP_BASE = clean;
    if (persist) {
      try {
        localStorage.setItem("radar:backend", JSON.stringify({ url: clean, at: Date.now() }));
      } catch {
        /* modo privado */
      }
    }
    try {
      window.dispatchEvent(new CustomEvent("radar:backend-changed", { detail: { base: clean } }));
    } catch {
      /* ignora */
    }
    const socket = state.ws;
    if (socket) {
      try {
        socket.close();
      } catch {
        /* ignora */
      }
    }
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    state.reconnectDelay = 800;
    state.reconnectAttempts = 0;
    toast("Reconectando ao servidor", {
      kind: "info",
      detail: "O endereço do túnel mudou e o app encontrou o novo automaticamente.",
    });
    connect();
    return true;
  }

  async function discoverBackend() {
    if (explicitBackend) return false;
    if (backendTracker.discovering) return false;
    const now = Date.now();
    if (now - backendTracker.lastDiscoverAt < 12_000) return false;
    backendTracker.lastDiscoverAt = now;
    backendTracker.discovering = true;
    try {
      const found = await fetchPublishedBackend();
      if (!found || found === HTTP_BASE) return false;
      if (!(await probeBackend(found, 7000))) return false;
      return applyBackend(found);
    } catch {
      return false;
    } finally {
      backendTracker.discovering = false;
    }
  }

  async function initCachedBackend() {
    if (explicitBackend) return;
    try {
      const cached = JSON.parse(localStorage.getItem("radar:backend") || "null");
      const url = cached && typeof cached.url === "string" ? cached.url.trim().replace(/\/+$/, "") : "";
      if (!url || url === HTTP_BASE || !/^https?:\/\//i.test(url)) return;
      if (await probeBackend(url, 3500)) applyBackend(url, { persist: false });
    } catch {
      /* ignora */
    }
  }

  function connect() {
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return;
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }
    setConnection("connecting");

    let socket;
    try {
      socket = new WebSocket(WS_URL);
    } catch {
      setConnection("offline");
      scheduleReconnect();
      return;
    }
    state.ws = socket;

    socket.addEventListener("open", () => {
      if (state.ws !== socket) return;
      state.connected = true;
      state.reconnectDelay = 1000;
      state.reconnectAttempts = 0;
      state.lastMessageAt = Date.now();
      setConnection("online");
      if (state.watching && state.currentNick) {
        wsSend({ type: "watch", nick: state.currentNick });
      }
    });

    socket.addEventListener("message", (event) => {
      if (state.ws !== socket) return;
      state.lastMessageAt = Date.now();
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      handleMessage(message);
    });

    socket.addEventListener("close", () => {
      if (state.ws !== socket) return;
      state.connected = false;
      state.ws = null;
      alerts.boundToBackend = false;
      state.catalogWatching.clear();
      for (const entry of state.catalog) {
        entry.observing = false;
        entry.occupants = [];
        entry.liveTotal = null;
      }
      catalogRender();
      setConnection("offline");
      scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      try {
        socket.close();
      } catch {
        /* ignora */
      }
    });
  }

  function scheduleReconnect() {
    if (state.reconnectTimer) return;
    const wait = state.reconnectDelay;
    state.reconnectDelay = Math.min(Math.round(state.reconnectDelay * 1.7), 15_000);
    state.reconnectAttempts += 1;
    setConnection("offline");
    if (state.reconnectAttempts >= 2) {
      discoverBackend().catch(() => {});
    }
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      connect();
    }, wait);
  }

  // ---------------- alertas / Web Push ----------------

  function alertsLoadSettings() {
    alerts.enabled = safeStorage.get("radar:alertsEnabled") === "1";
    alerts.mode = safeStorage.get("radar:alertMode") || "";
    alerts.settings.occupants = safeStorage.get("radar:alertOccupants") === "1";
    alerts.expiresAt = Number(safeStorage.get("radar:alertExpires") || 0) || 0;
    alerts.ttlMs = Number(safeStorage.get("radar:alertTtl") || 0) || 0;
    alerts.nick = safeStorage.get("radar:alertNick") || "";
    try {
      const parsed = JSON.parse(safeStorage.get("radar:alertLog") || "[]");
      alerts.log = Array.isArray(parsed) ? parsed : [];
    } catch {
      alerts.log = [];
    }
  }

  function alertsSaveSettings() {
    safeStorage.set("radar:alertsEnabled", alerts.enabled ? "1" : "0");
    safeStorage.set("radar:alertMode", alerts.mode || "");
    safeStorage.set("radar:alertOccupants", alerts.settings.occupants ? "1" : "0");
    safeStorage.set("radar:alertExpires", String(alerts.expiresAt || 0));
    safeStorage.set("radar:alertTtl", String(alerts.ttlMs || 0));
    safeStorage.set("radar:alertNick", alerts.nick || "");
    safeStorage.set("radar:alertLog", JSON.stringify(alerts.log.slice(0, 20)));
  }

  function alertLogAdd(text) {
    if (!text) return;
    const clean = String(text).slice(0, 160);
    const last = alerts.log[0];
    if (last && last.text === clean && Date.now() - Number(last.at || 0) < 20_000) {
      last.at = Date.now();
      safeStorage.set("radar:alertLog", JSON.stringify(alerts.log));
      alertLogRender();
      return;
    }
    alerts.log.unshift({ at: Date.now(), text: clean });
    alerts.log = alerts.log.slice(0, 20);
    safeStorage.set("radar:alertLog", JSON.stringify(alerts.log));
    alertLogRender();
  }

  function alertLogTime(value) {
    const date = value ? new Date(value) : new Date();
    if (Number.isNaN(date.getTime())) return timeOf(value);
    const now = new Date();
    const time = date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    if (date.toDateString() === now.toDateString()) return time;
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return `ontem ${time}`;
    return `${date.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })} ${time}`;
  }

  function alertLogRender() {
    if (!els.alertLog) return;
    els.alertLog.replaceChildren();
    if (!alerts.log.length) {
      els.alertLog.textContent = "Nenhum aviso ainda.";
      return;
    }
    for (const entry of alerts.log) {
      const item = document.createElement("div");
      item.className = "alert-log-item";
      const time = document.createElement("span");
      time.className = "alert-log-time";
      time.textContent = alertLogTime(entry.at);
      const text = document.createElement("span");
      text.className = "alert-log-text";
      text.textContent = entry.text;
      item.append(time, text);
      els.alertLog.appendChild(item);
    }
  }

  function alertRemainingLabel(expiresAt) {
    const ms = Number(expiresAt || 0) - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const hours = Math.floor(ms / 3_600_000);
    if (hours >= 1) return `${hours}h`;
    return `${Math.max(1, Math.floor(ms / 60_000))}min`;
  }

  function renderAlertsCta() {
    const cta = els.alertCta;
    if (!cta) return;
    const view = document.body.dataset.view || "radar";
    const supported = typeof Notification !== "undefined" && alerts.permission !== "denied";
    const visible =
      supported &&
      view === "radar" &&
      state.watching &&
      Boolean(state.currentNick) &&
      !alerts.enabled &&
      alerts.ctaDismissedNick !== state.currentNick;
    cta.classList.toggle("hidden", !visible);
    cta.classList.toggle("is-visible", visible);
    if (!visible) return;
    const name = state.target?.displayName || state.target?.username || state.currentNick;
    if (els.alertCtaTitle) els.alertCtaTitle.textContent = `Avisos de ${name} no celular`;
    if (els.alertCtaText) {
      els.alertCtaText.textContent = alerts.pushEnabled
        ? "Ative o push por 24h — mesmo com o site fechado."
        : "Ative os alertas para não perder a próxima sala.";
    }
    if (els.alertCtaBtn) {
      els.alertCtaBtn.disabled = alerts.busy;
      els.alertCtaBtn.textContent = alerts.busy ? "Ativando..." : "Ativar";
    }
  }

  function scheduleAlertExpiry() {
    if (alerts.expiryTimer) {
      clearTimeout(alerts.expiryTimer);
      alerts.expiryTimer = null;
    }
    if (!alerts.enabled || !alerts.expiresAt) return;
    const wait = Math.max(0, alerts.expiresAt - Date.now()) + 1_000;
    alerts.expiryTimer = setTimeout(() => {
      alerts.expiryTimer = null;
      if (alerts.expiresAt && alerts.expiresAt <= Date.now()) {
        alerts.enabled = false;
        alerts.mode = "";
        alerts.subscription = null;
        alerts.expiresAt = 0;
        alerts.nick = "";
        alerts.boundToBackend = false;
        alertsSaveSettings();
        alertsRender();
        alertLogAdd("Alertas expiraram");
      }
    }, Math.min(wait, 2 ** 31 - 1));
  }

  function alertsRender() {
    if (!els.alertsBtn) return;
    els.alertsBtn.classList.toggle("is-on", alerts.enabled);
    els.alertsDot?.classList.toggle("hidden", !alerts.enabled);

    if (els.alertsStatus) {
      els.alertsStatus.className = "alerts-status";
      let kind = "";
      let text = "Alertas desativados";
      if (alerts.busy) {
        kind = "is-warn";
        text = "Ativando alertas... aguarde até 30s";
      } else if (alerts.permission === "denied") {
        kind = "is-error";
        text = "Permissão de notificação negada";
      } else if (typeof Notification === "undefined") {
        kind = "is-warn";
        text = "Navegador sem suporte a notificações";
      } else if (alerts.enabled) {
        kind = "is-active";
        const total = alerts.ttlMs > 0 ? ` · ${Math.max(1, Math.round(alerts.ttlMs / 3_600_000))}h` : "";
        text = `Alertas ativos${total} · ${alerts.mode === "push" ? "push" : "aba aberta"}`;
      }
      if (kind) els.alertsStatus.classList.add(kind);
      if (els.alertsStatusText) els.alertsStatusText.textContent = text;
    }

    const publicRoom = isPublicRoom(state.room);
    els.enableAlertsBtn?.classList.toggle("hidden", alerts.enabled || publicRoom);
    els.disableAlertsBtn?.classList.toggle("hidden", !alerts.enabled);
    if (els.enableAlertsBtn) els.enableAlertsBtn.disabled = alerts.busy;
    if (els.testAlertBtn) els.testAlertBtn.disabled = alerts.busy;
    if (els.disableAlertsBtn) els.disableAlertsBtn.disabled = alerts.busy;
    if (els.alertOccupants) els.alertOccupants.checked = alerts.settings.occupants;

    if (els.alertsInfo) {
      let info = "";
      if (publicRoom) {
        info = "Sala pública: localização visível, sem alerta no chat.";
      } else if (alerts.busy) {
        info = "Preparando a assinatura push. Pode levar até 30s...";
      } else if (alerts.enabled) {
        const monitored = alerts.nick || state.currentNick || "nick";
        const left = alertRemainingLabel(alerts.expiresAt);
        info =
          alerts.mode === "push"
            ? `Monitorando @${monitored}. ${left ? `Expira em ${left}` : "Push ativo"} — pode fechar o site.`
            : `Monitorando @${monitored}. Mantenha a aba aberta em segundo plano.`;
      } else if (!state.currentNick) {
        info = "Vigie um nick primeiro e ative os alertas.";
      } else if (alerts.pushEnabled) {
        info = `Pronto para ativar alertas para @${state.currentNick}.`;
      } else {
        info = "Push indisponível neste navegador; os alertas funcionam com a aba aberta.";
      }
      els.alertsInfo.textContent = info;
    }

    alertLogRender();
    renderAlertsCta();
  }

  function alertsOpen() {
    if (!els.alertsPanel || !els.alertsOverlay) return;
    if (alerts.closeTimer) { clearTimeout(alerts.closeTimer); alerts.closeTimer = null; }
    alertsRender();
    els.alertsPanel.classList.remove("hidden");
    els.alertsOverlay.classList.remove("hidden");
    els.alertsPanel.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => {
      els.alertsPanel.classList.add("is-open");
      els.alertsOverlay.classList.add("is-open");
    });
    document.body.style.overflow = "hidden";
  }

  function alertsClose() {
    if (!els.alertsPanel || !els.alertsOverlay) return;
    els.alertsPanel.classList.remove("is-open");
    els.alertsOverlay.classList.remove("is-open");
    els.alertsPanel.setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
    alerts.closeTimer = setTimeout(() => {
      els.alertsPanel.classList.add("hidden");
      els.alertsOverlay.classList.add("hidden");
      alerts.closeTimer = null;
    }, 260);
  }

  async function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return null;
    if (alerts.registration) return alerts.registration;
    try {
      alerts.registration = await navigator.serviceWorker.register("sw.js");
      await navigator.serviceWorker.ready.catch(() => {});
      return alerts.registration;
    } catch {
      return null;
    }
  }

  async function fetchPushConfig() {
    try {
      const response = await fetch(`${HTTP_BASE}/api/push/key`, { cache: "no-store" });
      if (!response.ok) return false;
      const json = await response.json();
      alerts.publicKey = String(json?.key || "");
      alerts.pushEnabled = Boolean(json?.enabled && alerts.publicKey);
      return alerts.pushEnabled;
    } catch {
      alerts.pushEnabled = false;
      alerts.publicKey = "";
      return false;
    }
  }

  function urlBase64ToUint8Array(base64String) {
    const padding = "=".repeat((4 - (String(base64String).length % 4)) % 4);
    const base64 = (String(base64String) + padding).replace(/-/g, "+").replace(/_/g, "/");
    const raw = atob(base64);
    const output = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index += 1) output[index] = raw.charCodeAt(index);
    return output;
  }

  function subscriptionKeyMatches(subscription, key) {
    try {
      const existing = subscription?.options?.applicationServerKey;
      if (!existing) return true;
      const current = new Uint8Array(existing);
      const wanted = urlBase64ToUint8Array(key);
      if (current.length !== wanted.length) return false;
      for (let index = 0; index < current.length; index += 1) {
        if (current[index] !== wanted[index]) return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  async function getPushSubscription() {
    const registration = await registerServiceWorker();
    if (!registration || !("PushManager" in window)) return null;
    if (!alerts.publicKey) await fetchPushConfig();
    if (!alerts.publicKey) return null;

    let subscription = await registration.pushManager.getSubscription();
    if (subscription && !subscriptionKeyMatches(subscription, alerts.publicKey)) {
      try {
        await subscription.unsubscribe();
      } catch {
        /* ignora */
      }
      subscription = null;
    }
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(alerts.publicKey),
      });
    }
    return subscription;
  }

  async function showLocalNotification(title, body) {
    const registration = alerts.registration || (await registerServiceWorker());
    if (!registration) return false;
    try {
      await registration.showNotification(title, {
        body,
        icon: new URL("icons/radar-icon-192.png", document.baseURI).href,
        badge: new URL("icons/radar-icon-192.png", document.baseURI).href,
        tag: `radar-local-${Date.now()}`,
        data: { url: window.location.href },
      });
      return true;
    } catch {
      return false;
    }
  }

  function maybeLocalNotify(title, body) {
    if (!alerts.enabled || alerts.mode !== "local") return;
    if (!document.hidden) return;
    showLocalNotification(title, body);
  }

  function wsSendWhenOpen(payload, timeout = 6_000) {
    if (wsSend(payload)) return Promise.resolve(true);
    connect();
    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (wsSend(payload)) {
          clearInterval(timer);
          resolve(true);
          return;
        }
        if (Date.now() - started > timeout) {
          clearInterval(timer);
          resolve(false);
        }
      }, 250);
    });
  }

  async function sendAlertStart(nick) {
    if (!alerts.subscription?.endpoint) return false;
    const sent = await wsSendWhenOpen({
      type: "alert_start",
      nick,
      subscription: alerts.subscription,
      clientId: alerts.clientId,
      settings: { occupants: alerts.settings.occupants },
    });
    if (!sent) return false;
    alerts.busy = true;
    alertsRender();
    if (alerts.pendingTimer) clearTimeout(alerts.pendingTimer);
    alerts.pendingTimer = setTimeout(() => {
      alerts.pendingTimer = null;
      if (alerts.boundToBackend) return;
      alerts.busy = false;
      alertsRender();
      toast("O servidor não confirmou os alertas", {
        kind: "warn",
        detail: "Tente ativar novamente.",
      });
    }, 20_000);
    return true;
  }

  function withTimeout(promise, ms, message) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
    ]);
  }

  async function enableAlerts() {
    if (alerts.busy) return;
    if (!state.currentNick) {
      alertsOpen();
      toast("Vigie um nick primeiro", { kind: "warn", detail: "Digite o nick e clique em Vigiar." });
      return;
    }
    if (typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") {
      toast("Este navegador não suporta notificações", { kind: "danger" });
      return;
    }

    alerts.busy = true;
    alertsRender();
    try {
      const permission = await Notification.requestPermission();
      alerts.permission = permission;
      if (permission !== "granted") {
        toast("Permissão de notificação negada", {
          kind: "warn",
          detail: "Libere as notificações nas configurações do navegador.",
        });
        return;
      }

      const registration = await registerServiceWorker();
      if (!registration) throw new Error("service worker indisponível");

      const pushReady = await fetchPushConfig();
      let subscription = null;
      let pushError = null;
      if (pushReady) {
        try {
          subscription = await withTimeout(
            getPushSubscription(),
            30_000,
            "tempo esgotado ao criar a assinatura push"
          );
        } catch (error) {
          pushError = error;
          subscription = null;
          window.__radarPushError = String(error?.stack || error?.message || error);
          console.warn("[alerts] push falhou", error);
        }
      }

      if (subscription) {
        alerts.subscription = subscription.toJSON ? subscription.toJSON() : subscription;
        alerts.mode = "push";
        alerts.enabled = true;
        alerts.nick = state.currentNick;
        alerts.boundToBackend = false;
        alertsSaveSettings();
        const sent = await sendAlertStart(state.currentNick);
        if (!sent) throw new Error("sem conexão com o servidor");
        await showLocalNotification(
          "Ativando alertas",
          `Avisos de ${state.currentNick} serão enviados pelo navegador.`
        );
        alertLogAdd(`Ativando alertas para @${state.currentNick}`);
      } else {
        alerts.mode = "local";
        alerts.enabled = true;
        alerts.nick = state.currentNick;
        alerts.expiresAt = Date.now() + 24 * 60 * 60 * 1000;
        alerts.ttlMs = 24 * 60 * 60 * 1000;
        alerts.boundToBackend = false;
        alertsSaveSettings();
        await showLocalNotification(
          "Alertas locais ativados",
          "Mantenha esta aba aberta em segundo plano para receber os avisos."
        );
        alertLogAdd(`Alertas locais ativados para @${state.currentNick}`);
        toast("Alertas locais ativados", {
          kind: "success",
          detail: pushError
            ? "Push indisponível agora; mantenha a aba aberta."
            : "Mantenha a aba aberta (pode minimizar).",
        });
      }
    } catch (error) {
      alerts.enabled = false;
      alerts.mode = "";
      alerts.boundToBackend = false;
      alerts.busy = false;
      alertsSaveSettings();
      toast("Falha ao ativar alertas", {
        kind: "danger",
        detail: error?.message || String(error),
      });
    } finally {
      alerts.busy = false;
      alertsRender();
    }
  }

  async function disableAlerts({ silent = false } = {}) {
    const endpoint = alerts.subscription?.endpoint || "";
    if (endpoint) {
      await wsSendWhenOpen(
        { type: "alert_stop", endpoint, clientId: alerts.clientId },
        3_000
      ).catch(() => false);
    }
    try {
      const registration = alerts.registration || (await registerServiceWorker());
      const subscription = await registration?.pushManager?.getSubscription();
      if (subscription) await subscription.unsubscribe();
    } catch {
      /* ignora */
    }

    alerts.enabled = false;
    alerts.mode = "";
    alerts.subscription = null;
    alerts.expiresAt = 0;
        alerts.ttlMs = 0;
        alerts.nick = "";
        alerts.boundToBackend = false;
        alerts.busy = false;
        if (alerts.pendingTimer) {
          clearTimeout(alerts.pendingTimer);
          alerts.pendingTimer = null;
        }
    if (alerts.expiryTimer) {
      clearTimeout(alerts.expiryTimer);
      alerts.expiryTimer = null;
    }
    alertsSaveSettings();
    alertsRender();
    alertLogAdd("Alertas desativados");
    if (!silent) toast("Alertas desativados", { kind: "info" });
  }

  async function testAlerts() {
    if (alerts.busy) return;
    if (typeof Notification === "undefined") {
      toast("Este navegador não suporta notificações", { kind: "danger" });
      return;
    }
    let permission = Notification.permission;
    if (permission !== "granted") permission = await Notification.requestPermission();
    alerts.permission = permission;
    if (permission !== "granted") {
      toast("Permissão de notificação negada", { kind: "warn" });
      alertsRender();
      return;
    }
    const registration = await registerServiceWorker();
    if (!registration) {
      toast("Service worker indisponível", { kind: "danger" });
      return;
    }
    await showLocalNotification("Teste de alerta", "Se você está vendo isso, as notificações estão funcionando.");
    if (alerts.enabled && alerts.mode === "push" && alerts.subscription?.endpoint) {
      wsSend({
        type: "alert_test",
        endpoint: alerts.subscription.endpoint,
        clientId: alerts.clientId,
      });
    }
    toast("Teste enviado", { kind: "success", detail: "Veja a notificação do navegador." });
  }

  async function initAlerts() {
    alerts.clientId = getRadarClientId();
    alerts.permission = typeof Notification !== "undefined" ? Notification.permission : "unsupported";
    alertsLoadSettings();
    await fetchPushConfig().catch(() => false);

    if (alerts.enabled && alerts.expiresAt && alerts.expiresAt < Date.now()) {
      alerts.enabled = false;
      alerts.mode = "";
      alerts.subscription = null;
      alerts.expiresAt = 0;
      alerts.ttlMs = 0;
      alerts.nick = "";
    }
    if (alerts.enabled && alerts.permission === "denied") {
      alerts.enabled = false;
      alerts.mode = "";
      alerts.subscription = null;
    }

    const registration = await registerServiceWorker();
    if (registration && alerts.enabled && alerts.mode === "push") {
      try {
        alerts.publicKey = "";
        await fetchPushConfig();
        const subscription = await registration.pushManager?.getSubscription();
        if (subscription) {
          alerts.subscription = subscription.toJSON ? subscription.toJSON() : subscription;
        } else {
          alerts.enabled = false;
          alerts.mode = "";
          alerts.subscription = null;
        }
      } catch {
        alerts.enabled = false;
        alerts.mode = "";
        alerts.subscription = null;
      }
    }

    alertsSaveSettings();
    alertsRender();
    scheduleAlertExpiry();
  }

  // ---------------- modal de perfil ----------------

  const profileWebUrl = (username, cid) => {
    const key = String(username || cid || "").trim();
    return key ? `https://www.imvu.com/next/u/${encodeURIComponent(key)}/` : "";
  };

  const profileAppUrl = (username, cid) => {
    const key = String(username || cid || "").trim();
    return key ? `https://www.imvu.com/user/${encodeURIComponent(key)}/` : "";
  };

  const formatProfileNumber = (value) => {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return "—";
    return number.toLocaleString("pt-BR");
  };

  const formatProfileDate = (value) => {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return "—";
    return date.toLocaleDateString("pt-BR", { day: "2-digit", month: "long", year: "numeric" });
  };

  function renderProfileBadges(data) {
    if (!els.profileBadges) return;
    els.profileBadges.replaceChildren();
    const online = Boolean(data?.online);
    els.profileBadges.appendChild(makeBadge(online ? "online" : "offline", online ? "tag-online" : "tag-offline"));
    if (data?.isVip) els.profileBadges.appendChild(makeBadge("VIP", "tag-vip"));
    if (data?.isAp) els.profileBadges.appendChild(makeBadge("AP", "tag-ap"));
    if (data?.isAgeVerified || data?.isAdult) {
      els.profileBadges.appendChild(makeBadge("18+", "tag-adult"));
    }
  }

  function renderProfileAvatar(data) {
    if (!els.profileAvatar) return;
    els.profileAvatar.replaceChildren();
    const person = {
      displayName: data?.displayName || data?.username || "",
      username: data?.username || "",
      thumbnail: data?.thumbnail || "",
      avatar: data?.avatar || "",
      avatarPortrait: data?.avatarPortrait || data?.portrait || "",
      portrait: data?.portrait || "",
    };
    const avatar = createAvatar(person, "profile-avatar");
    while (avatar.firstChild) els.profileAvatar.appendChild(avatar.firstChild);
  }

  function renderProfile(profile, requestId) {
    if (!profileModal.open || requestId !== profileModal.requestId || !profile) return;
    els.profileLoading?.classList.add("hidden");
    els.profileError?.classList.add("hidden");

    if (els.profileModalName) els.profileModalName.textContent = profile.displayName || profile.username || profile.cid;
    if (els.profileUsername) els.profileUsername.textContent = `@${profile.username || profile.cid || "—"}`;
    if (els.profileCid) els.profileCid.textContent = `cid ${profile.cid || "—"}`;
    renderProfileBadges(profile);
    renderProfileAvatar(profile);

    if (els.profileFollowers) els.profileFollowers.textContent = formatProfileNumber(profile.followers);
    if (els.profileFollowing) els.profileFollowing.textContent = formatProfileNumber(profile.following);
    if (els.profileJoined) els.profileJoined.textContent = formatProfileDate(profile.joinedAt);
    if (els.profileAge) els.profileAge.textContent = profile.age ? `${profile.age} anos` : "—";

    if (els.profileStatusBox && els.profileStatus) {
      const status = String(profile.status || "").trim();
      els.profileStatus.textContent = status;
      els.profileStatusBox.classList.toggle("hidden", !status);
    }
    if (els.profileBioBox && els.profileBio) {
      const bio = String(profile.bio || "").trim();
      els.profileBio.textContent = bio;
      els.profileBioBox.classList.toggle("hidden", !bio);
    }

    const webUrl = profile.webUrl || profileWebUrl(profile.username, profile.cid);
    const appUrl = profile.appUrl || profileAppUrl(profile.username, profile.cid);
    if (els.profileWebLink) els.profileWebLink.href = webUrl || "#";
    if (els.profileAppLink) els.profileAppLink.href = appUrl || "#";
    if (els.profileCopyBtn) {
      els.profileCopyBtn.dataset.link = webUrl || "";
      els.profileCopyBtn.disabled = !webUrl;
    }

    els.profileInfo?.classList.remove("hidden");
  }

  function openProfileModal() {
    if (!els.profileModal || !els.profileOverlay) return;
    els.profileOverlay.classList.remove("hidden");
    els.profileModal.classList.remove("hidden");
    els.profileOverlay.setAttribute("aria-hidden", "false");
    els.profileModal.setAttribute("aria-hidden", "false");
    requestAnimationFrame(() => {
      els.profileModal.classList.add("is-open");
      els.profileOverlay.classList.add("is-open");
    });
    document.body.style.overflow = "hidden";
    setTimeout(() => els.profileCloseBtn?.focus?.(), 60);
  }

  function closeProfileModal() {
    if (!profileModal.open) return;
    profileModal.open = false;
    profileModal.cid = "";
    profileModal.requestId += 1;
    els.profileModal?.classList.remove("is-open");
    els.profileOverlay?.classList.remove("is-open");
    els.profileModal?.setAttribute("aria-hidden", "true");
    els.profileOverlay?.setAttribute("aria-hidden", "true");
    setTimeout(() => {
      if (profileModal.open) return;
      els.profileModal?.classList.add("hidden");
      els.profileOverlay?.classList.add("hidden");
    }, 260);
    const alertsOpenNow = els.alertsPanel && !els.alertsPanel.classList.contains("hidden");
    document.body.style.overflow = alertsOpenNow ? "hidden" : "";
  }

  function openProfile(person) {
    if (!person?.cid) return;
    const cid = String(person.cid);
    const requestId = profileModal.requestId + 1;
    profileModal.requestId = requestId;
    profileModal.open = true;
    profileModal.cid = cid;

    if (els.profileModalName) els.profileModalName.textContent = person.displayName || person.username || cid;
    if (els.profileUsername) els.profileUsername.textContent = `@${person.username || cid}`;
    if (els.profileCid) els.profileCid.textContent = `cid ${cid}`;
    renderProfileBadges(person);
    renderProfileAvatar(person);

    if (els.profileFollowers) els.profileFollowers.textContent = "—";
    if (els.profileFollowing) els.profileFollowing.textContent = "—";
    if (els.profileJoined) els.profileJoined.textContent = "—";
    if (els.profileAge) els.profileAge.textContent = "—";
    els.profileInfo?.classList.add("hidden");
    els.profileError?.classList.add("hidden");
    if (els.profileError) els.profileError.textContent = "";
    els.profileLoading?.classList.remove("hidden");
    if (els.profileLoading) els.profileLoading.textContent = "Carregando perfil...";

    const webUrl = profileWebUrl(person.username, cid);
    const appUrl = profileAppUrl(person.username, cid);
    if (els.profileWebLink) els.profileWebLink.href = webUrl || "#";
    if (els.profileAppLink) els.profileAppLink.href = appUrl || "#";
    if (els.profileCopyBtn) {
      els.profileCopyBtn.dataset.link = webUrl || "";
      els.profileCopyBtn.disabled = !webUrl;
    }

    openProfileModal();

    const cached = profileModal.cache.get(cid);
    if (cached && Date.now() - cached.at < 120_000) {
      renderProfile(cached.profile, requestId);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    fetch(`${HTTP_BASE}/api/perfil/${encodeURIComponent(cid)}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const json = await response.json().catch(() => ({}));
        if (!response.ok || !json?.ok || !json.profile) {
          throw new Error(json?.error || "Perfil indisponível no momento.");
        }
        profileModal.cache.set(cid, { at: Date.now(), profile: json.profile });
        renderProfile(json.profile, requestId);
      })
      .catch((error) => {
        if (!profileModal.open || requestId !== profileModal.requestId) return;
        els.profileLoading?.classList.add("hidden");
        if (els.profileError) {
          els.profileError.textContent =
            error?.name === "AbortError"
              ? "O IMVU demorou para responder. Tente novamente."
              : error?.message || "Não foi possível carregar o perfil.";
          els.profileError.classList.remove("hidden");
        }
      })
      .finally(() => clearTimeout(timer));
  }

  // ---------------- mensagens do backend ----------------

  function handleMessage(message) {
    switch (message.type) {
      case "hello":
        state.serverStatus = message.status || null;
        break;

      case "watching":
        state.target = message.target || null;
        if (!state.watchStartedAt) state.watchStartedAt = Date.now();
        els.stopBtn?.classList.remove("hidden");
        if (els.watchBtn) {
          els.watchBtn.disabled = false;
          els.watchBtn.textContent = "Vigiar";
        }
        renderTarget();
        alertsRender();
        catalogRender();
        if (
          alerts.enabled &&
          !alerts.busy &&
          alerts.mode === "push" &&
          alerts.subscription?.endpoint &&
          (!alerts.boundToBackend || alerts.nick !== (message.nick || state.currentNick))
        ) {
          sendAlertStart(message.nick || state.currentNick).catch(() => {});
        }
        break;

      case "status":
        state.status = message.state || "idle";
        state.statusText = message.message || state.statusText;
        if (message.target) state.target = message.target;
        if (!state.room) {
          setStatus(state.status, state.statusText);
          renderRoomsState();
        } else if (roomIsCached(state.room)) {
          setStatus("online", `Última sala vista: ${roomDisplayName(state.room)} (cache)`);
        } else if (state.status === "online" && isPublicRoom(state.room)) {
          setStatus("online", publicRoomStatusText(state.room));
        } else {
          setStatus(state.status, state.statusText);
        }
        renderTarget();
        break;

      case "last_seen": {
        const room = message.room;
        if (!room?.roomId) break;
        catalogAdd({
          roomId: room.roomId,
          roomName: room.name || `Sala ${room.roomId}`,
          privacy: room.privacy || "public",
          lastSeenAt: message.lastSeen || message.seenAt || Date.now(),
          source: "cache",
          active: false,
        });
        if (!state.room) {
          const age = catalogAgeLabel(message.lastSeen || message.seenAt);
          setStatus(
            "loading",
            `Buscando sala atual... última vista: ${roomDisplayName(room)} (${age})`
          );
        }
        break;
      }

      case "room": {
        const previousRoomId = state.room?.roomId || "";
        const rooms = normalizeRooms(message);
        const primaryId = String(message.room?.roomId || rooms[0]?.roomId || "");
        const primary = rooms.find((room) => room.roomId === primaryId) || rooms[0] || null;
        const roomChanged = Boolean(primary?.roomId) && primary.roomId !== previousRoomId;
        if (previousRoomId && primary?.roomId && previousRoomId !== primary.roomId) {
          toast("Mudou de sala", {
            kind: "info",
            detail: `${roomDisplayName(state.room)} â†’ ${roomDisplayName(primary)}`,
          });
        }
        state.rooms = rooms;
        state.room = primary;
        state.passive = false;
        state.passiveMessage = "";
        state.occupants = primary?.occupants?.length
          ? primary.occupants
          : Array.isArray(message.occupants)
            ? message.occupants
            : [];
        for (const entry of state.catalog) entry.active = false;
        const catalogRooms = rooms.length ? rooms : primary ? [primary] : [];
        for (const room of catalogRooms) {
          if (!room?.roomId) continue;
          catalogAdd({
            roomId: room.roomId,
            roomName: roomDisplayName(room),
            privacy: room.privacy || "",
            lastSeenAt: Date.now(),
            source: room.source || "live",
            active: room.roomId === primary?.roomId,
            owner: room.owner || "",
            capacity: Number(room.capacity) || 0,
            occupants: Array.isArray(room.occupants) ? room.occupants : [],
            liveTotal: Number.isFinite(Number(room.total))
              ? Number(room.total)
              : Array.isArray(room.occupants)
                ? room.occupants.length
                : 0,
          });
        }
        if (message.target) state.target = message.target;
        renderTarget();
        renderRoom();
        renderOccupants();
        alertsRender();
        const cachedRoom = roomIsCached(primary);
        if (cachedRoom) {
          setStatus("online", `Última sala vista: ${roomDisplayName(primary)} (cache)`);
        } else if (isPublicRoom(primary)) {
          setStatus("online", publicRoomStatusText(primary));
        } else {
          setStatus("online", primary ? `Na sala ${roomDisplayName(primary)}` : "Na sala");
        }
        if (primary && roomChanged) {
          const roomLabel = roomLogLabel(primary);
          alertLogAdd(`${cachedRoom ? "Cache" : "Agora"}: ${roomLabel}`);
          maybeLocalNotify(
            "IMVU Radar",
            `${state.target?.displayName || state.target?.username || "Alvo"} • ${roomLabel}`
          );
        }
        break;
      }

      case "passive_tracking":
        state.passive = true;
        state.passiveMessage = String(message.message || "");
        if (message.target) state.target = message.target;
        renderTarget();
        setStatus("loading", "Rastreamento passivo ativo");
        renderRoomsState();
        renderOccupants();
        break;

      case "location_hidden":
        // Compatibilidade com backend antigo.
        state.passive = true;
        if (message.target) state.target = message.target;
        renderTarget();
        setStatus("loading", "Rastreamento passivo ativo");
        renderRoomsState();
        break;

      case "offline":
        state.passive = false;
        state.room = null;
        state.rooms = [];
        state.occupants = [];
        for (const item of state.catalog) item.active = false;
        catalogSave();
        catalogRender();
        renderRoom();
        renderOccupants();
        alertsRender();
        setStatus("offline", message.message || "Sem sala no momento");
        break;

      case "room_leave": {
        const leftRoomId = String(message.room?.roomId || "");
        const roomName = roomDisplayName(message.room);
        if (leftRoomId) {
          state.rooms = state.rooms.filter((room) => room.roomId !== leftRoomId);
        }
        state.room = state.rooms[0] || null;
        state.occupants = state.room?.occupants || [];
        for (const item of state.catalog) item.active = false;
        if (leftRoomId) {
          const left = state.catalog.find((item) => item.roomId === leftRoomId);
          if (left) left.lastSeenAt = Number(message.at) || Date.now();
        }
        if (state.room?.roomId) {
          const current = state.catalog.find((item) => item.roomId === state.room.roomId);
          if (current) {
            current.active = true;
            current.lastSeenAt = Date.now();
          }
        }
        catalogSave();
        catalogRender();
        renderRoom();
        renderOccupants();
        alertsRender();
        if (!state.rooms.length) setStatus("offline", "Fora de sala — monitorando...");
        toast(`${message.nick || state.target?.username || "O alvo"} saiu da sala`, {
          kind: "warn",
          detail: roomName,
        });
        alertLogAdd(`Saiu de ${roomName}`);
        maybeLocalNotify("IMVU Radar", `${message.nick || "Alvo"} saiu de ${roomName}`);
        break;
      }

      case "occupant_join": {
        const person = message.occupant;
        if (person?.cid) {
          const roomId = String(message.room || state.room?.roomId || "");
          const room =
            state.rooms.find((item) => item.roomId === roomId) ||
            (state.room?.roomId === roomId ? state.room : null);
          if (room) {
            if (!Array.isArray(room.occupants)) room.occupants = [];
            if (!room.occupants.some((item) => item.cid === person.cid)) {
              room.occupants.push(person);
              room.total = room.occupants.length;
              room.occupancy = Math.max(Number(room.occupancy) || 0, room.occupants.length);
            }
            if (state.room?.roomId === roomId) state.occupants = room.occupants;
          }
          if (state.catalogNick) {
            const catalogEntry = state.catalog.find(
              (item) => item.roomId === String(roomId)
            );
            if (catalogEntry) {
              if (!Array.isArray(catalogEntry.occupants)) catalogEntry.occupants = [];
              if (
                !catalogEntry.occupants.some(
                  (item) => String(item.cid) === String(person.cid)
                )
              ) {
                catalogEntry.occupants.push(person);
              }
              catalogEntry.liveTotal = catalogEntry.occupants.length;
              catalogRender();
            }
          }
          renderRoom();
          renderOccupants();
        }
        const name = person?.displayName || person?.username || message.nick || "Alguém";
        toast(`${name} entrou na sala`, {
          kind: "success",
          detail: person?.username ? `@${person.username} · ${timeOf(message.at)}` : timeOf(message.at),
        });
        alertLogAdd(`${name} entrou na sala`);
        maybeLocalNotify("IMVU Radar", `${name} entrou na sala`);
        break;
      }

      case "occupant_leave": {
        const cid = message.cid || message.occupant?.cid;
        if (cid) {
          const roomId = String(message.room || state.room?.roomId || "");
          const room =
            state.rooms.find((item) => item.roomId === roomId) ||
            (state.room?.roomId === roomId ? state.room : null);
          if (room && Array.isArray(room.occupants)) {
            room.occupants = room.occupants.filter((item) => item.cid !== cid);
            room.total = room.occupants.length;
            if (state.room?.roomId === roomId) state.occupants = room.occupants;
          }
          if (state.catalogNick) {
            const catalogEntry = state.catalog.find(
              (item) => item.roomId === String(roomId)
            );
            if (catalogEntry && Array.isArray(catalogEntry.occupants)) {
              catalogEntry.occupants = catalogEntry.occupants.filter(
                (item) => String(item.cid) !== String(cid)
              );
              catalogEntry.liveTotal = catalogEntry.occupants.length;
              catalogRender();
            }
          }
          renderRoom();
          renderOccupants();
        }
        const name =
          message.occupant?.displayName ||
          message.occupant?.username ||
          message.nickOut ||
          message.nick ||
          "Alguém";
        toast(`${name} saiu da sala`, {
          kind: "danger",
          detail: message.occupant?.username ? `@${message.occupant.username} · ${timeOf(message.at)}` : timeOf(message.at),
        });
        alertLogAdd(`${name} saiu da sala`);
        maybeLocalNotify("IMVU Radar", `${name} saiu da sala`);
        break;
      }
      case "error":
        setStatus("error", message.message || "Erro no rastreamento");
        renderRoomsState();
        toast(message.message || "Erro no rastreamento", { kind: "danger", detail: message.code || "" });
        if (["capacity", "nick_not_found", "invalid_nick", "login_failed"].includes(message.code)) {
          state.watching = false;
          els.stopBtn?.classList.add("hidden");
          alertsRender();
        }
        if (els.watchBtn) {
          els.watchBtn.disabled = false;
          els.watchBtn.textContent = "Vigiar";
        }
        break;

      case "stopped":
        state.watching = false;
        state.currentNick = "";
        resetToIdle();
        break;

      case "alert_active": {
        if (alerts.pendingTimer) {
          clearTimeout(alerts.pendingTimer);
          alerts.pendingTimer = null;
        }
        alerts.enabled = true;
        alerts.mode = message.mode || "push";
        const serverAt = Number(message.at) || Date.now();
        const serverExpiresAt = Number(message.expiresAt) || 0;
        const ttl = serverExpiresAt > serverAt ? serverExpiresAt - serverAt : 0;
        alerts.ttlMs = ttl;
        alerts.expiresAt = ttl > 0 ? Date.now() + ttl : 0;
        alerts.nick = message.nick || state.currentNick;
        alerts.boundToBackend = true;
        alerts.busy = false;
        alertsSaveSettings();
        scheduleAlertExpiry();
        alertsRender();
        toast("Alertas ativados", {
          kind: "success",
          detail: alerts.expiresAt
            ? `Push ativo por ${alertRemainingLabel(alerts.expiresAt) || "24h"}`
            : "",
        });
        alertLogAdd(`Alertas ativos para @${alerts.nick}`);
        break;
      }

      case "alert_stopped":
        alerts.enabled = false;
        alerts.mode = "";
        alerts.subscription = null;
        alerts.expiresAt = 0;
        alerts.ttlMs = 0;
        alerts.nick = "";
        alerts.boundToBackend = false;
        alerts.busy = false;
    if (alerts.pendingTimer) {
          clearTimeout(alerts.pendingTimer);
          alerts.pendingTimer = null;
        }
        alertsSaveSettings();
        alertsRender();
        break;

      case "alert_error":
        if (message.code === "rate_limit") {
          // Outra confirmação já está a caminho; não desliga os alertas.
          alerts.busy = false;
          alertsRender();
          break;
        }
        alerts.busy = false;
        alerts.boundToBackend = false;
        alerts.enabled = false;
        alerts.mode = "";
        alerts.expiresAt = 0;
        alerts.ttlMs = 0;
        alerts.nick = "";
        if (alerts.pendingTimer) {
          clearTimeout(alerts.pendingTimer);
          alerts.pendingTimer = null;
        }
        alertsSaveSettings();
        alertsRender();
        toast(message.message || "Falha nos alertas", {
          kind: "danger",
          detail: message.code || "",
        });
        alertLogAdd(message.message || "Falha nos alertas");
        break;

      case "cinema_ready": {
        const entry = state.catalog.find(
          (item) => item.roomId === String(message.roomId || "")
        );
        if (!entry) break;
        entry.observing = true;
        entry.occupants = Array.isArray(message.occupants) ? message.occupants : [];
        entry.liveTotal = Number.isFinite(Number(message.total))
          ? Number(message.total)
          : entry.occupants.length;
        if (message.room) {
          if (message.room.name) entry.roomName = message.room.name;
          if (message.room.owner) entry.owner = message.room.owner;
          if (Number(message.room.capacity)) entry.capacity = Number(message.room.capacity);
        }
        catalogRender();
        break;
      }

      case "cinema_occupant_join": {
        const entry = state.catalog.find(
          (item) => item.roomId === String(message.roomId || "")
        );
        const person = message.occupant;
        if (!entry || !person?.cid) break;
        if (!Array.isArray(entry.occupants)) entry.occupants = [];
        if (
          !entry.occupants.some(
            (item) => String(item.cid) === String(person.cid)
          )
        ) {
          entry.occupants.push(person);
        }
        entry.observing = true;
        entry.liveTotal = entry.occupants.length;
        catalogRender();
        break;
      }

      case "cinema_occupant_leave": {
        const entry = state.catalog.find(
          (item) => item.roomId === String(message.roomId || "")
        );
        if (!entry || !Array.isArray(entry.occupants)) break;
        entry.occupants = entry.occupants.filter(
          (item) => String(item.cid) !== String(message.cid)
        );
        entry.liveTotal = entry.occupants.length;
        catalogRender();
        break;
      }

      case "cinema_error": {
        const roomId = String(message.roomId || "");
        state.catalogWatching.delete(roomId);
        const entry = state.catalog.find((item) => item.roomId === roomId);
        if (entry) {
          entry.observing = false;
          entry.unavailable = true;
          entry.occupants = [];
          entry.liveTotal = null;
          catalogRender();
        }
        break;
      }

      case "pong":
        break;

      default:
        break;
    }
  }

  // ---------------- render: alvo ----------------

  function appendInitials(container, person) {
    const span = document.createElement("span");
    span.className = "avatar-initials";
    span.textContent = initialsOf(person);
    container.appendChild(span);
  }

  function createAvatar(person, className) {
    const wrap = document.createElement("div");
    wrap.className = className;
    const sources = avatarSources(person);
    if (!sources.length) {
      appendInitials(wrap, person);
      return wrap;
    }
    const img = document.createElement("img");
    img.alt = person?.displayName || person?.username || "avatar";
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    let index = 0;
    img.addEventListener("error", () => {
      index += 1;
      if (index < sources.length) {
        img.src = sources[index];
        return;
      }
      img.remove();
      appendInitials(wrap, person);
    });
    img.src = sources[0];
    wrap.appendChild(img);
    return wrap;
  }

  function makeBadge(text, kind) {
    const span = document.createElement("span");
    span.className = `tag ${kind}`;
    span.textContent = text;
    return span;
  }

  function renderTarget() {
    const target = state.target;
    if (!target) {
      els.targetEmpty?.classList.remove("hidden");
      els.targetContent?.classList.add("hidden");
      els.targetBadges?.replaceChildren();
      return;
    }

    els.targetEmpty?.classList.add("hidden");
    els.targetContent?.classList.remove("hidden");

    if (els.targetAvatar && els.targetAvatar.dataset.cid !== String(target.cid || "")) {
      els.targetAvatar.replaceChildren();
      const avatar = createAvatar(target, "avatar-xl");
      // createAvatar devolve a propria div; move o conteudo para o container fixo.
      while (avatar.firstChild) els.targetAvatar.appendChild(avatar.firstChild);
      els.targetAvatar.dataset.cid = String(target.cid || "");
    }
    if (els.targetName) els.targetName.textContent = target.displayName || target.username || "—";
    if (els.targetUser) els.targetUser.textContent = `@${target.username || "—"}`;
    if (els.targetCid) els.targetCid.textContent = `cid ${target.cid || "—"}`;
    if (els.targetOnline) els.targetOnline.textContent = target.online ? "online" : "offline";
    if (els.targetSince) els.targetSince.textContent = state.watchStartedAt ? `${timeOf(state.watchStartedAt)}` : "agora";

    if (els.targetBadges) {
      els.targetBadges.replaceChildren();
      els.targetBadges.appendChild(makeBadge(target.online ? "online" : "offline", target.online ? "tag-online" : "tag-offline"));
      if (target.isVip) els.targetBadges.appendChild(makeBadge("VIP", "tag-vip"));
      if (target.isAp) els.targetBadges.appendChild(makeBadge("AP", "tag-ap"));
    }

    document.title = `${target.displayName || target.username || "Nick"} — IMVU Radar`;
  }

  // ---------------- render: sala ----------------

  function setRoomEmptyDefaults() {
    if (els.roomEmptyTitle) els.roomEmptyTitle.textContent = "Nenhuma sala ainda";
    if (els.roomEmptyText) {
      els.roomEmptyText.textContent = "Quando o alvo entrar em uma sala, o nome, a privacidade e os ocupantes aparecem aqui.";
    }
  }

  function renderRoomsState() {
    if (state.room) {
      renderRoom();
      return;
    }
    if (state.passive) {
      if (els.roomEmptyTitle) els.roomEmptyTitle.textContent = "🔍 Alvo com localização oculta";
      if (els.roomEmptyText) {
        els.roomEmptyText.textContent =
          state.passiveMessage ||
          "Ativando rastreamento passivo. O Radar vai te avisar na hora em que ele se mover.";
      }
    } else if (state.status === "loading") {
      if (els.roomEmptyTitle) els.roomEmptyTitle.textContent = "Procurando sala...";
      if (els.roomEmptyText) {
        els.roomEmptyText.textContent = "Lendo listas oficiais, salas do alvo e canais do IMQ em tempo real.";
      }
    } else if (state.status === "offline") {
      if (els.roomEmptyTitle) els.roomEmptyTitle.textContent = "Fora de sala";
      if (els.roomEmptyText) {
        els.roomEmptyText.textContent = "O alvo não está em nenhuma sala agora. O radar continua ligado e avisa quando mudar.";
      }
    } else if (state.status === "error") {
      if (els.roomEmptyTitle) els.roomEmptyTitle.textContent = "Não foi possível rastrear";
      if (els.roomEmptyText) els.roomEmptyText.textContent = state.statusText || "Confira o nick e tente novamente.";
    } else {
      setRoomEmptyDefaults();
      if (els.roomEmptyText) {
        els.roomEmptyText.textContent = "Quando o alvo entrar em uma sala, o nome, a privacidade e os ocupantes aparecem aqui.";
      }
    }
  }

  const ROOM_TYPE_META = {
    PUBLIC: { label: "PÚBLICA", className: "tag-public" },
    PRIVATE: { label: "Privada", className: "tag-private" },
    MY_ROOM: { label: "My Room", className: "tag-myroom" },
    AP: { label: "AP", className: "tag-ap" },
  };

  function normalizeRooms(message) {
    const list = Array.isArray(message.rooms) ? message.rooms : [];
    if (list.length) {
      return list.map((room) => ({
        ...room,
        occupants: Array.isArray(room.occupants) ? room.occupants : [],
      }));
    }
    if (message.room) {
      return [
        {
          ...message.room,
          occupants: Array.isArray(message.occupants) ? message.occupants : [],
        },
      ];
    }
    return [];
  }

  function roomTypeOf(room) {
    const type = String(room?.type || "").toUpperCase();
    if (ROOM_TYPE_META[type]) return type;
    if (room?.is_public === true) return "PUBLIC";
    const roomId = String(room?.roomId || "");
    if (roomId.endsWith("-1")) return "MY_ROOM";
    if (room?.privacy === "private" || room?.privacyLabel === "Privada") return "PRIVATE";
    return "PUBLIC";
  }

  function roomMetaOf(room) {
    return ROOM_TYPE_META[roomTypeOf(room)] || ROOM_TYPE_META.PUBLIC;
  }

  function roomDisplayName(room) {
    if (!room) return "-";
    const roomId = String(room.roomId || "").trim();
    const rawName = String(room.name || "").trim();
    const type = roomTypeOf(room);
    const isPrivate = type === "PRIVATE" || room.privacy === "private" || room.privacyLabel === "Privada";
    const genericName =
      !rawName ||
      rawName === roomId ||
      /^Sala \d+-\d+$/.test(rawName) ||
      /^Sala privada \(ID:/i.test(rawName);
    if (!genericName) return rawName;
    if (type === "MY_ROOM") return "My Room";
    if (isPrivate) return `Sala Privada (ID: ${roomId || "?"})`;
    return roomId ? `Sala Pública (ID: ${roomId})` : "-";
  }

  function roomLogLabel(room) {
    const label = roomDisplayName(room);
    if (roomTypeOf(room) === "PRIVATE" && !/privad/i.test(label)) {
      return `${label} (privada)`;
    }
    return label;
  }

  function roomIsCached(room) {
    return Boolean(
      room &&
        (String(room.source || "").toLowerCase() === "cache" ||
          String(room.detectedBy || "").toLowerCase() === "cache")
    );
  }

  // ---------------- catalogo de ultimas salas vistas ----------------

  function catalogStoreKey(nick) {
    return `radar:lastSeen:${String(nick || "").toLowerCase()}`;
  }

  function catalogTimeOf(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    const raw = String(value || "");
    if (!raw) return 0;
    const normalized = raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`;
    const ms = Date.parse(normalized);
    return Number.isFinite(ms) ? ms : 0;
  }

  function catalogAgeLabel(value) {
    const ts = catalogTimeOf(value);
    if (!ts) return "-";
    const minutes = Math.floor(Math.max(0, Date.now() - ts) / 60_000);
    if (minutes < 1) return "agora";
    if (minutes < 60) return `há ${minutes} min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `há ${hours}h`;
    return `há ${Math.floor(hours / 24)}d`;
  }

  function catalogSave() {
    if (!state.catalogNick) return;
    const serializable = state.catalog.map(
      ({ occupants, liveTotal, observing, ...rest }) => rest
    );
    safeStorage.set(
      catalogStoreKey(state.catalogNick),
      JSON.stringify(serializable.slice(0, 30))
    );
  }

  function catalogLoad(nick) {
    state.catalogNick = String(nick || "");
    state.catalog = [];
    try {
      const parsed = JSON.parse(safeStorage.get(catalogStoreKey(nick)) || "[]");
      if (Array.isArray(parsed)) {
        state.catalog = parsed
          .filter((item) => /^\d+-\d+$/.test(String(item?.roomId || "")))
          .map((item) => ({
            roomId: String(item.roomId),
            roomName: String(item.roomName || `Sala ${item.roomId}`),
            privacy: String(item.privacy || ""),
            source: String(item.source || ""),
            owner: String(item.owner || ""),
            capacity: Number(item.capacity) || 0,
            lastSeenAt: catalogTimeOf(item.lastSeenAt),
            active: false,
            observing: false,
            occupants: [],
            liveTotal: null,
          }))
          .slice(0, 30);
      }
    } catch {
      state.catalog = [];
    }
    catalogRender();
  }

  function catalogAdd(entry) {
    if (!state.catalogNick || !entry?.roomId) return;
    const roomId = String(entry.roomId);
    if (!/^\d+-\d+$/.test(roomId)) return;
    const lastSeenAt = catalogTimeOf(entry.lastSeenAt) || Date.now();
    const existing = state.catalog.find((item) => item.roomId === roomId);
    if (existing) {
      existing.lastSeenAt = Math.max(existing.lastSeenAt || 0, lastSeenAt);
      if (entry.roomName) existing.roomName = entry.roomName;
      if (entry.privacy) existing.privacy = entry.privacy;
      if (entry.source) existing.source = entry.source;
      if (entry.owner) existing.owner = entry.owner;
      if (Number(entry.capacity)) existing.capacity = Number(entry.capacity);
      existing.active = Boolean(entry.active);
      if (Array.isArray(entry.occupants)) {
        existing.occupants = entry.occupants;
        existing.liveTotal = Number.isFinite(Number(entry.liveTotal))
          ? Number(entry.liveTotal)
          : entry.occupants.length;
      } else if (entry.liveTotal !== undefined) {
        existing.liveTotal = entry.liveTotal;
      }
    } else {
      state.catalog.push({
        roomId,
        roomName: entry.roomName || `Sala ${roomId}`,
        privacy: entry.privacy || "",
        source: entry.source || "",
        owner: entry.owner || "",
        capacity: Number(entry.capacity) || 0,
        lastSeenAt,
        active: Boolean(entry.active),
        observing: false,
        occupants: Array.isArray(entry.occupants) ? entry.occupants : [],
        liveTotal:
          entry.liveTotal !== undefined
            ? entry.liveTotal
            : Array.isArray(entry.occupants)
              ? entry.occupants.length
              : null,
      });
    }
    state.catalog.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    state.catalog = state.catalog.slice(0, 30);
    catalogSave();
    catalogRender();
  }

  function catalogRender() {
    const card = els.catalogCard;
    if (!card) return;
    const visible = Boolean(state.watching && state.currentNick);
    card.classList.toggle("hidden", !visible);
    if (!visible) return;
    const list = els.catalogList;
    if (!list) return;
    syncCatalogObservers();
    const entries = state.catalog.filter((entry) => !entry.active);
    if (els.catalogCount) els.catalogCount.textContent = String(entries.length);
    const scrollLeft = list.scrollLeft;
    list.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement("div");
      empty.className = "catalog-empty";
      empty.textContent = "Nenhuma sala anterior ainda. O radar continua procurando...";
      list.appendChild(empty);
      return;
    }
    for (const entry of entries) {
      list.appendChild(buildCatalogCard(entry));
    }
    list.scrollLeft = scrollLeft;
  }

  function buildCatalogCard(entry) {
    const roomId = String(entry.roomId);
    const isPrivate = String(entry.privacy || "").toLowerCase() === "private";
    const meta = isPrivate ? ROOM_TYPE_META.PRIVATE : ROOM_TYPE_META.PUBLIC;
    const card = document.createElement("article");
    card.className = `room-card room-card-${isPrivate ? "private" : "public"} catalog-card`;
    card.dataset.roomId = roomId;

    const head = document.createElement("div");
    head.className = "room-card-head";
    const title = document.createElement("h3");
    title.className = "font-display room-card-name";
    title.textContent = entry.roomName || `Sala ${roomId}`;
    head.append(title, makeBadge(meta.label, meta.className));

    const info = document.createElement("div");
    info.className = "mono room-card-meta";
    const occupants = Array.isArray(entry.occupants) ? entry.occupants : [];
    const live = Boolean(entry.active || entry.observing);
    const total = Number.isFinite(Number(entry.liveTotal))
      ? Number(entry.liveTotal)
      : occupants.length;
    const bits = [
      `#${roomId}`,
      isPrivate ? "Privada" : "Pública",
      entry.active ? "agora" : catalogAgeLabel(entry.lastSeenAt),
    ];
    if (entry.owner) bits.push(`dono ${entry.owner}`);
    if (entry.source === "cache") bits.push("cache");
    if (entry.unavailable) bits.push("sem acesso");
    if (live) {
      if (Number(entry.capacity) > 0) {
        bits.push(`${total} / cap. ${entry.capacity} na sala`);
      } else {
        bits.push(`${total} ${total === 1 ? "pessoa" : "pessoas"} agora`);
      }
    }
    info.textContent = bits.join(" · ");

    const actions = document.createElement("div");
    actions.className = "room-card-actions";
    const directLink = `imvu://room/${roomId}`;
    const webLink = `https://www.imvu.com/next/chat/room-${roomId}/`;
    const open = document.createElement("a");
    open.className = "btn-primary room-card-btn";
    open.href = directLink;
    open.textContent = "Abrir no IMVU";
    const web = document.createElement("a");
    web.className = "btn-ghost room-card-btn";
    web.href = webLink;
    web.target = "_blank";
    web.rel = "noopener";
    web.textContent = "Abrir na web";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "btn-ghost room-card-btn room-copy-btn";
    copy.dataset.link = directLink;
    copy.textContent = "Copiar link";
    actions.append(open, web, copy);

    const link = document.createElement("div");
    link.className = "room-card-link mono";
    link.textContent = readableLink(directLink);

    card.append(head, info, actions, link);

    if (live) {
      const roster = document.createElement("div");
      roster.className = "room-roster";
      const shown = occupants.slice(0, 12);
      for (const person of shown) {
        const chip = document.createElement("span");
        chip.className = `room-roster-chip${
          String(person.cid) === String(state.target?.cid) ? " is-target" : ""
        }`;
        chip.title = person.displayName || person.username || "";
        chip.appendChild(createAvatar(person, "room-roster-avatar"));
        const nick = document.createElement("span");
        nick.textContent = person.displayName || person.username || person.cid || "?";
        chip.appendChild(nick);
        roster.appendChild(chip);
      }
      if (!shown.length) {
        const empty = document.createElement("span");
        empty.className = "room-roster-empty";
        empty.textContent = entry.observing ? "vazia agora" : "sem ocupantes visíveis";
        roster.appendChild(empty);
      }
      card.appendChild(roster);
    }

    return card;
  }

  function syncCatalogObservers() {
    const desired = new Set();
    if (state.watching && state.currentNick) {
      state.catalog
        .filter(
          (entry) =>
            !entry.active &&
            !entry.unavailable &&
            /^\d+-\d+$/.test(String(entry.roomId))
        )
        .slice(0, 5)
        .forEach((entry) => desired.add(entry.roomId));
    }

    for (const roomId of [...state.catalogWatching]) {
      if (desired.has(roomId)) continue;
      wsSend({ type: "cinema_leave", roomId });
      state.catalogWatching.delete(roomId);
      const entry = state.catalog.find((item) => item.roomId === roomId);
      if (entry) {
        entry.observing = false;
        if (!entry.active) {
          entry.occupants = [];
          entry.liveTotal = null;
        }
      }
    }

    for (const roomId of desired) {
      if (state.catalogWatching.has(roomId)) continue;
      if (!wsSend({ type: "cinema_join", roomId })) continue;
      state.catalogWatching.add(roomId);
      const entry = state.catalog.find((item) => item.roomId === roomId);
      if (entry) entry.observing = true;
    }
  }

  function stopCatalogObservers() {
    for (const roomId of [...state.catalogWatching]) {
      wsSend({ type: "cinema_leave", roomId });
      state.catalogWatching.delete(roomId);
    }
    for (const entry of state.catalog) {
      entry.observing = false;
      entry.occupants = [];
      entry.liveTotal = null;
    }
  }

  function catalogFetch(nick) {
    if (!nick) return;
    fetch(`${HTTP_BASE}/api/radar/history/${encodeURIComponent(nick)}?hours=48&limit=30`, {
      cache: "no-store",
    })
      .then((response) => response.json())
      .then((json) => {
        if (!json?.ok || !Array.isArray(json.entries)) return;
        if (state.catalogNick !== nick) return;
        for (const entry of json.entries) {
          catalogAdd({
            roomId: entry.roomId,
            roomName: entry.roomName,
            privacy: entry.privacy,
            lastSeenAt: entry.lastSeenAt,
            source: "history",
            active: false,
          });
        }
      })
      .catch(() => {});
  }

  function catalogReset() {
    stopCatalogObservers();
    if (state.catalogNick && state.catalog.length) {
      state.catalog.forEach((item) => {
        item.active = false;
      });
      catalogSave();
    }
    state.catalogNick = "";
    state.catalog = [];
    catalogRender();
  }

  function isPublicRoom(room) {
    return Boolean(room) && (room.is_public === true || roomTypeOf(room) === "PUBLIC");
  }

  function publicRoomStatusText(room) {
    const count = Math.max(
      Number(room?.occupancy) || 0,
      Number(room?.total) || 0,
      Array.isArray(room?.occupants) ? room.occupants.length : 0
    );
    return `O alvo está na Sala Pública ${roomDisplayName(room)}, com ${count} ${
      count === 1 ? "pessoa" : "pessoas"
    }`;
  }

  function renderRoomsGrid() {
    if (!els.roomsList) return;
    els.roomsList.replaceChildren();
    const rooms = state.rooms || [];
    const targetCid = state.target?.cid;

    for (const room of rooms) {
      const type = roomTypeOf(room);
      const meta = roomMetaOf(room);
      const roomId = String(room.roomId || "").trim();
      const isPrimary = state.room?.roomId === roomId;
      const directLink =
        String(room.directLink || "").trim() || (roomId ? `imvu://room/${roomId}` : "");
      const webLink =
        String(room.webLink || "").trim() ||
        (roomId ? `https://www.imvu.com/next/chat/room-${roomId}/` : "");

      const card = document.createElement("div");
      card.className = `room-card room-card-${type.toLowerCase()}${isPrimary ? " is-primary" : ""}`;
      card.dataset.roomId = roomId;

      const head = document.createElement("div");
      head.className = "room-card-head";
      const title = document.createElement("h3");
      title.className = "font-display room-card-name";
      title.textContent = roomDisplayName(room);
      head.append(title, makeBadge(meta.label, meta.className));

      const info = document.createElement("div");
      info.className = "mono room-card-meta";
      const bits = [];
      if (roomId) bits.push(`#${roomId}`);
      if (room.owner) bits.push(`dono ${room.owner}`);
      const people = Array.isArray(room.occupants) ? room.occupants : [];
      const occupancy = Math.max(Number(room.occupancy) || 0, people.length);
      const capacity = Number(room.capacity) > 0 ? ` / cap. ${room.capacity}` : "";
      bits.push(`${occupancy}${capacity} na sala`);
      info.textContent = bits.join(" · ");

      const actions = document.createElement("div");
      actions.className = "room-card-actions";
      if (directLink) {
        const open = document.createElement("a");
        open.className = "btn-primary room-card-btn";
        open.href = directLink;
        open.textContent = "Abrir no IMVU";
        actions.appendChild(open);
      }
      if (webLink) {
        const web = document.createElement("a");
        web.className = "btn-ghost room-card-btn";
        web.href = webLink;
        web.target = "_blank";
        web.rel = "noopener";
        web.textContent = "Abrir na web";
        actions.appendChild(web);
      }
      const link = directLink || webLink;
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "btn-ghost room-card-btn room-copy-btn";
      copy.dataset.link = link;
      copy.disabled = !link;
      copy.textContent = "Copiar link";
      actions.appendChild(copy);

      const direct = document.createElement("div");
      direct.className = "room-card-link mono";
      direct.textContent = link ? readableLink(link) : "—";

      const roster = document.createElement("div");
      roster.className = "room-roster";
      const sorted = [...people]
        .sort((a, b) => {
          if (a.cid === targetCid) return -1;
          if (b.cid === targetCid) return 1;
          return String(a.displayName || a.username || "").localeCompare(
            String(b.displayName || b.username || ""),
            "pt-BR"
          );
        })
        .slice(0, 50);
      for (const person of sorted) {
        const chip = document.createElement("span");
        chip.className = `room-roster-chip${person.cid === targetCid ? " is-target" : ""}`;
        chip.title = person.displayName || person.username || "";
        chip.appendChild(createAvatar(person, "room-roster-avatar"));
        const nick = document.createElement("span");
        nick.textContent = person.displayName || person.username || person.cid || "?";
        chip.appendChild(nick);
        roster.appendChild(chip);
      }
      if (!sorted.length) {
        const empty = document.createElement("span");
        empty.className = "room-roster-empty";
        empty.textContent = "ninguém visível";
        roster.appendChild(empty);
      } else if (people.length > sorted.length) {
        const more = document.createElement("span");
        more.className = "room-roster-more";
        more.textContent = `+${people.length - sorted.length}`;
        roster.appendChild(more);
      }

      card.append(head, info, actions, direct, roster);
      els.roomsList.appendChild(card);
    }
  }

  function renderRoom() {
    const rooms = state.rooms || [];
    const room = state.room || rooms[0] || null;

    if (!rooms.length) {
      els.roomEmpty?.classList.remove("hidden");
      els.roomContent?.classList.add("hidden");
      if (els.roomBackdrop) {
        els.roomBackdrop.style.backgroundImage = "";
        els.roomBackdrop.style.opacity = "0";
      }
      els.roomCountBadge?.classList.add("hidden");
      if (els.roomsList) els.roomsList.replaceChildren();
      renderRoomsState();
      return;
    }

    els.roomEmpty?.classList.add("hidden");
    els.roomContent?.classList.remove("hidden");
    renderRoomsGrid();

    if (els.roomCountBadge) {
      els.roomCountBadge.textContent = String(rooms.length);
      els.roomCountBadge.classList.toggle("hidden", rooms.length < 2);
    }

    const backdrop = proxiedImage(room?.cover || room?.render || "");
    if (els.roomBackdrop) {
      if (backdrop) {
        els.roomBackdrop.style.backgroundImage = `url(${JSON.stringify(backdrop)})`;
        els.roomBackdrop.style.opacity = "0.14";
      } else {
        els.roomBackdrop.style.backgroundImage = "";
        els.roomBackdrop.style.opacity = "0";
      }
    }

    if (state.target) {
      const targetName = state.target.displayName || state.target.username || "Nick";
      document.title =
        rooms.length > 1
          ? `${targetName} em ${rooms.length} salas — IMVU Radar`
          : `${targetName} em ${roomDisplayName(room)} — IMVU Radar`;
    }
  }

  function renderOccupants() {
    if (!els.occupants) return;
    els.occupants.replaceChildren();

    const total = state.occupants.length;
    if (els.occupantCount) els.occupantCount.textContent = String(total);
    if (els.occupantHint) {
      els.occupantHint.textContent = state.room
        ? "atualiza sozinho via IMQ"
        : "os avatares aparecem aqui em tempo real";
    }

    if (!total) {
      const empty = document.createElement("div");
      empty.className =
        "col-span-full rounded-xl border border-dashed border-white/10 px-4 py-8 text-center text-xs text-slate-500";
      empty.textContent = state.room ? "Ninguém visível na sala." : "Ninguém para mostrar ainda.";
      els.occupants.appendChild(empty);
      return;
    }

    const targetCid = state.target?.cid;
    const sorted = [...state.occupants].sort((a, b) => {
      if (a.cid === targetCid) return -1;
      if (b.cid === targetCid) return 1;
      return String(a.displayName || a.username || "").localeCompare(String(b.displayName || b.username || ""), "pt-BR");
    });

    for (const person of sorted) {
      const card = document.createElement("div");
      card.className = `occupant-card${person.cid === targetCid ? " is-target" : ""}`;
      card.title = "Clique para ver o perfil";
      card.dataset.cid = person.cid || "";

      const avatar = createAvatar(person, "occupant-avatar");
      card.appendChild(avatar);

      const body = document.createElement("div");
      body.className = "min-w-0 flex-1";
      const name = document.createElement("div");
      name.className = "occupant-name";
      name.textContent = person.displayName || person.username || person.nick || "—";
      const user = document.createElement("div");
      user.className = "occupant-user";
      user.textContent = `@${person.username || person.nick || "—"}`;
      body.append(name, user);
      card.appendChild(body);

      if (person.isVip) {
        const vip = document.createElement("span");
        vip.className = "vip-badge";
        vip.textContent = "VIP";
        card.appendChild(vip);
      }

      card.addEventListener("click", () => openProfile(person));

      els.occupants.appendChild(card);
    }
  }

  // ---------------- status / toasts ----------------

  function setStatus(kind, message) {
    state.status = kind;
    state.statusText = message || state.statusText;
    const map = {
      idle: "room-status status-idle",
      loading: "room-status status-loading",
      online: "room-status status-online",
      offline: "room-status status-offline",
      hidden: "room-status status-hidden",
      error: "room-status status-error",
    };
    setClass(els.roomStatus, map[kind] || map.idle);
    if (els.roomStatusText) els.roomStatusText.textContent = message || "Aguardando";
  }

  function dismissToast(element) {
    if (!element || element.classList.contains("is-leaving")) return;
    element.classList.add("is-leaving");
    setTimeout(() => element.remove(), 240);
  }

  function toast(title, { kind = "info", detail = "", timeout = 5000 } = {}) {
    if (!els.toasts) return;
    while (els.toasts.children.length >= 4) {
      els.toasts.firstElementChild?.remove();
    }

    const icons = { success: "+", danger: "âˆ’", warn: "!", info: "i" };
    const element = document.createElement("div");
    element.className = `toast toast-${kind}`;

    const icon = document.createElement("div");
    icon.className = "toast-icon";
    icon.textContent = icons[kind] || "i";

    const body = document.createElement("div");
    body.className = "toast-body";
    const titleEl = document.createElement("div");
    titleEl.className = "toast-title";
    titleEl.textContent = title;
    body.appendChild(titleEl);
    if (detail) {
      const detailEl = document.createElement("div");
      detailEl.className = "toast-detail";
      detailEl.textContent = detail;
      body.appendChild(detailEl);
    }

    const close = document.createElement("button");
    close.className = "toast-close";
    close.type = "button";
    close.setAttribute("aria-label", "Fechar");
    close.textContent = "×";
    close.addEventListener("click", () => dismissToast(element));

    element.append(icon, body, close);
    els.toasts.appendChild(element);

    let timer = setTimeout(() => dismissToast(element), timeout);
    element.addEventListener("mouseenter", () => clearTimeout(timer));
    element.addEventListener("mouseleave", () => {
      timer = setTimeout(() => dismissToast(element), 2_500);
    });
  }

  async function copyText(text, successMessage = "Copiado") {
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const area = document.createElement("textarea");
        area.value = text;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      toast(successMessage, { kind: "info", detail: text, timeout: 2500 });
    } catch {
      toast("Não foi possível copiar", { kind: "warn", detail: text, timeout: 3000 });
    }
  }

  // ---------------- estados da UI ----------------

  function resetToIdle() {
    state.target = null;
    state.room = null;
    state.rooms = [];
    state.occupants = [];
    state.passive = false;
    state.passiveMessage = "";
    state.status = "idle";
    state.statusText = "Aguardando";
    state.watchStartedAt = 0;
    els.stopBtn?.classList.add("hidden");
    if (els.targetBadges) els.targetBadges.replaceChildren();
    els.targetEmpty?.classList.remove("hidden");
    els.targetContent?.classList.add("hidden");
    if (els.targetEmptyTitle) els.targetEmptyTitle.textContent = "Nenhum nick ainda";
    if (els.targetEmptyText) {
      els.targetEmptyText.textContent = "Digite um nick acima e clique em Vigiar para começar a monitorar.";
    }
    if (els.targetEmptyAvatar) els.targetEmptyAvatar.textContent = "?";
    renderRoom();
    renderOccupants();
    setStatus("idle", "Aguardando");
    document.title = "IMVU Radar — presença em tempo real";
    catalogReset();
    alertsRender();
  }

  function resetForWatch(nick) {
    state.target = null;
    state.room = null;
    state.rooms = [];
    state.occupants = [];
    state.passive = false;
    state.passiveMessage = "";
    state.status = "loading";
    state.statusText = "Conectando...";
    state.watchStartedAt = Date.now();
    els.stopBtn?.classList.remove("hidden");
    els.targetEmpty?.classList.remove("hidden");
    els.targetContent?.classList.add("hidden");
    if (els.targetEmptyAvatar) els.targetEmptyAvatar.textContent = initialsOf({ username: nick });
    if (els.targetEmptyTitle) els.targetEmptyTitle.textContent = `Buscando ${nick}...`;
    if (els.targetEmptyText) els.targetEmptyText.textContent = "Resolvendo o nick e abrindo o canal do IMQ.";
    renderRoom();
    renderOccupants();
    setStatus("loading", "Conectando...");
    if (els.watchBtn) {
      els.watchBtn.disabled = true;
      els.watchBtn.textContent = "Buscando...";
    }
    catalogLoad(nick);
    catalogFetch(nick);
    alertsRender();
  }

  // ---------------- eventos ----------------

  els.watchForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    const nick = String(els.nickInput?.value || "")
      .replace(/^@+/, "")
      .trim()
      .slice(0, 64);

    if (!nick) {
      els.watchForm.querySelector(".search-box")?.classList.add("shake");
      setTimeout(() => document.querySelector(".search-box")?.classList.remove("shake"), 420);
      toast("Digite um nick", { kind: "warn", detail: "O nick é obrigatório para iniciar o rastreio." });
      els.nickInput?.focus();
      return;
    }

    state.currentNick = nick;
    state.passive = false;
    state.passiveMessage = "";
    state.watching = true;
    alerts.ctaDismissedNick = "";
    safeStorage.set("radar:nick", nick);
    resetForWatch(nick);

    if (!wsSend({ type: "watch", nick })) {
      connect();
    }
  });

  els.stopBtn?.addEventListener("click", () => {
    state.watching = false;
    state.currentNick = "";
    state.passive = false;
    state.passiveMessage = "";
    wsSend({ type: "stop" });
    resetToIdle();
    toast("Monitoramento parado", {
      kind: "info",
      detail: alerts.enabled
        ? "Os alertas continuam ativos no painel."
        : "O radar não está mais vigiando esse nick.",
    });
  });

  els.roomsList?.addEventListener("click", (event) => {
    const button = event.target.closest(".room-copy-btn");
    if (!button) return;
    copyText(button.dataset.link || "", "Link copiado");
  });
  els.catalogList?.addEventListener("click", (event) => {
    const button = event.target.closest(".room-copy-btn");
    if (!button) return;
    copyText(button.dataset.link || "", "Link copiado");
  });

  els.alertsBtn?.addEventListener("click", alertsOpen);
  els.closeAlertsBtn?.addEventListener("click", alertsClose);
  els.alertsOverlay?.addEventListener("click", alertsClose);
  els.profileCloseBtn?.addEventListener("click", closeProfileModal);
  els.profileOverlay?.addEventListener("click", closeProfileModal);
  els.profileCopyBtn?.addEventListener("click", () => {
    copyText(els.profileCopyBtn.dataset.link || "", "Link do perfil copiado");
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (profileModal.open) {
      closeProfileModal();
      return;
    }
    alertsClose();
  });
  els.enableAlertsBtn?.addEventListener("click", enableAlerts);
  els.alertCtaBtn?.addEventListener("click", enableAlerts);
  els.alertCtaClose?.addEventListener("click", () => {
    alerts.ctaDismissedNick = state.currentNick;
    alertsRender();
  });
  els.clearAlertsLogBtn?.addEventListener("click", () => {
    alerts.log = [];
    safeStorage.set("radar:alertLog", "[]");
    alertLogRender();
  });
  els.disableAlertsBtn?.addEventListener("click", () => disableAlerts());
  els.testAlertBtn?.addEventListener("click", testAlerts);
  els.alertOccupants?.addEventListener("change", () => {
    alerts.settings.occupants = Boolean(els.alertOccupants.checked);
    alertsSaveSettings();
    alertsRender();
    if (alerts.enabled && alerts.mode === "push" && alerts.subscription?.endpoint && state.currentNick) {
      sendAlertStart(state.currentNick).catch(() => {});
    }
  });

  // ---------------- extrator de look ----------------

  const lookState = { busy: false, avatarTry: 0, avatarSources: [] };

  function setLookError(message) {
    if (!els.lookError) return;
    if (!message) {
      els.lookError.textContent = "";
      els.lookError.classList.add("hidden");
      return;
    }
    els.lookError.textContent = message;
    els.lookError.classList.remove("hidden");
  }

  function setLookBusy(busy) {
    lookState.busy = busy;
    if (els.lookBtn) {
      els.lookBtn.disabled = busy;
      els.lookBtn.textContent = busy ? "Extraindo..." : "Extrair Look";
    }
    els.lookStatus?.classList.toggle("hidden", !busy);
    if (busy) {
      setLookError("");
      els.lookResult?.classList.add("hidden");
    }
  }

  function lookImageSources(avatar, data) {
    const raw = [
      ...(Array.isArray(avatar?.image_urls) ? avatar.image_urls : []),
      avatar?.image_url,
      data?.avatar_image,
      data?.avatar_portrait,
    ];
    // thumbnail_url (foto de capa) fica de fora de proposito.
    return [...new Set(raw.map((src) => proxiedImage(src)).filter(Boolean))];
  }

  function createLookImage(sources, alt, className, fallbackText = "?") {
    const wrap = document.createElement("div");
    wrap.className = className;
    const fallback = document.createElement("span");
    fallback.className = "look-avatar-fallback";
    fallback.textContent = fallbackText;
    wrap.appendChild(fallback);

    const list = [...new Set((sources || []).filter(Boolean))];
    if (!list.length) return wrap;

    const img = document.createElement("img");
    img.alt = alt || "Avatar";
    img.loading = "eager";
    img.referrerPolicy = "no-referrer";
    let index = 0;
    img.addEventListener("load", () => wrap.classList.add("has-image"));
    img.addEventListener("error", () => {
      index += 1;
      if (index < list.length) {
        img.src = list[index];
        return;
      }
      img.remove();
      wrap.classList.remove("has-image");
    });
    img.src = list[0];
    wrap.appendChild(img);
    return wrap;
  }

  function buildLookItems(items, emptyText = "Nenhuma peça encontrada para este look.") {
    const grid = document.createElement("div");
    grid.className = "look-grid";
    const list = Array.isArray(items) ? items : [];
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "look-grid-empty";
      empty.textContent = emptyText;
      grid.appendChild(empty);
      return grid;
    }

    for (const item of list) {
      const card = document.createElement("article");
      card.className = "look-item";

      const media = document.createElement("div");
      media.className = "look-item-media";
      if (item.image) {
        const img = document.createElement("img");
        img.loading = "lazy";
        img.referrerPolicy = "no-referrer";
        img.alt = item.name || "Produto";
        img.src = proxiedImage(item.image);
        img.addEventListener(
          "error",
          () => {
            img.remove();
            const placeholder = document.createElement("span");
            placeholder.textContent = "?";
            media.appendChild(placeholder);
          },
          { once: true }
        );
        media.appendChild(img);
      } else {
        const placeholder = document.createElement("span");
        placeholder.textContent = "?";
        media.appendChild(placeholder);
      }

      const name = document.createElement("h3");
      name.className = "look-item-name";
      name.textContent = item.name || "Produto";
      name.title = item.name || "";

      const price = document.createElement("div");
      price.className = "look-item-price";
      const value = Number(item.price) || 0;
      price.textContent = value > 0 ? `💰 ${value.toLocaleString("pt-BR")} créditos` : "Grátis";

      const link = document.createElement("a");
      link.className = "btn-ghost look-item-link";
      const shopUrl = String(item.shop_url || "");
      link.href = /^https?:\/\//i.test(shopUrl)
        ? shopUrl
        : `https://www.imvu.com/shop/product.php?products_id=${encodeURIComponent(item.id || "")}`;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "🛒 Ver na Loja";

      card.append(media, name, price, link);
      grid.appendChild(card);
    }
    return grid;
  }

  function buildLookDetail(avatar, data) {
    const fragment = document.createDocumentFragment();
    const summary = document.createElement("div");
    summary.className = "look-summary";
    summary.appendChild(
      createLookImage(
        lookImageSources(avatar, data),
        avatar?.name || data.nick,
        "look-avatar-wrap",
        initialsOf({ username: data.nick || "?" })
      )
    );

    const info = document.createElement("div");
    info.className = "look-summary-info";
    const eyebrow = document.createElement("div");
    eyebrow.className = "eyebrow-sm";
    eyebrow.textContent = avatar?.current
      ? "Look atual"
      : avatar?.source === "history"
        ? "Look capturado"
        : avatar?.source === "scrape"
          ? "Look público"
          : "Avatar salvo";
    const title = document.createElement("h2");
    title.className = "font-display";
    title.textContent = avatar?.name || data.display_name || data.nick || "—";
    const cid = document.createElement("p");
    cid.className = "mono";
    cid.textContent = `cid ${data.cid || "—"}`;
    const total = document.createElement("div");
    total.className = "look-total";
    const totalValue = Number(avatar?.total_credits ?? data.total_credits) || 0;
    const itemCount = Array.isArray(avatar?.items) ? avatar.items.length : 0;
    const itemsAvailable = avatar?.items_available !== false && itemCount > 0;
    total.textContent = itemsAvailable
      ? `💰 Valor Total: ${totalValue.toLocaleString("pt-BR")} créditos`
      : "Itens indisponíveis";
    const count = document.createElement("div");
    count.className = "look-count";
    count.textContent = itemsAvailable
      ? `${itemCount === 1 ? "1 item" : `${itemCount} itens`} · avatar completo`
      : "Itens não capturados";
    const warning = document.createElement("p");
    warning.className = "look-warning";
    warning.textContent =
      "⚠️ O valor pode variar se o item estiver em promoção ou se a conta for VIP (que tem desconto).";

    info.append(eyebrow, title, cid, total, count, warning);
    summary.appendChild(info);
    fragment.appendChild(summary);

    const head = document.createElement("div");
    head.className = "look-items-head";
    const headLabel = document.createElement("div");
    headLabel.className = "eyebrow-sm";
    headLabel.textContent = "Peças do look";
    const pill = document.createElement("span");
    pill.className = "count-pill";
    pill.textContent = String(itemCount);
    head.append(headLabel, pill);
    fragment.appendChild(head);
    fragment.appendChild(
      buildLookItems(
        avatar?.items,
        avatar?.source === "scrape" && !itemsAvailable
          ? "Itens não capturados para este look público."
          : undefined
      )
    );
    return fragment;
  }

  function openLookModal(avatar, data) {
    if (!els.lookModal || !els.lookModalBody) return;
    els.lookModalBody.replaceChildren(buildLookDetail(avatar, data));
    els.lookModal.classList.remove("hidden");
    els.lookModal.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
  }

  function closeLookModal() {
    els.lookModal?.classList.add("hidden");
    els.lookModal?.setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
  }

  function renderLook(data) {
    const fallbackAvatar = {
      id: "current",
      name: "Look atual",
      image_url: data.avatar_image || "",
      image_urls: [data.avatar_image, data.avatar_portrait].filter(Boolean),
      total_credits: data.total_credits || 0,
      item_count: data.item_count || 0,
      items: Array.isArray(data.items) ? data.items : [],
      current: true,
      source: "current",
      items_available: true,
    };
    const avatars =
      Array.isArray(data.avatars) && data.avatars.length ? data.avatars : [fallbackAvatar];

    els.lookResult?.classList.remove("hidden");
    const outfitsStatus = Number(data.outfits_status) || 0;
    const outfitsBlocked = outfitsStatus === 401 || outfitsStatus === 403;
    const showPrivacyNote =
      Boolean(data.history_used) || Number(data.scraped_count) > 0 || outfitsBlocked;
    if (els.lookPrivacyNote) {
      els.lookPrivacyNote.classList.toggle("hidden", !showPrivacyNote);
      if (showPrivacyNote) {
        els.lookPrivacyNote.textContent = outfitsBlocked
          ? "⚠️ O dono desativou a visibilidade dos outfits salvos (privacidade do IMVU). Exibindo o look atual e os looks capturados publicamente."
          : "⚠️ Looks salvos podem estar incompletos devido à privacidade do IMVU. Mostrando looks capturados publicamente.";
      }
    }

    if (avatars.length === 1) {
      els.lookGallery?.classList.add("hidden");
      if (els.lookGallery) els.lookGallery.replaceChildren();
      els.lookSingle?.classList.remove("hidden");
      els.lookSingle?.replaceChildren(buildLookDetail(avatars[0], data));
      return;
    }

    els.lookSingle?.classList.add("hidden");
    if (els.lookSingle) els.lookSingle.replaceChildren();
    els.lookGallery?.classList.remove("hidden");
    if (!els.lookGallery) return;
    els.lookGallery.replaceChildren();

    const head = document.createElement("div");
    head.className = "look-gallery-head";
    const headLabel = document.createElement("div");
    headLabel.className = "eyebrow-sm";
    headLabel.textContent = "Avatares encontrados";
    const pill = document.createElement("span");
    pill.className = "count-pill";
    pill.textContent = String(avatars.length);
    head.append(headLabel, pill);
    els.lookGallery.appendChild(head);

    for (const avatar of avatars) {
      const card = document.createElement("article");
      card.className = "look-avatar-card";

      card.appendChild(
        createLookImage(
          lookImageSources(avatar, data),
          avatar.name || data.nick,
          "look-avatar-card-media",
          initialsOf({ username: data.nick || "?" })
        )
      );

      const body = document.createElement("div");
      body.className = "look-avatar-card-body";
      const badge = document.createElement("span");
      badge.className = "look-avatar-card-badge";
      badge.textContent = avatar.current
        ? "Atual"
        : avatar.source === "history"
          ? "Histórico"
          : avatar.source === "scrape"
            ? "Público"
            : "Salvo";
      const name = document.createElement("h3");
      name.className = "look-avatar-card-name";
      name.textContent = avatar.name || "Look";
      const total = document.createElement("div");
      total.className = "look-avatar-card-total";
      const totalValue = Number(avatar.total_credits) || 0;
      const itemCount = Array.isArray(avatar.items) ? avatar.items.length : 0;
      const itemsAvailable = avatar.items_available !== false && itemCount > 0;
      total.textContent = itemsAvailable
        ? `💰 ${totalValue.toLocaleString("pt-BR")} créditos`
        : "Itens indisponíveis";
      const count = document.createElement("div");
      count.className = "look-avatar-card-count";
      count.textContent =
        avatar.source === "scrape" && !itemsAvailable
          ? "Itens não capturados"
          : itemCount === 1
            ? "1 item"
            : `${itemCount} itens`;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn-primary look-avatar-card-btn";
      button.textContent = "Ver Detalhes";
      button.addEventListener("click", () => openLookModal(avatar, data));

      body.append(badge, name, total, count, button);
      card.appendChild(body);
      els.lookGallery.appendChild(card);
    }
  }

  async function extractLook(event) {
    event?.preventDefault?.();
    if (lookState.busy) return;
    const nick = String(els.lookInput?.value || "")
      .replace(/^@+/, "")
      .trim()
      .slice(0, 64);
    if (!nick) {
      setLookError("Digite um nick para extrair o look.");
      els.lookInput?.focus();
      return;
    }

    safeStorage.set("look:nick", nick);
    setLookBusy(true);
    try {
      const response = await fetch(`${HTTP_BASE}/api/look/${encodeURIComponent(nick)}`, {
        cache: "no-store",
      });
      const json = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(
          json?.error ||
            (response.status === 404
              ? "Nick não encontrado."
              : "Não foi possível extrair o look agora.")
        );
      }
      renderLook(json);
      document.title = `Look de ${json.display_name || json.nick || nick} — IMVU Radar`;
      els.lookResult?.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      setLookError(error?.message || "Falha ao extrair o look. Tente novamente.");
    } finally {
      setLookBusy(false);
    }
  }

  els.lookForm?.addEventListener("submit", extractLook);
  els.lookModalClose?.addEventListener("click", closeLookModal);
  els.lookModal?.addEventListener("click", (event) => {
    if (event.target === els.lookModal) closeLookModal();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && els.lookModal && !els.lookModal.classList.contains("hidden")) {
      closeLookModal();
    }
  });
  const savedLookNick = safeStorage.get("look:nick");
  if (savedLookNick && els.lookInput && !els.lookInput.value) {
    els.lookInput.value = savedLookNick;
  }

  // ---------------- presente de Natal ----------------

  const natalState = {
    busy: false,
    wishlist: null,
    wishlistNick: "",
    selected: "",
    lookupId: 0,
    lookupTimer: null,
  };

  function getNatalFingerprint() {
    try {
      const nav = window.navigator || {};
      const scr = window.screen || {};
      const parts = [
        nav.userAgent || "",
        nav.language || "",
        Array.isArray(nav.languages) ? nav.languages.join(",") : "",
        scr.width || 0,
        scr.height || 0,
        scr.colorDepth || 0,
        nav.hardwareConcurrency || 0,
        nav.deviceMemory || 0,
        nav.platform || "",
        Intl?.DateTimeFormat?.()?.resolvedOptions?.().timeZone || "",
      ];
      const text = parts.join("|");
      let hash = 2166136261;
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
      }
      return `fp_${(hash >>> 0).toString(16)}`;
    } catch {
      return "";
    }
  }

  function setNatalLoading(text) {
    if (!els.natalStatus) return;
    els.natalStatus.classList.toggle("hidden", !text);
    if (els.natalStatusText) {
      els.natalStatusText.textContent = text || "Enviando seu presente...";
    }
  }

  function updateNatalButton() {
    if (!els.natalBtn) return;
    els.natalBtn.disabled = natalState.busy || !natalState.selected;
    els.natalBtn.textContent = natalState.busy
      ? "Enviando..."
      : natalState.selected
        ? "Enviar presente"
        : "Escolha um presente";
  }

  function setNatalBusy(busy) {
    natalState.busy = Boolean(busy);
    updateNatalButton();
    setNatalLoading(natalState.busy ? "Enviando seu presente..." : "");
  }

  function setNatalError(message) {
    if (!els.natalError) return;
    els.natalError.textContent = message || "";
    els.natalError.classList.toggle("hidden", !message);
    els.natalSuccess?.classList.add("hidden");
  }

  function setNatalSuccess(message, transactionId) {
    if (!els.natalSuccess) return;
    if (els.natalSuccessText) {
      els.natalSuccessText.textContent = message || "Presente enviado!";
    }
    if (els.natalSuccessCode) {
      els.natalSuccessCode.textContent = transactionId
        ? `Código do envio: ${transactionId}`
        : "";
    }
    els.natalSuccess.classList.remove("hidden");
    els.natalError?.classList.add("hidden");
  }

  function natalErrorMessage(code, fallback) {
    switch (String(code || "")) {
      case "already_claimed":
        return "Você já resgatou nas últimas 24 horas. Volte amanhã.";
      case "no_balance":
        return "O presente está temporariamente indisponível: o bot ainda não tem saldo. Tente novamente mais tarde.";
      case "not_found":
        return "Nick não encontrado no IMVU. Confira o nick e tente de novo.";
      case "lookup_failed":
      case "wallet_unavailable":
      case "wishlist_unavailable":
        return "Não consegui consultar a wishlist agora. Tente novamente em instantes.";
      case "persistence_unavailable":
        return "Não consegui salvar o controle do presente agora. Tente novamente em instantes.";
      case "rate_limited":
      case "busy":
        return "Calma! Aguarde alguns segundos e tente de novo.";
      case "budget":
        return "O limite de presentes de hoje foi atingido. Volte amanhã.";
      case "two_factor":
        return "O envio está bloqueado por 2FA no bot. O dono precisa ajustar.";
      case "wishlist_empty":
        return "Essa conta não tem nenhum presente de até 600 créditos na wishlist. Adicione um item elegível e tente de novo.";
      case "product_not_allowed":
        return "Esse presente não está na wishlist ou passa do limite de 600 créditos. Escolha outro item.";
      case "gift_unavailable":
        return "O IMVU não liberou esse presente agora. Tente outro item da wishlist ou volte mais tarde.";
      case "gift_invalid":
        return "Esse item da wishlist não pode ser enviado agora. Tente outro presente.";
      case "gift_failed":
        return "O IMVU recusou o envio do presente agora. Tente outro item ou volte mais tarde.";
      case "email_verification":
        return "O destinatário precisa verificar o e-mail no IMVU antes de receber créditos. Peça para ele confirmar o e-mail e tente de novo.";
      case "recipient_unavailable":
        return "O IMVU não está liberando o recebimento para essa conta agora. Não é o nosso site; tente mais tarde ou use outro nick.";
      case "limit":
        return "O IMVU limitou a transferência agora. Tente novamente mais tarde.";
      case "auth_failed":
        return "O IMVU recusou as credenciais do bot. O dono precisa conferir a senha.";
      case "disabled":
        return "O presente está desativado no momento.";
      case "transfer_failed":
        return "Não consegui enviar o presente agora. Tente novamente mais tarde.";
      case "unknown":
        return "Não consegui confirmar o envio. Se o presente não aparecer, fale com o dono e informe o código.";
      default:
        return fallback || "Não consegui enviar o presente agora. Tente novamente.";
    }
  }

  function selectNatalProduct(productId) {
    const id = String(productId || "");
    if (!id) return;
    natalState.selected = id;
    els.natalWishlist
      ?.querySelectorAll(".christmas-wish-item")
      .forEach((item) => {
        const active = item.dataset.productId === id;
        item.classList.toggle("is-selected", active);
        item.setAttribute("aria-pressed", active ? "true" : "false");
      });
    setNatalError("");
    updateNatalButton();
  }

  function renderNatalWishlist(data) {
    const items = Array.isArray(data?.items) ? data.items : [];
    const username = String(data?.displayName || data?.username || "").trim();
    const maxCredits = Number(data?.maxCredits) || 600;

    els.natalWishlistWrap?.classList.remove("hidden");
    if (els.natalWishlistTitle) {
      els.natalWishlistTitle.textContent = username
        ? `Wishlist de ${username}`
        : "Wishlist";
    }
    if (els.natalWishlistMeta) {
      els.natalWishlistMeta.textContent = items.length
        ? `${items.length} ${items.length === 1 ? "item" : "itens"} de até ${maxCredits} créditos. Escolha 1.`
        : `Nenhum item de até ${maxCredits} créditos na wishlist.`;
    }

    if (els.natalWishlist) els.natalWishlist.textContent = "";
    natalState.selected = "";

    if (!items.length) {
      setNatalError(
        `Essa conta não tem nenhum presente de até ${maxCredits} créditos na wishlist. Não dá para enviar.`
      );
      updateNatalButton();
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of items) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "christmas-wish-item";
      button.dataset.productId = String(item.id || "");
      button.setAttribute("role", "listitem");
      button.setAttribute("aria-pressed", "false");
      button.title = `${item.name || "Presente"} — ${item.price} créditos`;

      const image = document.createElement("img");
      image.className = "christmas-wish-image";
      image.alt = item.name || "Presente da wishlist";
      image.loading = "lazy";
      image.referrerPolicy = "no-referrer";
      if (item.image) {
        image.src = item.image;
      } else {
        image.classList.add("is-broken");
      }
      image.addEventListener("error", () => image.classList.add("is-broken"));

      const copy = document.createElement("span");
      copy.className = "christmas-wish-copy";

      const name = document.createElement("strong");
      name.className = "christmas-wish-name";
      name.textContent = item.name || "Presente";

      const price = document.createElement("span");
      price.className = "christmas-wish-price";
      price.textContent = `${item.price} créditos`;

      copy.append(name, price);
      button.append(image, copy);
      button.addEventListener("click", () => selectNatalProduct(item.id));
      fragment.append(button);
    }

    els.natalWishlist?.append(fragment);
    setNatalError("");
    selectNatalProduct(items[0].id);
  }

  async function loadNatalWishlist(nick, { force = false } = {}) {
    const cleanNick = String(nick || "")
      .replace(/^@+/, "")
      .trim()
      .slice(0, 64);
    if (!cleanNick) {
      els.natalWishlistWrap?.classList.add("hidden");
      natalState.wishlist = null;
      natalState.wishlistNick = "";
      natalState.selected = "";
      updateNatalButton();
      return;
    }
    if (
      !force &&
      natalState.wishlist &&
      natalState.wishlistNick === cleanNick
    ) {
      return;
    }

    const requestId = ++natalState.lookupId;
    natalState.wishlist = null;
    natalState.wishlistNick = "";
    natalState.selected = "";
    els.natalWishlistWrap?.classList.add("hidden");
    setNatalError("");
    setNatalLoading("Lendo a wishlist...");
    updateNatalButton();

    try {
      const response = await fetch(
        `${HTTP_BASE}/api/christmas/wishlist?nick=${encodeURIComponent(cleanNick)}`
      );
      const data = await response.json().catch(() => ({}));
      if (requestId !== natalState.lookupId) return;

      if (!response.ok || !data.ok) {
        setNatalError(natalErrorMessage(data.code, data.error));
        return;
      }

      natalState.wishlist = data;
      natalState.wishlistNick = cleanNick;
      renderNatalWishlist(data);
    } catch {
      if (requestId === natalState.lookupId) {
        setNatalError(
          "Não consegui falar com o servidor. Verifique sua conexão e tente de novo."
        );
      }
    } finally {
      if (requestId === natalState.lookupId) {
        setNatalLoading("");
        updateNatalButton();
      }
    }
  }

  async function claimNatal(event) {
    event?.preventDefault?.();
    if (natalState.busy) return;

    const nick = String(els.natalInput?.value || "")
      .replace(/^@+/, "")
      .trim()
      .slice(0, 64);
    if (!nick) {
      setNatalError("Digite seu nick do IMVU.");
      els.natalInput?.focus();
      return;
    }

    if (
      !natalState.wishlist ||
      natalState.wishlistNick !== nick ||
      !natalState.selected
    ) {
      await loadNatalWishlist(nick, { force: true });
    }
    if (!natalState.selected) {
      if (els.natalError?.classList.contains("hidden")) {
        setNatalError("Escolha um presente da wishlist antes de enviar.");
      }
      return;
    }

    safeStorage.set("natal:nick", nick);
    setNatalBusy(true);
    setNatalError("");

    try {
      const response = await fetch(`${HTTP_BASE}/api/christmas/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          nick,
          productId: natalState.selected,
          clientId: getRadarClientId(),
          fingerprint: getNatalFingerprint(),
        }),
      });
      const data = await response.json().catch(() => ({}));

      if (response.ok && data.ok) {
        const amount = Number(data.amount) || 0;
        const username = String(data.displayName || data.username || nick);
        const productName = String(data.productName || "Seu presente");
        setNatalSuccess(
          `Presente enviado! ${productName}${amount ? ` (${amount} créditos)` : ""} foi para ${username}.`,
          data.transactionId
        );
        return;
      }

      const message = natalErrorMessage(data.code, data.error);
      if (data.code === "unknown" && data.transactionId) {
        setNatalError(`${message} ${data.transactionId}`);
      } else {
        setNatalError(message);
      }
    } catch {
      setNatalError(
        "Não consegui falar com o servidor. Verifique sua conexão e tente de novo."
      );
    } finally {
      setNatalBusy(false);
    }
  }

  els.natalForm?.addEventListener("submit", claimNatal);
  els.natalInput?.addEventListener("input", () => {
    const nick = String(els.natalInput?.value || "")
      .replace(/^@+/, "")
      .trim()
      .slice(0, 64);
    natalState.wishlist = null;
    natalState.wishlistNick = "";
    natalState.selected = "";
    natalState.lookupId += 1;
    if (natalState.lookupTimer) {
      clearTimeout(natalState.lookupTimer);
      natalState.lookupTimer = null;
    }
    els.natalWishlistWrap?.classList.add("hidden");
    setNatalError("");
    els.natalSuccess?.classList.add("hidden");
    setNatalLoading("");
    updateNatalButton();
    if (nick.length >= 2) {
      natalState.lookupTimer = setTimeout(() => {
        natalState.lookupTimer = null;
        void loadNatalWishlist(nick);
      }, 600);
    }
  });
  const savedNatalNick = safeStorage.get("natal:nick");
  if (savedNatalNick && els.natalInput && !els.natalInput.value) {
    els.natalInput.value = savedNatalNick;
  }
  updateNatalButton();
  if (savedNatalNick) {
    void loadNatalWishlist(savedNatalNick);
  }
  // ---------------- raio-x de salas ----------------

  const roomsState = {
    busy: false,
    data: null,
    query: "",
    sort: "recent",
    windowHours: 720,
    requestId: 0,
  };
  const rooms3dState = { requestId: 0, room: null };

  function roomsSetBusy(busy) {
    roomsState.busy = Boolean(busy);
    if (els.roomsBtn) {
      els.roomsBtn.disabled = Boolean(busy);
      els.roomsBtn.textContent = busy ? "Lendo..." : "Investigar";
    }
    els.roomsStatus?.classList.toggle("hidden", !busy);
    if (busy && els.roomsStatusText) {
      els.roomsStatusText.textContent = "Lendo perfil e salas...";
    }
  }

  function roomsSetError(message) {
    if (!els.roomsError) return;
    els.roomsError.textContent = message || "";
    els.roomsError.classList.toggle("hidden", !message);
  }

  function roomsRelative(value) {
    const timestamp = Date.parse(value || "");
    if (!Number.isFinite(timestamp)) return "—";
    const diff = Date.now() - timestamp;
    if (diff < 0) return "agora";
    const minutes = Math.floor(diff / 60_000);
    if (minutes < 1) return "agora";
    if (minutes < 60) return `há ${minutes}min`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `há ${hours}h`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `há ${days}d`;
    return new Date(timestamp).toLocaleDateString("pt-BR");
  }

  function roomsDate(value) {
    const timestamp = Date.parse(value || "");
    if (!Number.isFinite(timestamp)) return "—";
    return new Date(timestamp).toLocaleDateString("pt-BR", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  }

  function roomsWindowLabel(hours) {
    const value = Number(hours) || 720;
    if (value >= 2160) return "90 dias";
    if (value >= 720) return "30 dias";
    if (value >= 168) return "7 dias";
    return `${Math.max(1, Math.round(value / 24))} dias`;
  }

  function roomsInitials(name) {
    const clean = String(name || "")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
    if (!clean) return "3D";
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return `${parts[0][0] || ""}${parts[1][0] || ""}`.toUpperCase() || "3D";
  }

  function roomsStat(label, value, title = "") {
    const item = document.createElement("div");
    item.className = "rooms-stat";
    const labelEl = document.createElement("span");
    labelEl.textContent = label;
    const valueEl = document.createElement("strong");
    valueEl.textContent = String(value);
    if (title) valueEl.title = title;
    item.append(labelEl, valueEl);
    return item;
  }

  function roomsRenderProfile(profile, stats, allRooms) {
    if (!profile) return;
    const person = {
      displayName: profile.displayName || profile.username || profile.cid,
      username: profile.username || "",
      cid: profile.cid || "",
      avatar: profile.avatar || "",
      portrait: profile.portrait || "",
      thumbnail: profile.thumbnail || "",
      render: profile.render || "",
    };
    if (els.roomsProfileAvatar) {
      const avatar = createAvatar(person, "profile-avatar");
      els.roomsProfileAvatar.replaceChildren(avatar);
    }
    if (els.roomsProfileName) {
      els.roomsProfileName.textContent =
        profile.displayName || profile.username || profile.cid || "—";
    }
    if (els.roomsProfileUsername) {
      els.roomsProfileUsername.textContent = `@${profile.username || profile.cid || "—"}`;
    }
    if (els.roomsProfileCid) {
      els.roomsProfileCid.textContent = `cid ${profile.cid || "—"}`;
    }
    if (els.roomsProfileLink) {
      const url = profileWebUrl(profile.username, profile.cid);
      els.roomsProfileLink.href = url || "#";
      els.roomsProfileLink.classList.toggle("hidden", !url);
    }
    if (els.roomsProfileBadges) {
      els.roomsProfileBadges.replaceChildren();
      els.roomsProfileBadges.appendChild(
        makeBadge(profile.online ? "online" : "offline", profile.online ? "tag-online" : "tag-offline")
      );
      if (profile.isVip) els.roomsProfileBadges.appendChild(makeBadge("VIP", "tag-vip"));
      if (profile.isAp) els.roomsProfileBadges.appendChild(makeBadge("AP", "tag-ap"));
      if (profile.isAgeVerified || profile.isAdult) {
        els.roomsProfileBadges.appendChild(makeBadge("18+", "tag-adult"));
      }
    }
    if (els.roomsProfileStats) {
      els.roomsProfileStats.replaceChildren(
        roomsStat("Salas", Number(stats?.totalRooms) || 0),
        roomsStat("Visitas", Number(stats?.totalVisits) || 0),
        roomsStat(
          "Primeira vez",
          stats?.firstSeenAt ? roomsDate(stats.firstSeenAt) : "—",
          stats?.firstSeenAt || ""
        ),
        roomsStat(
          "Última vez",
          stats?.lastSeenAt ? roomsRelative(stats.lastSeenAt) : "—",
          stats?.lastSeenAt || ""
        )
      );
    }
    if (els.roomsProfileCurrent) {
      const currentRoom = (allRooms || []).find(
        (room) => room.roomId === stats?.currentRoomId
      );
      if (currentRoom) {
        const copy = document.createElement("div");
        copy.className = "rooms-current-copy";
        const label = document.createElement("span");
        label.textContent = "Sala atual";
        const name = document.createElement("strong");
        name.textContent = currentRoom.name || `Sala ${currentRoom.roomId}`;
        copy.append(label, name);
        const actions = document.createElement("div");
        actions.className = "rooms-current-actions";
        const three = document.createElement("button");
        three.type = "button";
        three.className = "btn-ghost rooms-card-btn is-3d";
        three.textContent = "3D";
        three.addEventListener("click", () => openRooms3d(currentRoom));
        const open = document.createElement("a");
        open.className = "btn-primary rooms-card-btn";
        open.href = currentRoom.webLink || `https://www.imvu.com/next/chat/room-${currentRoom.roomId}/`;
        open.target = "_blank";
        open.rel = "noopener noreferrer";
        open.textContent = "Abrir";
        actions.append(three, open);
        els.roomsProfileCurrent.replaceChildren(copy, actions);
        els.roomsProfileCurrent.classList.remove("hidden");
      } else {
        els.roomsProfileCurrent.replaceChildren();
        els.roomsProfileCurrent.classList.add("hidden");
      }
    }
  }

  function roomsSorted() {
    const list = [...(roomsState.data?.rooms || [])];
    const sort = roomsState.sort;
    if (sort === "visits") {
      list.sort(
        (a, b) =>
          (Number(b.visits) || 0) - (Number(a.visits) || 0) ||
          (Date.parse(b.lastSeenAt) || 0) - (Date.parse(a.lastSeenAt) || 0)
      );
    } else if (sort === "name") {
      list.sort((a, b) =>
        String(a.name || "").localeCompare(String(b.name || ""), "pt-BR", {
          sensitivity: "base",
        })
      );
    } else {
      list.sort(
        (a, b) =>
          (Date.parse(b.lastSeenAt) || 0) - (Date.parse(a.lastSeenAt) || 0) ||
          (Number(b.visits) || 0) - (Number(a.visits) || 0)
      );
    }
    const currentIndex = list.findIndex((room) => room.current);
    if (currentIndex > 0) {
      const [current] = list.splice(currentIndex, 1);
      list.unshift(current);
    }
    return list;
  }

  function roomsCard(room) {
    const card = document.createElement("article");
    card.className = `rooms-card${room.current ? " is-current" : ""}`;

    const media = document.createElement("div");
    media.className = "rooms-card-media";
    const placeholder = document.createElement("div");
    placeholder.className = "rooms-card-placeholder";
    placeholder.textContent = roomsInitials(room.name);
    media.appendChild(placeholder);
    if (room.image) {
      const image = document.createElement("img");
      image.alt = room.name || `Sala ${room.roomId}`;
      image.loading = "lazy";
      image.decoding = "async";
      image.referrerPolicy = "no-referrer";
      image.src = proxiedImage(room.image);
      image.addEventListener("error", () => image.remove());
      media.appendChild(image);
    }

    const badges = document.createElement("div");
    badges.className = "rooms-card-badges";
    if (room.current) {
      const current = document.createElement("span");
      current.className = "rooms-card-badge is-current";
      current.textContent = "agora";
      badges.appendChild(current);
    } else {
      const seen = document.createElement("span");
      seen.className = "rooms-card-badge";
      seen.textContent = room.lastSeenAt ? roomsRelative(room.lastSeenAt) : "sem horário";
      badges.appendChild(seen);
    }
    if (String(room.privacy || "").toLowerCase() === "private") {
      const priv = document.createElement("span");
      priv.className = "rooms-card-badge is-private";
      priv.textContent = "privada";
      badges.appendChild(priv);
    }
    media.appendChild(badges);

    const three = document.createElement("button");
    three.type = "button";
    three.className = "rooms-card-3d";
    three.textContent = "3D";
    three.setAttribute("aria-label", `Ver ${room.name || "sala"} em 3D`);
    three.addEventListener("click", () => openRooms3d(room));
    media.appendChild(three);

    const body = document.createElement("div");
    body.className = "rooms-card-body";
    const name = document.createElement("h3");
    name.className = "rooms-card-name";
    name.textContent = room.name || `Sala ${room.roomId}`;
    name.title = name.textContent;

    const meta = document.createElement("div");
    meta.className = "rooms-card-meta";
    const id = document.createElement("span");
    id.className = "mono";
    id.textContent = `#${room.roomId}`;
    meta.appendChild(id);
    if (room.owner) {
      const owner = document.createElement("span");
      owner.textContent = `de ${room.owner}`;
      meta.appendChild(owner);
    }
    if (Number(room.occupancy) > 0) {
      const occupancy = document.createElement("span");
      occupancy.textContent = `${room.occupancy} na sala`;
      meta.appendChild(occupancy);
    }

    const seen = document.createElement("div");
    seen.className = "rooms-card-seen";
    const seenLabel = document.createElement("span");
    seenLabel.textContent = room.visits > 0 ? "Visto" : "Via IMVU";
    const seenValue = document.createElement("strong");
    seenValue.textContent = room.lastSeenAt ? roomsRelative(room.lastSeenAt) : "sem horário";
    seenValue.title = room.lastSeenAt || "";
    seen.append(seenLabel, seenValue);
    if (room.visits > 0) {
      const visits = document.createElement("span");
      visits.textContent = `· ${room.visits} ${room.visits === 1 ? "registro" : "registros"}`;
      seen.appendChild(visits);
    }

    const visitors = document.createElement("div");
    visitors.className = "rooms-card-visitors";
    const visitorsLabel = document.createElement("span");
    visitorsLabel.className = "rooms-card-visitors-label";
    visitorsLabel.textContent = "Junto";
    visitors.appendChild(visitorsLabel);
    const visitorList = Array.isArray(room.visitors) ? room.visitors.slice(0, 5) : [];
    if (!visitorList.length) {
      const none = document.createElement("span");
      none.className = "rooms-visitor-chip";
      none.textContent = "sem registro";
      visitors.appendChild(none);
    } else {
      for (const person of visitorList) {
        const chip = document.createElement("span");
        chip.className = "rooms-visitor-chip";
        chip.textContent = person.nick || `cid ${person.cid}`;
        chip.title = person.nick || person.cid || "";
        visitors.appendChild(chip);
      }
    }

    const actions = document.createElement("div");
    actions.className = "rooms-card-actions";
    const threeAction = document.createElement("button");
    threeAction.type = "button";
    threeAction.className = "btn-ghost rooms-card-btn is-3d";
    threeAction.textContent = "Ver em 3D";
    threeAction.addEventListener("click", () => openRooms3d(room));
    const open = document.createElement("a");
    open.className = "btn-primary rooms-card-btn";
    open.href =
      room.webLink || `https://www.imvu.com/next/chat/room-${room.roomId}/`;
    open.target = "_blank";
    open.rel = "noopener noreferrer";
    open.textContent = "Abrir no IMVU";
    actions.append(threeAction, open);

    body.append(name, meta, seen, visitors, actions);
    card.append(media, body);
    return card;
  }

  function roomsRenderGrid() {
    if (!els.roomsGrid) return;
    const list = roomsSorted();
    els.roomsGrid.replaceChildren(...list.map((room) => roomsCard(room)));
    if (els.roomsCount) {
      els.roomsCount.textContent = `${list.length} ${
        list.length === 1 ? "sala" : "salas"
      }`;
    }
    els.roomsEmpty?.classList.toggle("hidden", list.length > 0);
  }

  function roomsRender(data) {
    if (!data?.profile) return;
    roomsState.data = data;
    roomsState.query = data.profile.username || roomsState.query;
    const stats = data.stats || {};
    roomsRenderProfile(data.profile, stats, data.rooms || []);
    if (els.roomsWindow && data.windowHours) {
      els.roomsWindow.value = String(data.windowHours);
    }
    roomsRenderGrid();
    els.roomsResult?.classList.remove("hidden");
    els.roomsResult?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  async function roomsSearch(rawInput) {
    const raw = String(rawInput || "")
      .replace(/^@+/, "")
      .trim()
      .slice(0, 64);
    if (!raw) {
      roomsSetError("Digite um nick ou CID do IMVU.");
      els.roomsInput?.focus();
      return;
    }
    if (roomsState.busy) return;

    const requestId = roomsState.requestId + 1;
    roomsState.requestId = requestId;
    const hours = Number(els.roomsWindow?.value) || roomsState.windowHours || 720;
    roomsState.windowHours = hours;
    safeStorage.set("rooms:nick", raw);
    safeStorage.set("rooms:window", String(hours));
    roomsSetBusy(true);
    roomsSetError("");
    els.roomsResult?.classList.add("hidden");

    try {
      const response = await fetch(
        `${HTTP_BASE}/api/rooms/${encodeURIComponent(raw)}?hours=${encodeURIComponent(
          hours
        )}`,
        { cache: "no-store" }
      );
      const data = await response.json().catch(() => ({}));
      if (requestId !== roomsState.requestId) return;
      if (!response.ok || !data.ok) {
        if (response.status === 404) {
          roomsSetError("Nick/CID não encontrado. Confira e tente de novo.");
        } else if (response.status === 429) {
          roomsSetError("Calma! Muitas buscas em pouco tempo. Aguarde um pouco.");
        } else if (response.status === 503) {
          roomsSetError("O radar está acordando ou o IMVU não respondeu. Tente de novo em instantes.");
        } else {
          roomsSetError(data.error || "Não consegui carregar o histórico agora.");
        }
        return;
      }
      roomsRender(data);
    } catch {
      roomsSetError("Não consegui falar com o servidor. Verifique sua conexão.");
    } finally {
      if (requestId === roomsState.requestId) roomsSetBusy(false);
    }
  }

  function showRooms3dFallback(room, message) {
    try {
      window.Cinema3D?.stop();
    } catch {
      /* ignora */
    }
    els.rooms3dWrap?.classList.add("hidden");
    els.rooms3dLoading?.classList.add("hidden");
    if (els.rooms3dFallbackImage) {
      const url = proxiedImage(room.image || "");
      if (url) {
        els.rooms3dFallbackImage.src = url;
        els.rooms3dFallbackImage.alt = room.name || "";
        els.rooms3dFallbackImage.style.display = "";
      } else {
        els.rooms3dFallbackImage.removeAttribute("src");
        els.rooms3dFallbackImage.style.display = "none";
      }
    }
    if (els.rooms3dFallbackLink) {
      els.rooms3dFallbackLink.href =
        room.webLink || `https://www.imvu.com/next/chat/room-${room.roomId}/`;
    }
    if (els.rooms3dMeta) {
      els.rooms3dMeta.textContent = `#${room.roomId} · 3D indisponível${
        message ? ` · ${message}` : ""
      }`;
    }
    els.rooms3dFallback?.classList.remove("hidden");
  }

  async function loadRooms3d(room, requestId) {
    try {
      const response = await fetch(
        `${HTTP_BASE}/api/sala-3d/${encodeURIComponent(room.roomId)}`,
        { cache: "no-store" }
      );
      const data = await response.json().catch(() => ({}));
      if (requestId !== rooms3dState.requestId) return;
      if (!response.ok || !data.ok || !data.room) {
        throw new Error(data.error || "Sala 3D indisponível.");
      }
      if (!window.THREE || !window.Cinema3D) {
        throw new Error("Three.js não carregou.");
      }
      if (els.rooms3dMeta) {
        const counts = data.room.counts || {};
        els.rooms3dMeta.textContent = `#${room.roomId} · 3D · ${
          counts.furniture || data.room.assets?.length || 0
        } objetos · ${data.room.occupants?.length || 0} avatares`;
      }
      window.Cinema3D.start(els.rooms3dWrap, data.room, {
        imageUrl: proxiedImage,
        assetUrl: (url) =>
          `${HTTP_BASE}/api/sala-3d/asset?url=${encodeURIComponent(url)}`,
        onReady: () => {
          if (requestId !== rooms3dState.requestId) return;
          els.rooms3dLoading?.classList.add("hidden");
        },
        onError: (message) => {
          if (requestId !== rooms3dState.requestId) return;
          showRooms3dFallback(room, message || "Falha ao carregar o 3D.");
        },
      });
    } catch (error) {
      if (requestId !== rooms3dState.requestId) return;
      showRooms3dFallback(room, error?.message || "Falha ao carregar o 3D.");
    }
  }

  function openRooms3d(room) {
    if (!room?.roomId) return;
    rooms3dState.requestId += 1;
    const requestId = rooms3dState.requestId;
    rooms3dState.room = room;
    try {
      window.Cinema3D?.stop();
    } catch {
      /* ignora */
    }
    if (els.rooms3dTitle) els.rooms3dTitle.textContent = room.name || `Sala ${room.roomId}`;
    if (els.rooms3dMeta) els.rooms3dMeta.textContent = `#${room.roomId} · carregando 3D...`;
    if (els.rooms3dWebLink) {
      els.rooms3dWebLink.href =
        room.webLink || `https://www.imvu.com/next/chat/room-${room.roomId}/`;
    }
    els.rooms3dFallback?.classList.add("hidden");
    els.rooms3dWrap?.classList.remove("hidden");
    els.rooms3dLoading?.classList.remove("hidden");
    if (els.rooms3dLoadingText) {
      els.rooms3dLoadingText.textContent = "Carregando a sala em 3D...";
    }
    els.rooms3dOverlay?.classList.remove("hidden");
    els.rooms3dModal?.classList.remove("hidden");
    els.rooms3dOverlay?.setAttribute("aria-hidden", "false");
    els.rooms3dModal?.setAttribute("aria-hidden", "false");
    document.body.style.overflow = "hidden";
    setTimeout(() => els.rooms3dClose?.focus?.(), 50);
    loadRooms3d(room, requestId);
  }

  function closeRooms3d() {
    rooms3dState.requestId += 1;
    rooms3dState.room = null;
    try {
      window.Cinema3D?.stop();
    } catch {
      /* ignora */
    }
    els.rooms3dWrap?.classList.add("hidden");
    els.rooms3dLoading?.classList.add("hidden");
    els.rooms3dFallback?.classList.add("hidden");
    els.rooms3dModal?.classList.add("hidden");
    els.rooms3dOverlay?.classList.add("hidden");
    els.rooms3dModal?.setAttribute("aria-hidden", "true");
    els.rooms3dOverlay?.setAttribute("aria-hidden", "true");
    document.body.style.overflow = "";
  }

  els.roomsForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    roomsSearch(els.roomsInput?.value);
  });
  els.roomsWindow?.addEventListener("change", () => {
    roomsState.windowHours = Number(els.roomsWindow.value) || 720;
    safeStorage.set("rooms:window", String(roomsState.windowHours));
    if (roomsState.query) roomsSearch(roomsState.query);
  });
  els.roomsSort?.addEventListener("change", () => {
    roomsState.sort = String(els.roomsSort.value || "recent");
    roomsRenderGrid();
  });
  els.rooms3dClose?.addEventListener("click", closeRooms3d);
  els.rooms3dOverlay?.addEventListener("click", closeRooms3d);
  document.addEventListener("keydown", (event) => {
    if (
      event.key === "Escape" &&
      els.rooms3dModal &&
      !els.rooms3dModal.classList.contains("hidden")
    ) {
      closeRooms3d();
    }
  });
  const savedRoomsNick = safeStorage.get("rooms:nick");
  if (savedRoomsNick && els.roomsInput && !els.roomsInput.value) {
    els.roomsInput.value = savedRoomsNick;
  }
  const savedRoomsWindow = Number(safeStorage.get("rooms:window"));
  if ([168, 720, 2160].includes(savedRoomsWindow)) {
    roomsState.windowHours = savedRoomsWindow;
    if (els.roomsWindow) els.roomsWindow.value = String(savedRoomsWindow);
  }

  // Enter no input já usa o form. Botão "Parar" fica oculto até vigiar.

  const savedNick = safeStorage.get("radar:nick");
  if (savedNick && els.nickInput && !els.nickInput.value) {
    els.nickInput.value = savedNick;
  }
  setConnection("connecting");
  resetToIdle();

  const initialNick = String(params.get("nick") || "")
    .replace(/^@+/, "")
    .trim()
    .slice(0, 64);
  if (initialNick) {
    if (els.nickInput) els.nickInput.value = initialNick;
    state.currentNick = initialNick;
    state.passive = false;
    state.passiveMessage = "";
    state.watching = true;
    safeStorage.set("radar:nick", initialNick);
    resetForWatch(initialNick);
  }

  connect();
  initCachedBackend().catch(() => {});
  initAlerts().catch(() => {});

  window.addEventListener("online", () => {
    if (!state.connected) {
      state.reconnectDelay = 800;
      connect();
      discoverBackend().catch(() => {});
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && !state.connected) {
      state.reconnectDelay = 800;
      connect();
      discoverBackend().catch(() => {});
    }
  });

  setInterval(() => {
    if (state.connected) {
      if (state.lastMessageAt && Date.now() - state.lastMessageAt > 75_000) {
        try {
          state.ws?.close();
        } catch {
          /* ignora */
        }
        return;
      }
      wsSend({ type: "ping" });
    } else {
      connect();
    }
  }, 25_000);

  setInterval(() => {
    if (state.watching && state.catalog.length) catalogRender();
  }, 30_000);

  // Reenvia o watch enquanto o alvo não tem sala. É o equivalente a
  // apertar "Vigiar" de novo: o tracker reexecuta cache/IMQ/API/Catvu
  // e às vezes encontra na hora.
  setInterval(() => {
    if (!state.watching || !state.currentNick || !state.connected) return;
    if (state.room?.roomId) return;
    wsSend({ type: "watch", nick: state.currentNick });
  }, 60_000);
})();

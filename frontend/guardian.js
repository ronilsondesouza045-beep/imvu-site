(() => {
  "use strict";

  const $ = (selector) => document.querySelector(selector);
  const params = new URLSearchParams(window.location.search);
  const configuredBackend = String(params.get("backend") || window.RADAR_BACKEND || "").trim();
  const isHttpPage = window.location.protocol === "http:" || window.location.protocol === "https:";
  const HTTP_BASE = (
    configuredBackend || (isHttpPage ? window.location.origin : "http://localhost:8080")
  ).replace(/\/+$/, "");

  const els = {
    radarView: $("#radarView"),
    guardianView: $("#guardianView"),
    lookView: $("#lookView"),
    tabRadar: $("#tabRadar"),
    tabGuardian: $("#tabGuardian"),
    tabLook: $("#tabLook"),
    toolsGrid: $("#guardianToolsGrid"),
    form: $("#guardianForm"),
    roomInput: $("#guardianRoomInput"),
    joinBtn: $("#guardianJoinBtn"),
    statusCard: $("#guardianStatusCard"),
    status: $("#guardianStatus"),
    statusText: $("#guardianStatusText"),
    empty: $("#guardianEmpty"),
    emptyTitle: $("#guardianEmptyTitle"),
    emptyText: $("#guardianEmptyText"),
    content: $("#guardianContent"),
    roomName: $("#guardianRoomName"),
    roomId: $("#guardianRoomId"),
    welcomes: $("#guardianWelcomes"),
    replies: $("#guardianReplies"),
    subscription: $("#guardianSubscription"),
    log: $("#guardianLog"),
    disconnectBtn: $("#guardianDisconnectBtn"),
    error: $("#guardianError"),
    detectiveForm: $("#detectiveForm"),
    detectiveNickInput: $("#detectiveNickInput"),
    detectiveActivateBtn: $("#detectiveActivateBtn"),
    detectiveError: $("#detectiveError"),
    detectiveList: $("#detectiveList"),
    detectiveCount: $("#detectiveCount"),
    detectiveTutorial: $("#detectiveTutorial"),
    toasts: $("#toasts"),
  };

  let pollTimer = null;
  let detectiveTimer = null;
  let joining = false;
  let detectiveBusy = false;
  let lastStatus = null;

  const GUARD_ROOM_KEY = "guarding_room_id";
  const DONO_KEY = "detetive_dono_id";
  const ROOM_ID = /^\d+-\d+$/;

  // No desktop o tutorial fica aberto; no celular recolhe para o painel
  // principal caber sem empurrar as ferramentas para baixo.
  const tutorialMedia = window.matchMedia("(max-width: 640px)");
  const syncDetectiveTutorial = () => {
    if (!els.detectiveTutorial) return;
    els.detectiveTutorial.open = !tutorialMedia.matches;
  };
  syncDetectiveTutorial();
  if (typeof tutorialMedia.addEventListener === "function") {
    tutorialMedia.addEventListener("change", syncDetectiveTutorial);
  } else if (typeof tutorialMedia.addListener === "function") {
    tutorialMedia.addListener(syncDetectiveTutorial);
  }

  function readGuardRoom() {
    try {
      const value = String(localStorage.getItem(GUARD_ROOM_KEY) || "").trim();
      if (ROOM_ID.test(value)) return value;
      if (value) localStorage.removeItem(GUARD_ROOM_KEY);
      return "";
    } catch {
      return "";
    }
  }

  function saveGuardRoom(roomId) {
    try {
      localStorage.setItem(GUARD_ROOM_KEY, roomId);
    } catch {
      /* modo privado */
    }
  }

  function showStatusCard(show) {
    if (els.toolsGrid) {
      els.toolsGrid.classList.toggle("guardian-grid-solo", !show);
    }
    if (!els.statusCard) return;
    els.statusCard.classList.toggle("hidden", !show);
  }

  function guardianToast(title, detail = "", kind = "info") {
    if (!els.toasts) return;
    while (els.toasts.children.length >= 4) els.toasts.firstElementChild?.remove();

    const icons = { success: "+", danger: "−", warn: "!", info: "i" };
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
    close.addEventListener("click", () => element.remove());
    element.append(icon, body, close);
    els.toasts.appendChild(element);
    setTimeout(() => element.remove(), 5_000);
  }

  function setStatus(kind, text) {
    const map = {
      idle: "room-status status-idle",
      loading: "room-status status-loading",
      online: "room-status status-online",
      offline: "room-status status-offline",
      error: "room-status status-error",
    };
    if (els.status) els.status.className = map[kind] || map.idle;
    if (els.statusText) els.statusText.textContent = text;
  }

  function showError(message) {
    if (!els.error) return;
    if (!message) {
      els.error.classList.add("hidden");
      els.error.textContent = "";
      return;
    }
    els.error.textContent = message;
    els.error.classList.remove("hidden");
  }

  function showEmpty(title, text) {
    if (!els.empty) return;
    els.empty.classList.remove("hidden");
    els.content?.classList.add("hidden");
    if (els.emptyTitle) els.emptyTitle.textContent = title;
    if (els.emptyText) els.emptyText.textContent = text;
  }

  function formatSubscription(subscription) {
    if (!subscription) return "Sem assinatura";
    if (!subscription.active) return "Expirada";
    const expires = Date.parse(subscription.expires_at);
    if (!Number.isFinite(expires)) return "Ativa";
    try {
      return `Ativa até ${new Date(expires).toLocaleString("pt-BR", {
        dateStyle: "short",
        timeStyle: "short",
      })}`;
    } catch {
      return "Ativa";
    }
  }

  function renderEvents(events) {
    if (!els.log) return;
    const list = Array.isArray(events) ? events.slice(0, 6) : [];
    if (!list.length) {
      els.log.textContent = "Nenhuma atividade ainda.";
      return;
    }
    els.log.replaceChildren(
      ...list.map((event) => {
        const item = document.createElement("div");
        item.className = "guardian-log-item";
        const time = event?.at
          ? new Date(event.at).toLocaleTimeString("pt-BR", {
              hour: "2-digit",
              minute: "2-digit",
            })
          : "";
        item.textContent = `${time ? `[${time}] ` : ""}${event?.text || event?.type || ""}`;
        return item;
      })
    );
  }

  function renderDetails(status) {
    if (els.roomName) els.roomName.textContent = status.roomName || "Sala";
    if (els.roomId) els.roomId.textContent = status.roomId || "—";
    if (els.welcomes) els.welcomes.textContent = String(status.welcomeCount || 0);
    if (els.replies) els.replies.textContent = String(status.replyCount || 0);
    if (els.subscription) els.subscription.textContent = formatSubscription(status.subscription);
    renderEvents(status.events);
  }

  function renderStatus(status) {
    if (!status) return;
    lastStatus = status;
    showStatusCard(true);

    const aiWarning =
      status.aiConfigured === false
        ? "IA do Gemini não configurada: adicione GEMINI_API_KEY no backend/.env e reinicie o backend."
        : status.webSearchConfigured === false
          ? "Busca web (Tavily) não configurada: adicione TAVILY_API_KEY no backend/.env e no Render."
          : "";
    const combinedWarning = [status.warning, aiWarning].filter(Boolean).join(" ");

    if (status.configured === false) {
      setStatus("error", "Bot não configurado");
      showEmpty(
        "Bot não configurado",
        "Preencha BOT_USERNAME (ou BOT_EMAIL) e BOT_PASSWORD no backend/.env e reinicie o servidor."
      );
      showError(
        `Configure as credenciais do bot no backend. O rastreador não é afetado.${
          aiWarning ? ` ${aiWarning}` : ""
        }`
      );
      if (els.joinBtn) els.joinBtn.disabled = false;
      return;
    }

    if (status.joining) {
      setStatus("loading", "Conectando...");
      showEmpty("Entrando na sala...", "O Guardião está logando e abrindo o chat via IMQ.");
      showError("");
      return;
    }

    if (status.connected) {
      setStatus("online", "Na sala");
      els.empty?.classList.add("hidden");
      els.content?.classList.remove("hidden");
      els.disconnectBtn?.classList.remove("hidden");
      renderDetails(status);
      showError(status.lastError || combinedWarning || "");
      return;
    }

    // Sala salva no navegador, mas bot fora dela: mostra os dados daquela sala
    // (sem revelar a sala atual, quando for outra).
    setStatus("idle", "Desconectado");
    els.empty?.classList.add("hidden");
    els.content?.classList.remove("hidden");
    els.disconnectBtn?.classList.add("hidden");
    renderDetails(status);
    showError(status.lastError || combinedWarning || "");
  }

  async function fetchStatus({ silent = false } = {}) {
    const roomId = readGuardRoom();
    if (!roomId) {
      lastStatus = null;
      showStatusCard(false);
      return null;
    }

    showStatusCard(true);
    try {
      const response = await fetch(
        `${HTTP_BASE}/api/bot/status?roomId=${encodeURIComponent(roomId)}`,
        { cache: "no-store" }
      );
      const json = await response.json().catch(() => null);
      if (!response.ok || !json?.ok) {
        throw new Error(json?.error || `HTTP ${response.status}`);
      }
      if (json.visible !== true || !json.status) {
        showStatusCard(false);
        return null;
      }
      renderStatus(json.status);
      return json.status;
    } catch (error) {
      if (!silent) {
        setStatus("error", "Backend offline");
        showError(`Não foi possível falar com o backend: ${error?.message || error}`);
      }
      return null;
    }
  }

  async function activateGuardian(event) {
    event?.preventDefault?.();
    if (joining) return;
    const raw = String(els.roomInput?.value || "").trim();
    const match = raw.match(/(\d+-\d+)/);
    const roomId = match ? match[1] : raw;
    if (!/^\d+-\d+$/.test(roomId)) {
      showError("ID inválido. Use o formato 123456-1.");
      guardianToast("ID de sala inválido", "Use o formato 123456-1.", "warn");
      els.roomInput?.focus();
      return;
    }

    saveGuardRoom(roomId);
    showStatusCard(true);

    joining = true;
    if (els.joinBtn) {
      els.joinBtn.disabled = true;
      els.joinBtn.textContent = "Conectando...";
    }
    showError("");
    setStatus("loading", "Conectando...");
    showEmpty("Entrando na sala...", "O Guardião está logando e abrindo o chat via IMQ.");

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90_000);
    try {
      const response = await fetch(`${HTTP_BASE}/api/bot/join`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId, modo: "guardiao" }),
        signal: controller.signal,
      });
      const json = await response.json().catch(() => null);
      if (!response.ok || !json?.ok) {
        if (json?.status) renderStatus(json.status);
        throw new Error(json?.error || `Falha ao entrar (HTTP ${response.status})`);
      }
      renderStatus(json.status);
      guardianToast(
        "Guardião ativado",
        `Entrou na sala ${json.status?.roomName || roomId}.`,
        "success"
      );
      fetchStatus({ silent: true });
    } catch (error) {
      const message =
        error?.name === "AbortError"
          ? "O Guardião demorou demais para conectar. Tente novamente."
          : error?.message || String(error);
      setStatus("error", "Falha no Guardião");
      showError(message);
      guardianToast("Falha ao ativar o Guardião", message, "danger");
      await fetchStatus({ silent: true });
    } finally {
      clearTimeout(timeout);
      joining = false;
      if (els.joinBtn) {
        els.joinBtn.disabled = false;
        els.joinBtn.textContent = "Ativar Guardião 24h";
      }
    }
  }

  async function deactivateGuardian() {
    if (joining) return;
    const roomId = readGuardRoom();
    if (!roomId) {
      setStatus("error", "Falha ao desconectar");
      showError("Não há uma sala salva para desconectar.");
      return;
    }

    joining = true;
    if (els.joinBtn) els.joinBtn.disabled = true;
    if (els.disconnectBtn) els.disconnectBtn.disabled = true;
    setStatus("loading", "Desconectando...");
    try {
      const response = await fetch(`${HTTP_BASE}/api/bot/leave`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId }),
      });
      const json = await response.json().catch(() => null);
      if (!response.ok || !json?.ok) throw new Error(json?.error || "Falha ao desconectar.");
      renderStatus(json.status);
      guardianToast("Guardião desligado", "O bot saiu da sala.", "info");
      await fetchStatus({ silent: true });
    } catch (error) {
      const message = error?.message || String(error);
      setStatus("error", "Falha ao desconectar");
      showError(message);
      guardianToast("Falha ao desconectar", message, "danger");
      await fetchStatus({ silent: true });
    } finally {
      joining = false;
      if (els.joinBtn) els.joinBtn.disabled = false;
      if (els.disconnectBtn) els.disconnectBtn.disabled = false;
    }
  }

  function ensureDonoId() {
    try {
      const current = String(localStorage.getItem(DONO_KEY) || "").trim();
      if (/^[A-Za-z0-9_-]{8,80}$/.test(current)) return current;

      const id =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `dono-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
      localStorage.setItem(DONO_KEY, id);
      return id;
    } catch {
      return "";
    }
  }

  function setDetectiveError(message) {
    if (!els.detectiveError) return;
    if (!message) {
      els.detectiveError.classList.add("hidden");
      els.detectiveError.textContent = "";
      return;
    }
    els.detectiveError.textContent = message;
    els.detectiveError.classList.remove("hidden");
  }

  function renderDetectives(detectives) {
    if (!els.detectiveList) return;
    const list = Array.isArray(detectives) ? detectives : [];

    if (els.detectiveCount) {
      els.detectiveCount.textContent = String(list.length);
      els.detectiveCount.classList.toggle("hidden", list.length === 0);
    }

    if (!list.length) {
      const empty = document.createElement("p");
      empty.className = "detective-empty";
      empty.textContent = "Nenhum detetive ativo neste navegador.";
      els.detectiveList.replaceChildren(empty);
      return;
    }

    const rows = list.map((item) => {
      const row = document.createElement("div");
      row.className = "detective-item";

      const info = document.createElement("div");
      info.className = "detective-item-info";
      const nick = document.createElement("strong");
      nick.textContent = item.nick_alvo || "Alvo";
      const room = document.createElement("span");
      room.textContent = `Sala ${item.sala_do_dono || "—"}`;
      info.append(nick, room);

      const button = document.createElement("button");
      button.type = "button";
      button.className = "btn-ghost detective-remove";
      button.textContent = "Desativar";
      button.addEventListener("click", () => deactivateDetective(item.id, button));

      row.append(info, button);
      return row;
    });

    els.detectiveList.replaceChildren(...rows);
  }

  async function fetchDetectives({ silent = false } = {}) {
    const donoId = ensureDonoId();
    if (!donoId) {
      renderDetectives([]);
      return [];
    }
    try {
      const response = await fetch(
        `${HTTP_BASE}/api/detetive/status?donoId=${encodeURIComponent(donoId)}`,
        { cache: "no-store" }
      );
      const json = await response.json().catch(() => null);
      if (!response.ok || !json?.ok) {
        throw new Error(json?.error || `HTTP ${response.status}`);
      }
      const list = Array.isArray(json.detectives) ? json.detectives : [];
      renderDetectives(list);
      return list;
    } catch (error) {
      if (!silent) {
        setDetectiveError(
          `Não consegui carregar seus detetives: ${error?.message || error}`
        );
      }
      return [];
    }
  }

  async function activateDetective(event) {
    event?.preventDefault?.();
    if (detectiveBusy) return;

    const nick = String(els.detectiveNickInput?.value || "")
      .replace(/^@+/, "")
      .trim()
      .slice(0, 64);
    if (!nick) {
      setDetectiveError("Digite o nick de quem você quer vigiar.");
      els.detectiveNickInput?.focus();
      return;
    }

    const donoId = ensureDonoId();
    if (!donoId) {
      setDetectiveError("Não consegui gerar seu ID de privacidade. Verifique o localStorage.");
      return;
    }

    const sala = readGuardRoom();
    if (!sala) {
      setDetectiveError("Ative o Guardião na sua sala primeiro.");
      return;
    }

    detectiveBusy = true;
    if (els.detectiveActivateBtn) {
      els.detectiveActivateBtn.disabled = true;
      els.detectiveActivateBtn.textContent = "Ativando...";
    }
    setDetectiveError("");

    try {
      const response = await fetch(`${HTTP_BASE}/api/detetive/ativar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ donoId, salaDoDono: sala, nickAlvo: nick }),
      });
      const json = await response.json().catch(() => null);
      if (!response.ok || !json?.ok) {
        throw new Error(json?.error || `Falha ao ativar (HTTP ${response.status})`);
      }
      if (els.detectiveNickInput) els.detectiveNickInput.value = "";
      await fetchDetectives({ silent: true });
      guardianToast(
        "Detetive ativado",
        `Vigiando ${json.detective?.nick_alvo || nick}.`,
        "success"
      );
    } catch (error) {
      const message = error?.message || String(error);
      setDetectiveError(message);
      guardianToast("Falha no Detetive", message, "danger");
    } finally {
      detectiveBusy = false;
      if (els.detectiveActivateBtn) {
        els.detectiveActivateBtn.disabled = false;
        els.detectiveActivateBtn.textContent = "Ativar Detetive";
      }
    }
  }

  async function deactivateDetective(id, button) {
    if (detectiveBusy) return;
    const donoId = ensureDonoId();
    if (!donoId) {
      setDetectiveError("ID de privacidade indisponível neste navegador.");
      return;
    }

    detectiveBusy = true;
    if (button) {
      button.disabled = true;
      button.textContent = "Removendo...";
    }
    setDetectiveError("");

    try {
      const response = await fetch(`${HTTP_BASE}/api/detetive/desativar`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ donoId, id }),
      });
      const json = await response.json().catch(() => null);
      if (!response.ok || !json?.ok) {
        throw new Error(json?.error || `Falha ao desativar (HTTP ${response.status})`);
      }
      await fetchDetectives({ silent: true });
      guardianToast("Detetive desativado", "O alvo não está mais sendo vigiado.", "info");
    } catch (error) {
      const message = error?.message || String(error);
      setDetectiveError(message);
      guardianToast("Falha ao desativar", message, "danger");
      if (button) {
        button.disabled = false;
        button.textContent = "Desativar";
      }
    } finally {
      detectiveBusy = false;
    }
  }

  function setView(view) {
    const isGuardian = view === "guardian";
    const isLook = view === "look";
    const isRadar = view === "radar";
    els.radarView?.classList.toggle("hidden", !isRadar);
    els.guardianView?.classList.toggle("hidden", !isGuardian);
    els.lookView?.classList.toggle("hidden", !isLook);
    els.tabRadar?.classList.toggle("is-active", isRadar);
    els.tabGuardian?.classList.toggle("is-active", isGuardian);
    els.tabLook?.classList.toggle("is-active", isLook);
    document.body.dataset.view = view;
    if (window.location.hash === "#ajuda") {
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    if (isGuardian) {
      document.title = "Guardião de Sala — IMVU Radar";
      fetchStatus({ silent: true });
      fetchDetectives({ silent: true });
    } else if (isLook) {
      document.title = "Extrator de Look — IMVU Radar";
    } else {
      document.title = "IMVU Radar — presença em tempo real";
    }
  }

  els.tabRadar?.addEventListener("click", () => setView("radar"));
  els.tabGuardian?.addEventListener("click", () => setView("guardian"));
  els.tabLook?.addEventListener("click", () => setView("look"));
  els.form?.addEventListener("submit", activateGuardian);
  els.disconnectBtn?.addEventListener("click", deactivateGuardian);
  els.detectiveForm?.addEventListener("submit", activateDetective);

  const savedRoom = readGuardRoom();
  if (savedRoom) {
    if (els.roomInput && !els.roomInput.value) els.roomInput.value = savedRoom;
    showStatusCard(true);
  } else {
    showStatusCard(false);
  }

  const initialView = String(params.get("view") || "").toLowerCase();
  if (initialView === "guardian") {
    setView("guardian");
  } else if (initialView === "look") {
    setView("look");
  } else {
    setView("radar");
  }

  fetchStatus({ silent: true });
  fetchDetectives({ silent: true });
  pollTimer = setInterval(() => {
    if (document.body.dataset.view === "guardian") fetchStatus({ silent: true });
  }, 5_000);
  detectiveTimer = setInterval(() => {
    if (document.body.dataset.view === "guardian") fetchDetectives({ silent: true });
  }, 15_000);

  window.addEventListener("beforeunload", () => {
    if (pollTimer) clearInterval(pollTimer);
    if (detectiveTimer) clearInterval(detectiveTimer);
  });
})();

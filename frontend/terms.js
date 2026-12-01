(() => {
  "use strict";

  const TERMS_VERSION = "2026-12-01";
  const TERMS_KEY = "radar:terms";

  const gate = document.getElementById("termsGate");
  const card = document.getElementById("termsCard");
  const body = document.getElementById("termsBody");
  const accept = document.getElementById("termsAccept");
  const decline = document.getElementById("termsDecline");
  const closeBtn = document.getElementById("termsClose");
  const declineNote = document.getElementById("termsDeclineNote");
  const footerLink = document.getElementById("termsLink");

  if (!gate || !body || !accept) return;

  let reviewMode = false;
  let appStarted = false;

  const APP_SCRIPTS = [
    { src: "config.js" },
    { src: "app.js" },
    { src: "guardian.js" },
    {
      src: "https://cdn.jsdelivr.net/npm/three@0.128.0/build/three.min.js",
      optional: true,
    },
    {
      src: "https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/controls/OrbitControls.js",
      optional: true,
    },
    {
      src: "https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/loaders/GLTFLoader.js",
      optional: true,
    },
    {
      src: "https://cdn.jsdelivr.net/npm/three@0.128.0/examples/js/loaders/OBJLoader.js",
      optional: true,
    },
    { src: "cinema3d.js", optional: true },
  ];

  function hasAccepted() {
    try {
      return localStorage.getItem(TERMS_KEY) === TERMS_VERSION;
    } catch {
      return false;
    }
  }

  function rememberAcceptance() {
    try {
      localStorage.setItem(TERMS_KEY, TERMS_VERSION);
    } catch {
      /* modo privado */
    }
  }

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.async = false;
      script.onload = () => resolve(true);
      script.onerror = () => reject(new Error(`Falha ao carregar ${src}`));
      document.body.appendChild(script);
    });
  }

  function lockPage(locked) {
    document.body.classList.toggle("terms-locked", Boolean(locked));
  }

  function closeTerms() {
    gate.classList.add("hidden");
    gate.setAttribute("aria-hidden", "true");
    lockPage(false);
  }

  function updateScrollState() {
    if (reviewMode) return;
    const fits = body.scrollHeight <= body.clientHeight + 6;
    const atBottom =
      body.scrollHeight - body.scrollTop - body.clientHeight < 28;
    if (fits || atBottom) {
      accept.disabled = false;
      accept.textContent = "Li e aceito";
    } else {
      accept.disabled = true;
      accept.textContent = "Role até o fim";
    }
  }

  function openTerms({ review = false } = {}) {
    reviewMode = Boolean(review);
    gate.classList.remove("hidden");
    gate.setAttribute("aria-hidden", "false");
    lockPage(true);
    if (closeBtn) closeBtn.hidden = !reviewMode;
    if (decline) decline.hidden = reviewMode;
    if (declineNote) declineNote.classList.add("hidden");
    if (reviewMode) {
      accept.disabled = false;
      accept.textContent = "Fechar";
      setTimeout(() => closeBtn?.focus?.(), 50);
    } else {
      body.scrollTop = 0;
      accept.disabled = true;
      accept.textContent = "Role até o fim";
      requestAnimationFrame(updateScrollState);
      setTimeout(() => body.focus?.(), 50);
    }
  }

  async function startApp() {
    if (appStarted) return;
    appStarted = true;
    closeTerms();
    for (const item of APP_SCRIPTS) {
      try {
        await loadScript(item.src);
      } catch (error) {
        if (!item.optional) {
          console.error("[terms] falha ao carregar o app", error);
        }
      }
    }
  }

  accept.addEventListener("click", () => {
    if (reviewMode) {
      closeTerms();
      return;
    }
    if (accept.disabled) return;
    rememberAcceptance();
    void startApp();
  });

  decline?.addEventListener("click", () => {
    if (declineNote) declineNote.classList.remove("hidden");
    // O site continua bloqueado; o usuário pode voltar e aceitar.
    accept.disabled = false;
    accept.textContent = "Li e aceito";
  });

  closeBtn?.addEventListener("click", () => {
    if (reviewMode) closeTerms();
  });

  footerLink?.addEventListener("click", (event) => {
    event.preventDefault();
    openTerms({ review: hasAccepted() });
  });

  body.addEventListener("scroll", updateScrollState, { passive: true });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && reviewMode && !gate.classList.contains("hidden")) {
      closeTerms();
    }
  });

  // O card existe para leitores de tela e para o CSS.
  card?.setAttribute("aria-hidden", String(!hasAccepted()));

  if (hasAccepted()) {
    void startApp();
  } else {
    openTerms();
  }
})();

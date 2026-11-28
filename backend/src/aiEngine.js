/**
 * Cérebro local do Guardião de Sala.
 *
 * Sem APIs pagas e sem dependências externas: a "IA" é um classificador
 * por regex com respostas pré-definidas e escolha aleatória. O objetivo é
 * simular humanidade no chat do IMVU (saudação, sentimento, despedida e
 * fallback) mantendo o bot previsível e barato.
 */

const INTENTS = [
  {
    name: "saudacao",
    patterns: [
      /\boi+\b/,
      /\bola\b/,
      /\bbom dia\b/,
      /\bboa tarde\b/,
      /\bboa noite\b/,
      /\bopa\b/,
      /\beai\b/,
      /\be ai\b/,
    ],
    responses: [
      "Oi! Tudo bem por aqui e com você?",
      "Boa tarde! Como posso te ajudar hoje?",
      "Olá! Que bom te ver na sala.",
      "Oi! Cheguei para animar a sala. Como você está?",
    ],
  },
  {
    name: "sentimento",
    patterns: [
      /\btudo bem\b/,
      /\bcomo vai\b/,
      /\bcomo voce esta\b/,
      /\bcomo vc esta\b/,
      /\bcomo voce ta\b/,
      /\bcomo vc ta\b/,
      /\bcomo ta\b/,
    ],
    responses: [
      "Estou ótimo, obrigado por perguntar! E você?",
      "Tudo em paz! Como foi seu dia?",
      "Estou bem e feliz por ter companhia na sala. E com você?",
    ],
  },
  {
    name: "despedida",
    patterns: [/\btchau\b/, /\bate mais\b/, /\bate logo\b/, /\bfalou\b/, /\badeus\b/],
    responses: [
      "Até mais! Volte sempre.",
      "Foi um prazer conversar com você. Tchau!",
      "Falou! Espero te ver por aqui de novo.",
    ],
  },
];

const FALLBACK_RESPONSES = [
  "Interessante! Me conta mais sobre isso.",
  "Não tenho certeza se entendi, mas adoro conversar.",
  "Legal! E o que mais você me diz?",
  "Gostei disso! Continue me contando.",
];

const ACCENT_MARKS = /[\u0300-\u036f]/g;

/** Minúsculas, sem acento e com espaços normalizados, para o regex casar fácil. */
export function normalizarTexto(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(ACCENT_MARKS, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function escolher(list) {
  return list[Math.floor(Math.random() * list.length)];
}

/** Nome da intenção detectada (útil para logs/testes). */
export function detectarIntencao(textoUsuario) {
  const texto = normalizarTexto(textoUsuario);
  if (!texto) return "fallback";
  for (const intent of INTENTS) {
    if (intent.patterns.some((pattern) => pattern.test(texto))) return intent.name;
  }
  return "fallback";
}

/**
 * Gera a resposta do Guardião para uma mensagem.
 * Retorna string vazia apenas quando não há texto utilizável.
 */
export function gerarResposta(textoUsuario) {
  const texto = normalizarTexto(textoUsuario);
  if (!texto) return "";
  const intent = INTENTS.find((candidate) =>
    candidate.patterns.some((pattern) => pattern.test(texto))
  );
  return escolher(intent ? intent.responses : FALLBACK_RESPONSES);
}

const COOLDOWN_MS = Math.max(
  1_000,
  Number(process.env.GUARDIAN_COOLDOWN_MS) || 5_000
);

const lastReplyAt = new Map();

/** Anti-spam: false se a mesma pessoa falou com o bot há menos de 5s. */
export function podeResponder(userId, now = Date.now()) {
  const key = String(userId || "");
  if (!key) return true;
  const last = lastReplyAt.get(key);
  if (last === undefined) return true;
  return now - last >= COOLDOWN_MS;
}

/** Marca a resposta enviada, iniciando o cool-down daquela pessoa. */
export function registrarResposta(userId, now = Date.now()) {
  const key = String(userId || "");
  if (!key) return;
  lastReplyAt.set(key, now);
  if (lastReplyAt.size > 500) {
    const oldest = lastReplyAt.keys().next().value;
    if (oldest) lastReplyAt.delete(oldest);
  }
}

/** Usado em testes e ao trocar de sala. */
export function resetCooldowns() {
  lastReplyAt.clear();
}

export { COOLDOWN_MS };

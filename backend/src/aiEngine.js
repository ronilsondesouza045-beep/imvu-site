import "dotenv/config";
import axios from "axios";
import { GoogleGenerativeAI, SchemaType } from "@google/generative-ai";
import { RADAR_STOPWORDS } from "./commandRouter.js";

/**
 * Cérebro do Guardião:
 * - Gemini com Function Calling (tool `pesquisar_na_internet`).
 * - Memória curta por usuário (últimas 5 interações).
 * - Tavily para busca na internet em tempo real.
 * - Cooldown de 5 s por pessoa e throttle global entre chamadas ao Gemini.
 */

const SYSTEM_PROMPT =
  "Você é o Guardião, um assistente de IA super inteligente em uma sala do IMVU. Você é amigável, engraçado e conversa sobre qualquer assunto. Você tem memória do que foi falado. Se o usuário pedir para pesquisar algo na internet (ex: 'pesquise', 'qual a promoção', 'o que está acontecendo'), use a ferramenta de busca e responda com base nos resultados. Responda de forma natural e curta (máximo 3 frases). Só responda quando a mensagem mencionar seu nome ou 'Guardião' e trouxer um assunto. Não mencione a sala ou o IMVU a menos que o usuário pergunte. Nunca invente fatos: se a busca falhar ou não tiver a informação, avise.";

const SOCIAL_TOOL_NAME = "buscar_perfil_social";

const SOCIAL_SYSTEM_RULES =
  "Você tem acesso à internet e deve usá-la para buscar informações sobre usuários quando solicitado. " +
  "Se o usuário pedir o Instagram ou perfil de alguém, use os resultados da busca social enviados no contexto. " +
  "Sempre forneça o link direto do perfil do IMVU no formato: https://www.imvu.com/next/u/[nick]/. " +
  "Se não encontrar o Instagram, diga que não achou o Instagram, mas forneça o link do IMVU. " +
  "Responda de forma natural, curta (máximo 3 frases) e com os links. Exemplo: \"🔍 Pesquisei sobre a [nick]! O perfil dela no IMVU é este: https://www.imvu.com/next/u/[nick]/. Encontrei também um Instagram com o mesmo nome: @[instagram_user] (https://instagram.com/[instagram_user]).\"";

const SOCIAL_STOPWORDS = new Set([
  ...RADAR_STOPWORDS,
  "instagram",
  "insta",
  "perfil",
  "link",
  "rede",
  "redes",
  "social",
  "sociais",
  "imvu",
  "quem",
  "qual",
  "quais",
  "manda",
  "mandar",
  "passa",
  "passar",
  "envia",
  "enviar",
  "acha",
  "achar",
  "encontra",
  "encontrar",
  "procura",
  "procurar",
  "localiza",
  "localizar",
  "busca",
  "buscar",
  "me",
  "minha",
  "meu",
  "favor",
  "por",
  "para",
  "com",
  "sobre",
  "sabe",
  "poderia",
  "pode",
  "consegue",
  "conseguir",
  "seria",
  "ser",
  "esta",
  "está",
  "ta",
  "tá",
  "entrou",
  "saiu",
  "chegou",
  "falou",
  "disse",
  "mandou",
  "viu",
  "conhece",
  "conheceu",
  "era",
  "foi",
  "cara",
  "garota",
  "garoto",
  "menina",
  "menino",
  "moleque",
  "moleca",
  "sujeito",
  "aquela",
  "aquele",
  "essa",
  "esse",
  "isso",
]);

const SOCIAL_INTENT =
  /\b(?:instagram|insta|perfil|redes?\s+socia(?:l|is)|link\s+(?:do|da|de)\s+imvu|imvu\s+(?:do|da|de)|quem\s+[ée]|localiza(?:r)?|acha(?:r)?|encontra(?:r)?|procura(?:r)?|me\s+(?:manda|passa|envia))(?![\p{L}\p{N}_])/iu;

const INSTAGRAM_GENERIC = new Set([
  "instagram",
  "popular",
  "explore",
  "reel",
  "reels",
  "stories",
  "accounts",
  "directory",
  "about",
  "legal",
  "privacy",
  "terms",
  "developer",
  "developers",
  "api",
  "topics",
  "tv",
  "igtv",
  "shopping",
  "creators",
  "business",
  "help",
  "web",
  "www",
  "share",
  "sharee",
  "profile",
  "login",
  "signup",
]);

const DEFAULT_MODEL = "gemini-1.5-flash";
const FALLBACK_MODELS = [
  "gemini-flash-lite-latest",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
];
const REQUEST_TIMEOUT_MS = Math.max(
  5_000,
  Number(process.env.GEMINI_TIMEOUT_MS) || 15_000
);
const MAX_TRANSIENT_ATTEMPTS = 2;
const AI_MIN_INTERVAL_MS = Math.max(
  2_000,
  Number(process.env.GEMINI_MIN_INTERVAL_MS) || 4_500
);
const MAX_HISTORY_MESSAGES = 10; // 5 interações (user + model)
const TOOL_NAME = "pesquisar_na_internet";
const TAVILY_URL = "https://api.tavily.com/search";
const TAVILY_CACHE_TTL = 5 * 60_000;

const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
const configuredModel = String(process.env.GEMINI_MODEL || "").trim();
const MODEL_CANDIDATES = [
  ...new Set([configuredModel || DEFAULT_MODEL, ...FALLBACK_MODELS].filter(Boolean)),
];
const tavilyKey = String(process.env.TAVILY_API_KEY || "").trim();

const isPlaceholderKey =
  !apiKey || /^cole_sua_chave_aqui$/i.test(apiKey) || /^sua_chave/i.test(apiKey);
const isPlaceholderTavily =
  !tavilyKey ||
  /^cole_sua_chave_aqui$/i.test(tavilyKey) ||
  /^sua_chave/i.test(tavilyKey);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let client = null;
const models = new Map();
let activeModelIndex = 0;
let warnedMissingKey = false;

let nextAiSlotAt = 0;
async function waitForAiSlot() {
  const now = Date.now();
  const wait = Math.max(0, nextAiSlotAt - now);
  nextAiSlotAt = Math.max(now, nextAiSlotAt) + AI_MIN_INTERVAL_MS;
  if (wait > 0) await sleep(wait);
}

const TOOLS = [
  {
    functionDeclarations: [
      {
        name: TOOL_NAME,
        description:
          "Use esta ferramenta quando o usuário pedir para pesquisar algo atual, como notícias, preços de créditos, promoções do IMVU, redes sociais, perfil de alguém ou qualquer informação em tempo real.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            query: {
              type: SchemaType.STRING,
              description: "Texto da busca na internet",
            },
          },
          required: ["query"],
        },
      },
      {
        name: SOCIAL_TOOL_NAME,
        description:
          "Use quando o usuário pedir o Instagram, redes sociais ou o perfil do IMVU de um nick. Retorna o link oficial do IMVU, os @handles do Instagram encontrados e os resultados da busca.",
        parameters: {
          type: SchemaType.OBJECT,
          properties: {
            nick: {
              type: SchemaType.STRING,
              description: "Nick ou nome da pessoa a ser pesquisada",
            },
          },
          required: ["nick"],
        },
      },
    ],
  },
];

export function isGeminiConfigured() {
  return !isPlaceholderKey;
}

export function isTavilyConfigured() {
  return !isPlaceholderTavily;
}

export function geminiModelName() {
  return MODEL_CANDIDATES[activeModelIndex] || DEFAULT_MODEL;
}

function getClient() {
  if (!client) client = new GoogleGenerativeAI(apiKey);
  return client;
}

function getModel(index, systemInstruction = SYSTEM_PROMPT) {
  const name = MODEL_CANDIDATES[index];
  if (!name) return null;

  // Prompt base fica em cache. O prompt dinamico (sala + radar) muda a cada
  // mensagem, então é criado na hora para não vazar memória.
  if (systemInstruction !== SYSTEM_PROMPT) {
    return getClient().getGenerativeModel({
      model: name,
      systemInstruction,
      tools: TOOLS,
      generationConfig: {
        temperature: 0.9,
        topP: 0.95,
        maxOutputTokens: 250,
      },
    });
  }

  if (!models.has(name)) {
    models.set(
      name,
      getClient().getGenerativeModel({
        model: name,
        systemInstruction: SYSTEM_PROMPT,
        tools: TOOLS,
        generationConfig: {
          temperature: 0.9,
          topP: 0.95,
          maxOutputTokens: 250,
        },
      })
    );
  }
  return models.get(name);
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Gemini timeout (${ms}ms)`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function sendWithRetry(sendFn) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_TRANSIENT_ATTEMPTS; attempt += 1) {
    try {
      await waitForAiSlot();
      return await withTimeout(sendFn(), REQUEST_TIMEOUT_MS);
    } catch (error) {
      lastError = error;
      const message = error?.message || String(error);
      if (/\b429\b|quota|resource exhausted|rate limit/i.test(message)) throw error;
      if (/\b404\b|not found|does not exist|not supported|unsupported/i.test(message)) {
        throw error;
      }
      const transient = /\b503\b|high demand|unavailable|overloaded|timeout/i.test(
        message
      );
      if (transient && attempt < MAX_TRANSIENT_ATTEMPTS) {
        await sleep(900 * attempt);
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

function normalizar(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function encurtar(value, max) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Monte o System Prompt do Guardião com o contexto ao vivo da sala e,
 * quando houver, o resultado do radar sobre alguém fora dela.
 */
export function buildSystemPrompt(
  contextoDaSala = null,
  contextoDoRadar = "",
  contextoSocial = ""
) {
  const room =
    contextoDaSala && typeof contextoDaSala === "object"
      ? contextoDaSala
      : null;
  // Aceita também um contexto de sala já formatado em texto.
  const roomText =
    typeof contextoDaSala === "string"
      ? encurtar(contextoDaSala, 1_400)
      : "";

  const roomName = encurtar(room?.name, 80) || "uma sala";
  const owner = encurtar(room?.owner, 60) || "desconhecido";
  const roomId = encurtar(room?.roomId, 32);
  const occupants = Array.isArray(room?.occupants)
    ? room.occupants
        .map((name) => encurtar(name, 40))
        .filter(Boolean)
        .slice(0, 40)
    : [];
  const countValue = Number(room?.count);
  const count = Number.isFinite(countValue)
    ? Math.max(0, Math.trunc(countValue))
    : occupants.length;

  const privacyRaw = normalizar(room?.privacy);
  const privacy =
    privacyRaw === "private"
      ? "privada"
      : privacyRaw === "public"
        ? "pública"
        : "";

  const radar = encurtar(contextoDoRadar, 1_400);
  const social = encurtar(contextoSocial, 3_400);

  const contexto = room
    ? [
        `Contexto em tempo real: você é o Guardião da sala "${roomName}" do IMVU. O dono é ${owner}. Pessoas agora: ${
          occupants.length ? occupants.join(", ") : "ninguém além de você"
        }. Total: ${count}.`,
        roomId ? `ID da sala: ${roomId}.` : "",
        privacy ? `Tipo: sala ${privacy}.` : "",
      ]
        .filter(Boolean)
        .join(" ")
    : "";

  const parts = [SYSTEM_PROMPT];
  if (contexto) parts.push(contexto);
  else if (roomText) parts.push(`Contexto da sala: ${roomText}`);

  if (radar) {
    parts.push(`Contexto do radar (pessoas fora da sala): ${radar}`);
  }

  if (social) {
    parts.push(`Contexto de busca de perfil/redes sociais:\n${social}`);
  }

  if (contexto || roomText || radar) {
    parts.push(
      "Se o usuário perguntar 'quem tá aqui' ou sobre a sala, use o contexto da sala acima. Se perguntar sobre alguém que NÃO está na sala (ex: 'onde está o ir0ni?'), responda usando o contexto do radar enviado. Aja de forma natural, como se você soubesse de tudo. Nunca diga que recebeu um contexto do sistema nem cite IDs internos a menos que o usuário peça."
    );
  }

  if (social) {
    parts.push(SOCIAL_SYSTEM_RULES);
  }

  return parts.join("\n\n");
}

function respostaDataHora(textoUsuario) {
  const normalized = normalizar(textoUsuario);
  const asksDate = /que dia e hoje|hoje e que dia|qual (e )?a data|data de hoje/.test(
    normalized
  );
  const asksTime = /que horas sao|que hora e/.test(normalized);
  if (!asksDate && !asksTime) return "";

  const now = new Date();
  const date = new Intl.DateTimeFormat("pt-BR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "America/Sao_Paulo",
  }).format(now);
  const time = new Intl.DateTimeFormat("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Sao_Paulo",
  }).format(now);

  if (asksDate && asksTime) {
    return `Hoje é ${date}, agora são ${time} (horário de Brasília).`;
  }
  if (asksDate) return `Hoje é ${date}.`;
  return `Agora são ${time} (horário de Brasília).`;
}

function sanitizeReply(value) {
  let text = String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^guardi[aã]o:\s*/i, "")
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .trim();

  if (!text) return "";

  const sentences = text.match(/[^.!?]+[.!?]+(?:["')\]]+)?/g);
  if (sentences && sentences.length > 3) {
    text = sentences.slice(0, 3).join(" ").trim();
  }

  if (text.length > 300) {
    const cut = text.slice(0, 300);
    const lastStop = Math.max(
      cut.lastIndexOf(". "),
      cut.lastIndexOf("! "),
      cut.lastIndexOf("? ")
    );
    text = lastStop > 60 ? cut.slice(0, lastStop + 1).trim() : cut.trim();
  }

  return text.replace(/\s+/g, " ").trim();
}

function pediuPesquisa(texto) {
  return /\b(pesquise|pesquisar|procure|busque|promo[cç][aã]o|promo[cç][oõ]es|pre[cç]o|not[ií]cia|not[ií]cias|o que est[aá] acontecendo|internet|tavily)\b/i.test(
    String(texto || "")
  );
}

// ---------------- memória curta por usuário ----------------

const historico = new Map();

function chaveUsuario(userId) {
  return String(userId || "anon");
}

function getHistorico(userId) {
  return (historico.get(chaveUsuario(userId)) || []).slice(-MAX_HISTORY_MESSAGES);
}

function salvarHistorico(userId, textoUsuario, resposta) {
  const key = chaveUsuario(userId);
  const previous = getHistorico(key);
  const updated = [
    ...previous,
    { role: "user", parts: [{ text: textoUsuario }] },
    { role: "model", parts: [{ text: resposta }] },
  ].slice(-MAX_HISTORY_MESSAGES);
  historico.set(key, updated);
  if (historico.size > 200) {
    const oldest = historico.keys().next().value;
    if (oldest) historico.delete(oldest);
  }
}

export function limparHistorico(userId) {
  if (userId === undefined) {
    historico.clear();
    return;
  }
  historico.delete(chaveUsuario(userId));
}

// ---------------- Tavily ----------------

const searchCache = new Map();

function formatarResultadosTavily(data) {
  const results = Array.isArray(data?.results) ? data.results.slice(0, 3) : [];
  const partes = [];
  if (data?.answer) partes.push(`Resumo: ${String(data.answer).trim()}`);
  for (let index = 0; index < results.length; index += 1) {
    const item = results[index] || {};
    const title = String(item.title || "Resultado").replace(/\s+/g, " ").trim();
    const content = String(item.content || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);
    const url = String(item.url || "").trim();
    partes.push(`${index + 1}. ${title}${url ? ` (${url})` : ""}\n${content}`);
  }
  return partes.join("\n\n").slice(0, 2200);
}

export async function pesquisarNaInternet(query) {
  const q = String(query || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  if (!q || !isTavilyConfigured()) return "";

  const cacheKey = q.toLowerCase();
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.at < TAVILY_CACHE_TTL) return cached.text;

  const body = {
    query: q,
    search_depth: "basic",
    include_answer: false,
    max_results: 3,
  };

  try {
    let response = await axios.post(TAVILY_URL, body, {
      timeout: 15_000,
      validateStatus: () => true,
      headers: {
        Authorization: `Bearer ${tavilyKey}`,
        "Content-Type": "application/json",
      },
    });

    // Compatibilidade com o formato antigo (chave no corpo).
    if (response.status === 401 || response.status === 403) {
      response = await axios.post(
        TAVILY_URL,
        { ...body, api_key: tavilyKey },
        {
          timeout: 15_000,
          validateStatus: () => true,
          headers: { "Content-Type": "application/json" },
        }
      );
    }

    if (response.status < 200 || response.status >= 300) {
      console.warn(`[ai] Tavily respondeu HTTP ${response.status}`);
      return "";
    }

    const text = formatarResultadosTavily(response.data || {});
    if (text) {
      searchCache.set(cacheKey, { at: Date.now(), text });
      if (searchCache.size > 50) {
        const oldest = searchCache.keys().next().value;
        if (oldest) searchCache.delete(oldest);
      }
    }
    return text;
  } catch (error) {
    console.warn(`[ai] Tavily falhou: ${error?.message || error}`);
    return "";
  }
}

// ---------------- perfil / redes sociais ----------------

/**
 * Detecta pedidos de identidade/redes sociais e devolve o nick alvo.
 * "quem é lsaory", "acha o instagram da Maria", "me manda o link do imvu do Joao".
 */
export function detectarBuscaSocial(texto) {
  const raw = String(texto ?? "").trim();
  if (!raw || raw.startsWith("!")) return "";
  if (!SOCIAL_INTENT.test(raw)) return "";

  const semUrls = raw.replace(/https?:\/\/\S+/gi, " ");
  const tokens = semUrls.match(/@?[\p{L}\p{N}_.-]{2,32}/giu) || [];
  for (let index = tokens.length - 1; index >= 0; index -= 1) {
    const token = tokens[index]
      .replace(/^@+/, "")
      .replace(/[.,!?;:]+$/, "")
      .trim();
    if (token.length < 2) continue;
    if (SOCIAL_STOPWORDS.has(normalizar(token))) continue;
    return token.slice(0, 64);
  }
  return "";
}

/** Extrai @handles do Instagram a partir das URLs devolvidas pela busca. */
export function extrairInstagram(texto) {
  const found = new Set();
  const regex =
    /(?:instagram\.com|instagr\.am)\/([A-Za-z0-9_.]{2,30})(?=[/?#"'\s]|$)/gi;
  let match;
  while ((match = regex.exec(String(texto || "")))) {
    const handle = String(match[1] || "").replace(/\.+$/, "");
    if (!handle) continue;
    found.add(handle);
    if (found.size >= 5) break;
  }
  return [...found];
}

function normalizarHandle(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function linkImvu(nick) {
  return `https://www.imvu.com/next/u/${encodeURIComponent(String(nick || "").trim())}/`;
}

/**
 * Busca Instagram + perfil IMVU. Retorna um contexto pronto para o Gemini
 * e os handles encontrados para o fallback sem IA.
 */
export async function buscarPerfilSocial(rawNick) {
  const nick = String(rawNick || "").replace(/^@+/, "").trim().slice(0, 64);
  if (!nick) return null;

  const link = linkImvu(nick);
  let buscaInstagram = "";
  let buscaImvu = "";

  if (isTavilyConfigured()) {
    [buscaInstagram, buscaImvu] = await Promise.all([
      pesquisarNaInternet(`${nick} instagram`).catch(() => ""),
      pesquisarNaInternet(`${nick} imvu perfil`).catch(() => ""),
    ]);
  }

  const allText = [buscaInstagram, buscaImvu].filter(Boolean).join("\n\n");
  const nickKey = normalizar(nick);
  const nickKeys = [
    ...new Set([nickKey, nickKey.replace(/\d+$/, "")].filter(Boolean)),
  ];
  const blocks = allText
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean);
  const relevantBlocks = blocks.filter((block) =>
    nickKeys.some((key) => normalizar(block).includes(key))
  );
  const searchText = relevantBlocks.join("\n\n").slice(0, 3_200);

  const nickHandle = normalizarHandle(nick);
  const handles = extrairInstagram(searchText)
    .filter((handle) => !INSTAGRAM_GENERIC.has(handle.toLowerCase()))
    .filter((handle) => {
      const key = normalizarHandle(handle);
      return (
        key === nickHandle ||
        key.startsWith(`${nickHandle}_`) ||
        key.startsWith(`${nickHandle}.`)
      );
    })
    .slice(0, 3);

  const parts = [
    `Alvo da busca: ${nick}`,
    `Link oficial do perfil IMVU: ${link}`,
  ];
  if (handles.length) {
    parts.push(
      `Instagram encontrado: ${handles
        .map((handle) => `@${handle} (https://instagram.com/${handle})`)
        .join(", ")}`
    );
  } else {
    parts.push("Instagram: não encontrado nos resultados da busca.");
  }
  if (searchText) {
    parts.push(`Resultados da busca na internet:\n${searchText}`);
  } else {
    parts.push("Busca na internet indisponível ou sem resultados.");
  }

  return {
    nick,
    link,
    handles,
    searchText,
    context: parts.join("\n"),
  };
}

function respostaSocialFallback(nick, social) {
  const link = social?.link || linkImvu(nick);
  const handle = social?.handles?.[0];
  if (handle) {
    return `🔍 Pesquisei sobre ${nick}! Perfil no IMVU: ${link} · Instagram: @${handle} (https://instagram.com/${handle})`;
  }
  return `🔍 Pesquisei sobre ${nick}! Perfil no IMVU: ${link} · Não achei o Instagram.`;
}

// ---------------- resposta ----------------

export async function gerarResposta(
  textoUsuario,
  contextoDaSala = null,
  contextoDoRadar = "",
  userId = "anon"
) {
  // Compatibilidade com a assinatura antiga gerarResposta(texto, userId).
  let userKey = userId;
  let salaContexto = contextoDaSala;
  let radarContexto = contextoDoRadar;
  if (typeof contextoDaSala === "string" && arguments.length === 2) {
    userKey = contextoDaSala;
    salaContexto = null;
    radarContexto = "";
  }

  const texto = String(textoUsuario ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
  if (!texto) return "";

  const dataHora = respostaDataHora(texto);
  if (dataHora) {
    salvarHistorico(userKey, texto, dataHora);
    return dataHora;
  }

  // Intenção de perfil/redes sociais: busca o Instagram + link do IMVU
  // antes de chamar o Gemini. Se a busca falhar, o link do IMVU ainda vai.
  const alvoSocial = detectarBuscaSocial(texto);
  let socialData = null;
  if (alvoSocial) {
    socialData = await withTimeout(
      buscarPerfilSocial(alvoSocial),
      15_000
    ).catch(() => null);
  }
  const socialContext = socialData?.context || "";
  const fallbackSocial = () => {
    const resposta = sanitizeReply(
      respostaSocialFallback(alvoSocial, socialData)
    );
    if (resposta) salvarHistorico(userKey, texto, resposta);
    return resposta;
  };

  if (!isGeminiConfigured()) {
    if (alvoSocial) return fallbackSocial();
    if (!warnedMissingKey) {
      console.warn(
        "[ai] GEMINI_API_KEY ausente ou ainda com o placeholder; o Guardiao nao vai responder ate configurar."
      );
      warnedMissingKey = true;
    }
    return "";
  }

  const history = getHistorico(userKey);
  const explicitSearch = pediuPesquisa(texto);
  const systemInstruction = buildSystemPrompt(
    salaContexto,
    radarContexto,
    socialContext
  );
  let lastError = null;

  for (let index = activeModelIndex; index < MODEL_CANDIDATES.length; index += 1) {
    const model = getModel(index, systemInstruction);
    if (!model) continue;

    try {
      let contents = [
        ...history,
        { role: "user", parts: [{ text: texto }] },
      ];
      let result = await sendWithRetry(() => model.generateContent({ contents }));
      let toolUsed = false;

      for (let round = 0; round < 2; round += 1) {
        const calls = result.response.functionCalls?.() || [];
        if (!calls.length) break;
        const modelContent = result.response.candidates?.[0]?.content;
        if (!modelContent) break;
        toolUsed = true;

        const parts = [];
        for (const call of calls) {
          if (call.name === TOOL_NAME) {
            const query = String(call.args?.query || texto)
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 200);
            const web = await pesquisarNaInternet(query).catch(() => "");
            parts.push({
              functionResponse: {
                name: call.name,
                response: web
                  ? { resultados: web }
                  : { erro: "Busca na internet indisponivel no momento." },
              },
            });
            continue;
          }

          if (call.name === SOCIAL_TOOL_NAME) {
            const nick = String(call.args?.nick || alvoSocial || texto)
              .replace(/^@+/, "")
              .trim()
              .slice(0, 64);
            const social = await buscarPerfilSocial(nick).catch(() => null);
            parts.push({
              functionResponse: {
                name: call.name,
                response: social
                  ? { contexto: social.context }
                  : { erro: "Busca social indisponivel no momento." },
              },
            });
          }
        }
        if (!parts.length) break;
        contents = [...contents, modelContent, { role: "user", parts }];
        result = await sendWithRetry(() => model.generateContent({ contents }));
      }

      // Fallback: se o usuário pediu busca e o modelo não chamou a tool.
      if (explicitSearch && !toolUsed) {
        const web = await pesquisarNaInternet(texto).catch(() => "");
        if (web) {
          contents = [
            ...contents,
            {
              role: "user",
              parts: [
                {
                  text: `Resultados da busca na internet:\n${web}\n\nResponda ao usuário usando esses resultados, em até 3 frases.`,
                },
              ],
            },
          ];
          result = await sendWithRetry(() => model.generateContent({ contents }));
        }
      }

      const reply = sanitizeReply(result.response.text?.() || "");
      if (!reply) throw new Error("Gemini retornou resposta vazia");

      let finalReply = reply;
      if (
        alvoSocial &&
        socialData?.link &&
        !finalReply.includes(socialData.link)
      ) {
        const sufixo = ` Perfil no IMVU: ${socialData.link}`;
        const base = finalReply
          .slice(0, Math.max(0, 300 - sufixo.length))
          .trim();
        finalReply = `${base}${sufixo}`;
      }

      activeModelIndex = index;
      salvarHistorico(userKey, texto, finalReply);
      return finalReply;
    } catch (error) {
      lastError = error;
      const message = error?.message || String(error);

      if (/\b429\b|quota|resource exhausted|rate limit/i.test(message)) {
        console.warn(`[ai] quota/limite do Gemini atingido: ${message.slice(0, 180)}`);
        if (alvoSocial) return fallbackSocial();
        throw new Error(`Gemini sem quota no momento: ${message}`);
      }

      const modelMissing =
        /\b404\b|not found|does not exist|not supported|unsupported/i.test(message);
      if (modelMissing && index + 1 < MODEL_CANDIDATES.length) {
        console.warn(
          `[ai] modelo ${MODEL_CANDIDATES[index]} indisponivel; tentando ${MODEL_CANDIDATES[index + 1]}`
        );
        continue;
      }

      console.warn(`[ai] Gemini falhou (${MODEL_CANDIDATES[index]}): ${message}`);
      if (alvoSocial) return fallbackSocial();
      throw error;
    }
  }

  if (alvoSocial) return fallbackSocial();
  throw new Error(
    `Gemini indisponivel: ${lastError?.message || "erro desconhecido"}`
  );
}

// ---------------- fofoca do detetive ----------------

const FOFOCA_PROMPT =
  "Você é o Detetive, um bot fofoqueiro e dramático de uma sala do IMVU. Gere UMA mensagem curta (no máximo 2 frases), engraçada e dramática, avisando que o alvo entrou na sala. Obrigatoriamente destaque o tipo da sala (My Room, privada ou pública) e, se houver outras pessoas, diga com quem o alvo está usando os nomes fornecidos. Exemplo de tom: '🚨 Ele tá no privado com a Maria!'. Use no máximo 2 emojis (🕵️, 👀, 🚨). Não invente nomes de pessoas que não foram fornecidos. Responda apenas com a mensagem, sem explicações.";

const fofocaModels = new Map();

function getFofocaModel(index) {
  const name = MODEL_CANDIDATES[index];
  if (!name) return null;
  const key = `${name}:fofoca`;
  if (!fofocaModels.has(key)) {
    fofocaModels.set(
      key,
      getClient().getGenerativeModel({
        model: name,
        systemInstruction: FOFOCA_PROMPT,
        generationConfig: {
          temperature: 1.0,
          topP: 0.95,
          maxOutputTokens: 140,
        },
      })
    );
  }
  return fofocaModels.get(key);
}

function sanitizeFofoca(value) {
  let text = String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .trim();
  if (!text) return "";

  const sentences = text.match(/[^.!?]+[.!?]+(?:["')\]]+)?/g);
  if (sentences && sentences.length > 2) {
    text = sentences.slice(0, 2).join(" ").trim();
  }
  if (text.length > 220) text = text.slice(0, 220).trim();
  return text.replace(/\s+/g, " ").trim();
}

export async function gerarFofoca({ alvo, sala, privada, ocupantes, tipo } = {}) {
  const nome = String(alvo || "O alvo").trim() || "O alvo";
  const roomName = String(sala || "uma sala").trim() || "uma sala";
  const tipoSala =
    String(tipo || (privada ? "Privada" : "Pública")).trim() || "Sala";
  const people = Array.isArray(ocupantes)
    ? ocupantes.map((item) => String(item || "").trim()).filter(Boolean).slice(0, 5)
    : [];
  const onde =
    tipoSala === "My Room"
      ? "no My Room"
      : privada
        ? "no privado"
        : `na sala ${roomName}`;
  const com = people.length ? ` com ${people.join(", ")}` : "";
  const fallback = `🕵️ ${nome} entrou ${onde}${com}! 👀`;

  if (!isGeminiConfigured()) return fallback;

  const prompt = `Alvo: ${nome}\nSala: ${roomName}\nTipo: ${tipoSala}\nPrivada: ${
    privada ? "sim" : "nao"
  }\nOutras pessoas: ${
    people.length ? people.join(", ") : "ninguem identificado"
  }`;

  let lastError = null;
  for (let index = activeModelIndex; index < MODEL_CANDIDATES.length; index += 1) {
    try {
      const model = getFofocaModel(index);
      if (!model) continue;
      const result = await sendWithRetry(() => model.generateContent(prompt));
      const text = sanitizeFofoca(result.response.text?.() || "");
      if (text) {
        activeModelIndex = index;
        return text;
      }
    } catch (error) {
      lastError = error;
      const message = error?.message || String(error);
      const modelMissing =
        /\b404\b|not found|does not exist|not supported|unsupported/i.test(message);
      if (modelMissing && index + 1 < MODEL_CANDIDATES.length) continue;
      break;
    }
  }

  console.warn(
    `[ai] fofoca via Gemini indisponivel; usando fallback: ${
      lastError?.message || "sem resposta"
    }`
  );
  return fallback;
}

// ---------------- anti-spam ----------------

const COOLDOWN_MS = Math.max(
  1_000,
  Number(process.env.GUARDIAN_COOLDOWN_MS) || 5_000
);

const lastReplyAt = new Map();

export function podeResponder(userId, now = Date.now()) {
  const key = String(userId || "");
  if (!key) return true;
  const last = lastReplyAt.get(key);
  if (last === undefined) return true;
  return now - last >= COOLDOWN_MS;
}

export function registrarResposta(userId, now = Date.now()) {
  const key = String(userId || "");
  if (!key) return;
  lastReplyAt.set(key, now);
  if (lastReplyAt.size > 500) {
    const oldest = lastReplyAt.keys().next().value;
    if (oldest) lastReplyAt.delete(oldest);
  }
}

export function resetCooldowns() {
  lastReplyAt.clear();
}

export { COOLDOWN_MS };

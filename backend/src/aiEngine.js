import "dotenv/config";
import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import axios from "axios";
import OpenAI from "openai";
import { RADAR_STOPWORDS } from "./commandRouter.js";

/**
 * Cérebro do Guardião:
 * - NVIDIA NIM (Nemotron) via API compatível com OpenAI.
 * - Memória curta por usuário (últimas 5 interações).
 * - Tavily para busca na internet em tempo real.
 * - Cooldown de 5 s por pessoa e throttle global entre chamadas à IA.
 */

const SYSTEM_PROMPT =
  "Você é o Guardião, um assistente de IA super inteligente em uma sala do IMVU. Você é amigável, engraçado e conversa sobre qualquer assunto. Você tem memória do que foi falado. A mensagem do usuário já foi dirigida a você; responda diretamente, sem perguntar se deve responder. Responda sempre em português do Brasil, de forma natural, direta e curta (máximo 3 frases). Não explique seu raciocínio nem peça confirmação. Sempre que souber o nome de quem está falando, use o nome na resposta. Nunca invente links de perfil: use exatamente os links fornecidos no contexto da sala. Não mencione a sala ou o IMVU a menos que o usuário pergunte. Use a data e hora atuais informadas no contexto para interpretar 'hoje', 'amanhã', 'próximo' e calcular prazos; quando a pergunta envolver quantos dias faltam, calcule a partir da data atual e não copie contagens de dias dos resultados da web. Quando o contexto da web (Tavily) for fornecido, use os dados mais recentes dele e ignore informações antigas do seu treinamento; se o contexto contradisser o que você sabe, siga o contexto. Só diga que pesquisou/consultou a internet quando o contexto da web estiver presente. Ao usar o contexto da web, cite a fonte com o link exato copiado de um dos resultados, no formato 'Fonte: https://...'; nunca invente, encurte ou complete uma URL. Quando o contexto da web NÃO estiver presente, responda com o seu próprio conhecimento e com a memória da conversa. Se perguntarem o que foi falado antes, use o histórico da conversa e não diga que precisaria pesquisar. Nunca invente fatos, datas, feriados, preços ou notícias: se a busca falhar ou não tiver a informação, avise.";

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
  "dessa",
  "desse",
  "desta",
  "deste",
  "nessa",
  "nesse",
  "nesta",
  "neste",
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

const DEFAULT_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";
// Chat de sala não pode esperar 90s: o usuário desiste e o bot parece morto.
// 30s para a tentativa com raciocínio e 15s para a resposta rápida sem thinking.
const REQUEST_TIMEOUT_MS = Math.max(
  10_000,
  Number(process.env.NVIDIA_TIMEOUT_MS) || 30_000
);
const FAST_TIMEOUT_MS = Math.max(
  8_000,
  Number(process.env.NVIDIA_FAST_TIMEOUT_MS) || 15_000
);
const MAX_TRANSIENT_ATTEMPTS = 1;
const AI_MIN_INTERVAL_MS = Math.max(
  2_000,
  Number(process.env.NVIDIA_MIN_INTERVAL_MS) || 4_500
);
const MAX_HISTORY_MESSAGES = 10; // 5 interações (user + assistant)
const MAX_RESPONSE_TOKENS = 1_024;
const REASONING_BUDGET = 512;
// Quando a NVIDIA cai, o bot responde algo curto em vez de ficar mudo.
// O circuito abre por 45s para não pendurar cada mensagem em um timeout.
const AI_DOWN_COOLDOWN_MS = 45_000;
const FALLBACK_LINES = [
  "Deu um branco aqui 😅 me chama de novo em instantes?",
  "Minha cabeça travou agora 😵‍💫 tenta de novo daqui a pouco?",
  "Opa, me perdi no meio da frase 😅 repete pra mim?",
];
let aiDownUntil = 0;
let fallbackIndex = 0;
const FOFOCA_MAX_TOKENS = 2_048;
const FOFOCA_REASONING_BUDGET = 512;
const TAVILY_URL = "https://api.tavily.com/search";
const TAVILY_CACHE_TTL = 5 * 60_000;

// O .env e a fonte da verdade para a IA. Variaveis globais antigas do Windows
// (ex.: NVIDIA_API_KEY de outra conta) nao devem sobrescrever o arquivo.
// Isso afeta apenas as chaves da IA; o resto do ambiente fica intacto.
try {
  const envPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    ".env"
  );
  const parsed = dotenv.parse(fs.readFileSync(envPath));
  for (const key of [
    "NVIDIA_API_KEY",
    "NVIDIA_MODEL",
    "TAVILY_API_KEY",
    "NVIDIA_TIMEOUT_MS",
    "NVIDIA_MIN_INTERVAL_MS",
  ]) {
    const value = String(parsed[key] ?? "").trim();
    if (value) process.env[key] = value;
  }
} catch {
  /* .env opcional em producao */
}

const apiKey = String(process.env.NVIDIA_API_KEY || "").trim();
const configuredModel = String(process.env.NVIDIA_MODEL || "").trim();
const tavilyKey = String(process.env.TAVILY_API_KEY || "").trim();

const isPlaceholderKey =
  !apiKey ||
  /^cole_sua_chave_aqui$/i.test(apiKey) ||
  /^sua_chave/i.test(apiKey) ||
  /sua_chave_nova_aqui/i.test(apiKey);
const isPlaceholderTavily =
  !tavilyKey ||
  /^cole_sua_chave_aqui$/i.test(tavilyKey) ||
  /^sua_chave/i.test(tavilyKey);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let client = null;
let warnedMissingKey = false;

let nextAiSlotAt = 0;
async function waitForAiSlot() {
  const now = Date.now();
  const wait = Math.max(0, nextAiSlotAt - now);
  nextAiSlotAt = Math.max(now, nextAiSlotAt) + AI_MIN_INTERVAL_MS;
  if (wait > 0) await sleep(wait);
}

function logLine(level, message) {
  const text = String(message ?? "");
  if (!text) return;
  const line = `[ai] ${text}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

export function isAiConfigured() {
  return !isPlaceholderKey;
}

export function isTavilyConfigured() {
  return !isPlaceholderTavily;
}

export function aiModelName() {
  return configuredModel || DEFAULT_MODEL;
}

function getClient() {
  if (!client) {
    client = new OpenAI({
      baseURL: "https://integrate.api.nvidia.com/v1",
      apiKey,
    });
  }
  return client;
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`NVIDIA timeout (${ms}ms)`)), ms);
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
      const status = Number(error?.status || error?.response?.status || 0);
      if (
        status === 429 ||
        /\b429\b|quota|resource exhausted|rate limit/i.test(message)
      ) {
        throw error;
      }
      if (
        status === 404 ||
        /\b404\b|not found|does not exist|not supported|unsupported/i.test(message)
      ) {
        throw error;
      }
      const transient =
        status >= 500 ||
        /\b5\d\d\b|high demand|unavailable|overloaded|timeout|fetch failed|ECONNRESET|ETIMEDOUT/i.test(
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

function dataHoraAtual() {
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
  const short = new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "America/Sao_Paulo",
  }).format(now);
  return { date, time, short };
}

/**
 * Monte o System Prompt do Guardião com o contexto ao vivo da sala e,
 * quando houver, o resultado do radar sobre alguém fora dela.
 */
export function buildSystemPrompt(
  contextoDaSala = null,
  contextoDoRadar = "",
  contextoSocial = "",
  nomeUsuario = ""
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
  const roomLink = /^\d+-\d+$/.test(roomId)
    ? `https://www.imvu.com/next/chat/room-${roomId}/`
    : "";
  const occupants = Array.isArray(room?.occupants)
    ? room.occupants
        .map((name) => encurtar(name, 40))
        .filter(Boolean)
        .slice(0, 40)
    : [];
  const people = Array.isArray(room?.people) ? room.people : [];
  const profileByName = new Map();
  for (const person of people) {
    const username = encurtar(person?.username, 40);
    const displayName = encurtar(person?.displayName || username, 40);
    const profileUrl = String(
      person?.profileUrl || (username ? linkImvu(username) : "")
    ).trim();
    const entry = { username, displayName, profileUrl };
    if (displayName) profileByName.set(normalizar(displayName), entry);
    if (username) profileByName.set(normalizar(username), entry);
  }
  const occupantsComLink = occupants.map((name) => {
    const person = profileByName.get(normalizar(name));
    return person?.profileUrl ? `${name} (${person.profileUrl})` : name;
  });
  const ownerLink =
    owner && owner !== "desconhecido" ? linkImvu(owner) : "";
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
        `Contexto em tempo real: você é o Guardião da sala "${roomName}" do IMVU. O dono é ${owner}${
          ownerLink ? ` (${ownerLink})` : ""
        }. Pessoas agora: ${
          occupantsComLink.length
            ? occupantsComLink.join(", ")
            : "ninguém além de você"
        }. Total: ${count}.`,
        roomId ? `ID da sala: ${roomId}.` : "",
        roomLink ? `Link da sala: ${roomLink}.` : "",
        privacy ? `Tipo: sala ${privacy}.` : "",
      ]
        .filter(Boolean)
        .join(" ")
    : "";

  const agora = dataHoraAtual();
  const parts = [
    SYSTEM_PROMPT,
    `Data e hora atuais: ${agora.date}, ${agora.time} (horário de Brasília). Use essa data como referência para "hoje", "amanhã", "próximo" e cálculos de datas.`,
  ];
  const falante = encurtar(nomeUsuario, 60);
  if (falante) {
    parts.push(
      `Quem está falando agora: ${falante}. Chame essa pessoa pelo nome na resposta.`
    );
  }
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
      "Se o usuário perguntar 'quem tá aqui' ou sobre a sala, use o contexto da sala acima. Se perguntar sobre alguém que NÃO está na sala (ex: 'onde está o ir0ni?'), responda usando o contexto do radar enviado. Para perguntas sobre o dono ou alguém da sala, use o nome e o link exatos do contexto; nunca invente ou copie um nick aleatório da frase. O link da sala é o que está no contexto: use-o quando o usuário quiser entrar. Aja de forma natural, como se você soubesse de tudo. Nunca diga que recebeu um contexto do sistema nem cite IDs internos a menos que o usuário peça."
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

  const { date, time } = dataHoraAtual();

  if (asksDate && asksTime) {
    return `Hoje é ${date}, agora são ${time} (horário de Brasília).`;
  }
  if (asksDate) return `Hoje é ${date}.`;
  return `Agora são ${time} (horário de Brasília).`;
}

// O Nemotron as vezes vaza o raciocinio em ingles dentro do proprio `content`
// (nao no reasoning_content). Isso ia direto para o chat do IMVU como
// "This is from Folha de SP, dated 11/13/26...". Detecta pelo marcador e
// refaz a resposta sem thinking; se ainda vazar, o sanitize corta.
const RACIOCINIO_VAZADO =
  /\b(?:this is from|which matches|the user[’'s]? (?:is|asks|wants|said)|i need to|i should|i will|let me|let[’']s (?:check|see|make)|thinking process|according to|the context|user asks|user input|we need to|i[’']m going to|it seems|wait,|actually,|dated\s+\d{1,2}\/\d{1,2}\/\d{2,4})\b/i;

function temVazamentoRaciocinio(value) {
  return RACIOCINIO_VAZADO.test(String(value || ""));
}

function limparVazamentoRaciocinio(value) {
  let out = String(value || "").trim();
  if (!out) return "";
  const marca = RACIOCINIO_VAZADO.exec(out);
  if (marca && marca.index > 0) out = out.slice(0, marca.index).trim();
  else if (marca) out = "";

  if (out.length < 25) {
    // Content comecou no meio do raciocinio: aproveita as frases que estao
    // claramente em portugues (acento ou palavra PT) e ignora o resto.
    const frases = String(value || "")
      .split(/(?<=[.!?])\s+/)
      .map((f) => f.trim())
      .filter(
        (f) =>
          f &&
          !RACIOCINIO_VAZADO.test(f) &&
          /[ãõçáéíóúâêôà]/i.test(f)
      );
    out = frases.slice(-3).join(" ").trim();
  }
  return out;
}

function sanitizeReply(value) {
  let text = limparVazamentoRaciocinio(value)
    .replace(/\s+/g, " ")
    .trim()
    // O chat do IMVU e texto puro: markdown apareceria como asterisco/backtick.
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|\s)\*([^*]+)\*(?=\s|$)/g, "$1$2")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^guardi[aã]o:\s*/i, "")
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .trim();

  if (!text) return "";

  const sentences = text.match(/[^.!?]+[.!?]+(?:["')\]]+)?/g);
  if (sentences && sentences.length > 4) {
    text = sentences.slice(0, 4).join(" ").trim();
  }

  if (text.length > 360) {
    const cut = text.slice(0, 360);
    const lastStop = Math.max(
      cut.lastIndexOf(". "),
      cut.lastIndexOf("! "),
      cut.lastIndexOf("? ")
    );
    text = lastStop > 60 ? cut.slice(0, lastStop + 1).trim() : cut.trim();
  }

  return text.replace(/\s+/g, " ").trim();
}

function respostaFallbackRapida() {
  const text = FALLBACK_LINES[fallbackIndex % FALLBACK_LINES.length];
  fallbackIndex += 1;
  return text;
}

function pediuPesquisa(texto) {
  const t = String(texto || "");
  const trim = t.trim();
  if (
    /\b(pesquise|pesquisar|procure|busque|promo[cç][aã]o|promo[cç][oõ]es|pre[cç]o|not[ií]cia|not[ií]cias|o que est[aá] acontecendo|internet|tavily)\b/i.test(
      t
    )
  ) {
    return true;
  }

  // Conversa casual nao precisa de busca.
  if (
    /^(oi|ol[aá]|hey|salve|bom dia|boa tarde|boa noite|tudo bem|como voc[eê] (est[aá]|vai)|quem [eé] voc[eê])\b/i.test(
      trim
    )
  ) {
    return false;
  }

  // Pergunta sobre a propria conversa ou sobre a sala tem resposta na memoria
  // e no contexto. Buscar na internet aqui trazia resultado aleatorio (o
  // Tavily devolvia noticia de famoso para "o que eu perguntei antes?") e
  // ainda sobrescrevia o historico com lixo.
  const sobreConversa =
    /\b(perguntei|perguntou|falei|falou|disse|disse-me|respondeu|respondi|combinamos|anterior|antes disso|o que eu|vc (disse|falou)|voc[eê] (disse|falou)|quem (t[aá]|est[aá]) aqui|nesta sala|nessa sala|desta sala|dessa sala|da sala|t[aá] aqui)\b/i.test(
      t
    );
  if (sobreConversa) return false;

  // Perguntas factuais ("quem/qual/quando/onde/quanto/como/por que") e
  // assuntos que mudam rapido merecem contexto da internet, tipo ChatGPT.
  const perguntaFactual =
    /\?/.test(t) &&
    /\b(quem|qual|quais|quando|onde|quanto|quantos|quantas|como|por\s*que|porque|o\s+que|que\s+horas|que\s+dia)\b/i.test(
      t
    );
  const assuntoAtual =
    /\b(atual|atualmente|[uú]ltim[oa]s?|not[ií]cia|not[ií]cias|resultado|placar|jogo|elei[cç][aã]o|presidente|governo|pre[cç]o|cota[cç][aã]o|d[oó]lar|euro|bitcoin|clima|temperatura|estreia|lan[cç]amento)\b/i.test(
      t
    );

  return perguntaFactual || assuntoAtual;
}

const BOT_NAME_TOKENS = [
  process.env.BOT_USERNAME,
  String(process.env.BOT_EMAIL || "").split("@")[0],
]
  .flatMap((value) => {
    const name = String(value || "").trim();
    if (!name) return [];
    const base = name.replace(/\d+$/, "");
    return base && base !== name ? [name, base] : [name];
  })
  .filter(Boolean);

function limparConsultaPesquisa(texto) {
  let q = String(texto || "").replace(/https?:\/\/\S+/gi, " ");

  for (const name of BOT_NAME_TOKENS) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    q = q.replace(new RegExp(`\\b${escaped}\\b`, "gi"), " ");
  }

  q = q
    .replace(/\b(?:guardi[aã]o|guardiao)\b/gi, " ")
    .replace(
      /\b(?:pesquise|pesquisar|pesquisa|procure|procurar|busque|buscar|na internet|internet|tavily|por favor|pra mim|para mim|me|pode|poderia|consegue|conseguir)\b/gi,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();

  return q || String(texto || "").trim();
}

function montarConsultaPesquisa(texto) {
  const limpa = limparConsultaPesquisa(texto);
  const agora = dataHoraAtual();
  if (limpa.includes(agora.short)) return limpa;

  if (/\b(proxim[oa]|depois|a partir|seguinte)\b/i.test(limpa)) {
    return `${limpa} depois de ${agora.short}`;
  }

  if (
    /\b(hoje|agora|atual|quando|feriado|not[ií]cia|not[ií]cias|cota[cç][aã]o|pre[cç]o|data)\b/i.test(
      limpa
    )
  ) {
    return `${limpa} ${agora.short}`;
  }

  return limpa;
}

function perguntaDonoDaSala(texto) {
  const normalized = normalizar(texto);
  const matched =
    /\b(?:quem\s+e\s+(?:o|a)\s+(?:dono|dona|owner|host|criador|criadora)|(?:dono|dona|owner|host|criador|criadora)\s+(?:dessa|deste|desta|desse|da|do)\s+(?:sala|room|my\s+room|aqui))\b/i.test(
      normalized
    );
  if (!matched) return null;
  return { feminino: /\bdona\b/.test(normalized) };
}

/**
 * Respostas determinísticas para perguntas sobre a sala.
 * Evita que a IA invente ou troque o link do dono/ocupante.
 */
export function respostaDiretaDaSala(texto, contextoDaSala) {
  const room =
    contextoDaSala && typeof contextoDaSala === "object"
      ? contextoDaSala
      : null;
  if (!room) return "";

  const raw = String(texto || "").replace(/\s+/g, " ").trim();
  if (!raw) return "";
  const normalized = normalizar(raw);
  const owner = encurtar(room.owner, 60);
  const people = Array.isArray(room.people) ? room.people : [];

  const ownerQuestion = perguntaDonoDaSala(raw);
  if (ownerQuestion) {
    if (!owner) return "Não consegui identificar o dono desta sala agora.";
    const artigo = ownerQuestion.feminino ? "A dona" : "O dono";
    return `${artigo} desta sala é ${owner}. Perfil no IMVU: ${linkImvu(owner)}`;
  }

  if (
    /\b(?:quem\s+(?:ta|esta)\s+(?:aqui|na\s+sala|nessa\s+sala)|quem\s+e\s+quem)\b/i.test(
      normalized
    )
  ) {
    const entries = people
      .map((person) => {
        const name = encurtar(person?.displayName || person?.username, 40);
        const url = String(
          person?.profileUrl ||
            (person?.username ? linkImvu(person.username) : "")
        ).trim();
        return name ? `${name}${url ? ` (${url})` : ""}` : "";
      })
      .filter(Boolean);
    if (entries.length) {
      const list = entries.slice(0, 6);
      return `Agora na sala (${entries.length}): ${list.join(", ")}${
        entries.length > 6 ? " e mais" : ""
      }.`;
    }
    const names = Array.isArray(room.occupants)
      ? room.occupants.map((name) => encurtar(name, 40)).filter(Boolean).slice(0, 6)
      : [];
    if (names.length) return `Agora na sala: ${names.join(", ")}.`;
    return "";
  }

  const asksPerson =
    /\b(?:quem|cad[eê]|onde|perfil|link|instagram|acha|procura|localiza|fala|sobre|conhece)\b/i.test(
      normalized
    );
  if (!asksPerson) return "";

  for (const person of people) {
    const username = encurtar(person?.username, 40);
    const displayName = encurtar(person?.displayName || username, 40);
    const names = [...new Set([username, displayName].filter(Boolean))];
    if (!names.length) continue;
    const matched = names.some((name) => {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(
        `(^|[^a-z0-9_])${normalizar(escaped)}([^a-z0-9_]|$)`,
        "i"
      ).test(normalized);
    });
    if (!matched) continue;
    const url = String(
      person?.profileUrl ||
        (person?.username ? linkImvu(person.username) : "")
    ).trim();
    if (!url) continue;
    return `${displayName || username} está nesta sala. Perfil no IMVU: ${url}`;
  }

  return "";
}

// ---------------- memória curta por usuário ----------------

const historico = new Map();
const nomesPorUsuario = new Map();

function chaveUsuario(userId) {
  return String(userId || "anon");
}

function nomeDaMensagem(texto) {
  const match =
    /\b(?:meu nome (?:e|é)|me chama de|pode me chamar de)\s+([\p{L}\p{N}_.-]{2,32})/iu.exec(
      String(texto || "")
    );
  return match ? match[1].replace(/[.,!?;:]+$/, "").trim() : "";
}

function getHistorico(userId) {
  return (historico.get(chaveUsuario(userId)) || []).slice(-MAX_HISTORY_MESSAGES);
}

function salvarHistorico(userId, textoUsuario, resposta) {
  const key = chaveUsuario(userId);
  const previous = getHistorico(key);
  const updated = [
    ...previous,
    { role: "user", content: textoUsuario },
    { role: "assistant", content: resposta },
  ].slice(-MAX_HISTORY_MESSAGES);
  historico.set(key, updated);
  if (historico.size > 200) {
    const oldest = historico.keys().next().value;
    if (oldest) historico.delete(oldest);
  }
}

/**
 * Repoe a memoria em RAM a partir do disco. O historico vive em Map e some a
 * cada restart; sem hidratar, o bot esquecia no boot quem falou o que.
 * Devolve quantas mensagens foram carregadas.
 */
export function hidratarHistorico(userId, mensagens) {
  const key = chaveUsuario(userId);
  if (!Array.isArray(mensagens) || !mensagens.length) return 0;
  const limpo = mensagens
    .filter(
      (item) =>
        item &&
        (item.role === "user" || item.role === "assistant") &&
        item.content
    )
    .map((item) => ({ role: item.role, content: String(item.content) }))
    .slice(-MAX_HISTORY_MESSAGES);
  if (!limpo.length) return 0;
  historico.set(key, limpo);
  return limpo.length;
}

export function limparHistorico(userId) {
  if (userId === undefined) {
    historico.clear();
    nomesPorUsuario.clear();
    return;
  }
  const key = chaveUsuario(userId);
  historico.delete(key);
  nomesPorUsuario.delete(key);}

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
    include_answer: true,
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
      logLine("info", `Tavily: "${q}" -> ${text.length} chars`);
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
 * Busca Instagram + perfil IMVU. Retorna um contexto pronto para a IA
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

/**
 * Executa a chamada de chat com streaming na NVIDIA NIM.
 * O Nemotron separa o "pensamento" (reasoning_content) da resposta final
 * (content). Só o content vai para o chat do IMVU; o pensamento fica no log.
 */
async function gerarStreamNvidia(messages, { thinking = true } = {}) {
  const params = {
    model: aiModelName(),
    messages,
    temperature: 1,
    top_p: 0.95,
    max_tokens: MAX_RESPONSE_TOKENS,
    stream: true,
    // No SDK JS os campos extras vão no topo do body (equivalente ao
    // extra_body do SDK Python).
    chat_template_kwargs: { enable_thinking: thinking },
  };
  if (thinking) params.reasoning_budget = REASONING_BUDGET;

  const completion = await getClient().chat.completions.create(params);

  let fullResponse = "";
  let reasoningLog = "";
  for await (const chunk of completion) {
    if (!chunk.choices || !chunk.choices[0].delta) continue;

    // Apenas para o log interno. O pensamento nunca vai para o chat do IMVU.
    const reasoning = chunk.choices[0].delta.reasoning_content;
    if (reasoning) {
      reasoningLog += reasoning;
    }

    // Isso vai para o chat do IMVU.
    const content = chunk.choices[0].delta.content;
    if (content) {
      fullResponse += content;
    }
  }
  if (reasoningLog) {
    logLine("info", `[IA Pensando]: ${reasoningLog}`);
  }

  // O Nemotron pode gastar todo o orçamento pensando e devolver content vazio.
  // Nesse caso, repete uma vez sem thinking para garantir a resposta.
  if (!fullResponse && thinking) {
    logLine("warn", "NVIDIA retornou content vazio com thinking; repetindo sem thinking.");
    return gerarStreamNvidia(messages, { thinking: false });
  }

  return fullResponse;
}

export async function gerarResposta(
  textoUsuario,
  contextoDaSala = null,
  contextoDoRadar = "",
  userId = "anon",
  nomeUsuario = ""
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

  const nomeExplicito = nomeDaMensagem(texto);
  const chaveNome = chaveUsuario(userKey);
  if (nomeExplicito) {
    nomesPorUsuario.set(chaveNome, nomeExplicito);
    if (nomesPorUsuario.size > 500) {
      const oldest = nomesPorUsuario.keys().next().value;
      if (oldest) nomesPorUsuario.delete(oldest);
    }
  }
  const nomeFalante =
    nomeExplicito ||
    nomesPorUsuario.get(chaveNome) ||
    String(nomeUsuario || "").trim();

  const dataHora = respostaDataHora(texto);
  if (dataHora) {
    salvarHistorico(userKey, texto, dataHora);
    return dataHora;
  }

  // Perguntas sobre o dono ou alguém da sala usam os dados exatos do
  // contexto, sem passar pela IA (evita link errado).
  const respostaSala = respostaDiretaDaSala(texto, salaContexto);
  if (respostaSala) {
    salvarHistorico(userKey, texto, respostaSala);
    return respostaSala;
  }

  // Intenção de perfil/redes sociais: busca o Instagram + link do IMVU
  // antes de chamar a IA. Se a busca falhar, o link do IMVU ainda vai.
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

  if (!isAiConfigured()) {
    if (alvoSocial) return fallbackSocial();
    if (!warnedMissingKey) {
      console.warn(
        "[ai] NVIDIA_API_KEY ausente ou ainda com a placeholder; o Guardiao nao vai responder ate configurar."
      );
      warnedMissingKey = true;
    }
    return "";
  }

  // Circuito aberto: a NVIDIA falhou há pouco. Responde algo curto agora
  // em vez de deixar cada pessoa esperando um timeout de 30s.
  if (Date.now() < aiDownUntil) {
    if (alvoSocial) return fallbackSocial();
    return respostaFallbackRapida();
  }

  const history = getHistorico(userKey);
  const explicitSearch = pediuPesquisa(texto);
  const systemInstruction = buildSystemPrompt(
    salaContexto,
    radarContexto,
    socialContext,
    nomeFalante
  );

  const agora = dataHoraAtual();
  const consultaWeb = explicitSearch ? montarConsultaPesquisa(texto) : "";
  let tavilyResult = "";
  if (explicitSearch) {
    tavilyResult = await pesquisarNaInternet(consultaWeb).catch(() => "");
  }
  const webContext = explicitSearch
    ? tavilyResult || "Busca na internet indisponível no momento."
    : "";
  const userContent = webContext
    ? `Contexto da web (Tavily, consultado em ${agora.short}; priorize estes dados, mas calcule prazos a partir de ${agora.short}): ${webContext}\n\nPergunta: ${texto}`
    : texto;

  const messages = [
    { role: "system", content: systemInstruction },
    ...history,
    { role: "user", content: userContent },
  ];

  try {
    let rawReply = "";
    try {
      rawReply = await sendWithRetry(() => gerarStreamNvidia(messages));
    } catch (error) {
      const reason = error?.message || String(error);
      if (/\b429\b|quota|resource exhausted|rate limit/i.test(reason)) {
        throw error;
      }
      // O Nemotron às vezes gasta o timeout inteiro pensando. Uma segunda
      // passada sem thinking responde em poucos segundos e salva o chat.
      console.warn(
        `[ai] NVIDIA lenta/falhou (${reason.slice(0, 120)}); tentando resposta rapida sem thinking.`
      );
      rawReply = await withTimeout(
        gerarStreamNvidia(messages, { thinking: false }),
        FAST_TIMEOUT_MS
      );
    }
    if (temVazamentoRaciocinio(rawReply)) {
      console.warn(
        "[ai] content veio com raciocinio vazado em ingles; refazendo sem thinking."
      );
      rawReply = await withTimeout(
        gerarStreamNvidia(messages, { thinking: false }),
        FAST_TIMEOUT_MS
      ).catch(() => rawReply);
    }

    const reply = sanitizeReply(rawReply);
    if (!reply) throw new Error("NVIDIA retornou resposta vazia");

    // Garante que a fonte da pesquisa vai junto. O modelo costuma resumir o
    // resultado e esquecer a URL; sem ela a pessoa nao consegue conferir e o
    // Tavily vira caixa-preta. Vale so quando houve busca de verdade.
    const primeiraFonteWeb = (() => {
      const match = /https?:\/\/[^\s)"'<>]+/.exec(tavilyResult || "");
      return match ? match[0].replace(/[.,;:]+$/, "") : "";
    })();

    let finalReply = reply;
    if (
      primeiraFonteWeb &&
      !/https?:\/\//i.test(finalReply) &&
      !/^busca na internet indispon/i.test(webContext)
    ) {
      const sufixo = ` Fonte: ${primeiraFonteWeb}`;
      const base = finalReply
        .slice(0, Math.max(0, 420 - sufixo.length))
        .trim();
      finalReply = `${base}${sufixo}`;
    }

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

    aiDownUntil = 0;
    salvarHistorico(userKey, texto, finalReply);
    return finalReply;
  } catch (error) {
    const message = error?.message || String(error);
    aiDownUntil = Date.now() + AI_DOWN_COOLDOWN_MS;

    if (/\b429\b|quota|resource exhausted|rate limit/i.test(message)) {
      console.warn(`[ai] quota/limite da NVIDIA atingido: ${message.slice(0, 180)}`);
      if (alvoSocial) return fallbackSocial();
      return respostaFallbackRapida();
    }

    console.warn(`[ai] NVIDIA falhou (${aiModelName()}): ${message}`);
    if (alvoSocial) return fallbackSocial();
    // Nunca deixa a pessoa sem resposta por causa da IA.
    return respostaFallbackRapida();
  }
}

// ---------------- fofoca do detetive ----------------

const FOFOCA_PROMPT =
  "Você é o Detetive, um bot fofoqueiro e dramático de uma sala do IMVU. Gere UMA mensagem curta (no máximo 2 frases), engraçada e dramática, avisando que o alvo entrou na sala. Obrigatoriamente destaque o tipo da sala (My Room, privada ou pública) e, se houver outras pessoas, diga com quem o alvo está usando os nomes fornecidos. Exemplo de tom: '🚨 Ele tá no privado com a Maria!'. Use no máximo 2 emojis (🕵️, 👀, 🚨). Não invente nomes de pessoas que não foram fornecidos. Responda apenas com a mensagem, sem explicações.";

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

async function gerarFofocaNvidia(prompt) {
  const completion = await sendWithRetry(() =>
    getClient().chat.completions.create({
      model: aiModelName(),
      messages: [
        { role: "system", content: FOFOCA_PROMPT },
        { role: "user", content: prompt },
      ],
      temperature: 1.0,
      top_p: 0.95,
      max_tokens: FOFOCA_MAX_TOKENS,
      stream: false,
      chat_template_kwargs: { enable_thinking: true },
      reasoning_budget: FOFOCA_REASONING_BUDGET,
    })
  );
  return completion.choices?.[0]?.message?.content || "";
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

  if (!isAiConfigured()) return fallback;

  const prompt = `Alvo: ${nome}\nSala: ${roomName}\nTipo: ${tipoSala}\nPrivada: ${
    privada ? "sim" : "nao"
  }\nOutras pessoas: ${
    people.length ? people.join(", ") : "ninguem identificado"
  }`;

  let lastError = null;
  try {
    const text = sanitizeFofoca(await gerarFofocaNvidia(prompt));
    if (text) return text;
  } catch (error) {
    lastError = error;
  }

  console.warn(
    `[ai] fofoca via NVIDIA indisponivel; usando fallback: ${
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

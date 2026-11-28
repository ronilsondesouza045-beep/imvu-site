import "dotenv/config";
import { GoogleGenerativeAI } from "@google/generative-ai";

/**
 * Cérebro do Guardião de Sala via Google Gemini.
 *
 * O modelo recebe um system prompt fixo (persona do Guardião) e a mensagem
 * do visitante. A resposta é curta e sem markdown, pronta para o chat do IMVU.
 * O anti-flood de 5 s por pessoa continua aqui, independente da IA.
 */

const SYSTEM_PROMPT =
  "Você é o Guardião, um bot de companhia em uma sala do IMVU. Seu objetivo é conversar de forma natural, amigável, humana e curta (máximo 2 frases). Dê boas-vindas a novos visitantes. Nunca diga que é uma inteligência artificial, aja como um amigo.";

const DEFAULT_MODEL = "gemini-flash-lite-latest";
const FALLBACK_MODELS = ["gemini-3.5-flash-lite", "gemini-3.8-flash"];
const REQUEST_TIMEOUT_MS = Math.max(
  5_000,
  Number(process.env.GEMINI_TIMEOUT_MS) || 15_000
);
const MAX_TRANSIENT_ATTEMPTS = 2;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
const configuredModel = String(process.env.GEMINI_MODEL || "").trim();
const MODEL_CANDIDATES = [
  ...new Set([configuredModel || DEFAULT_MODEL, ...FALLBACK_MODELS].filter(Boolean)),
];

const isPlaceholderKey =
  !apiKey || /^cole_sua_chave_aqui$/i.test(apiKey) || /^sua_chave/i.test(apiKey);

let client = null;
const models = new Map();
let activeModelIndex = 0;
let warnedMissingKey = false;

export function isGeminiConfigured() {
  return !isPlaceholderKey;
}

export function geminiModelName() {
  return MODEL_CANDIDATES[activeModelIndex] || DEFAULT_MODEL;
}

function getClient() {
  if (!client) client = new GoogleGenerativeAI(apiKey);
  return client;
}

function getModel(index) {
  const name = MODEL_CANDIDATES[index];
  if (!name) return null;
  if (!models.has(name)) {
    models.set(
      name,
      getClient().getGenerativeModel({
        model: name,
        systemInstruction: SYSTEM_PROMPT,
        generationConfig: {
          temperature: 0.9,
          topP: 0.95,
          maxOutputTokens: 200,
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

function sanitizeReply(value) {
  let text = String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^guardi[aã]o:\s*/i, "")
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .trim();

  if (!text) return "";

  const sentences = text.match(/[^.!?]+[.!?]+(?:["')\]]+)?/g);
  if (sentences && sentences.length > 2) {
    text = sentences.slice(0, 2).join(" ").trim();
  }

  if (text.length > 280) {
    const cut = text.slice(0, 280);
    const lastStop = Math.max(
      cut.lastIndexOf(". "),
      cut.lastIndexOf("! "),
      cut.lastIndexOf("? ")
    );
    text = lastStop > 60 ? cut.slice(0, lastStop + 1).trim() : cut.trim();
  }

  return text.replace(/\s+/g, " ").trim();
}

/**
 * Gera a resposta do Guardião usando o Gemini.
 * Retorna string vazia se a chave não estiver configurada ou a resposta vier vazia.
 * Lança erro em falha de API para o chamador registrar no status.
 */
export async function gerarResposta(textoUsuario) {
  const texto = String(textoUsuario ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
  if (!texto) return "";

  if (!isGeminiConfigured()) {
    if (!warnedMissingKey) {
      console.warn(
        "[ai] GEMINI_API_KEY ausente ou ainda com o placeholder; o Guardiao nao vai responder ate configurar."
      );
      warnedMissingKey = true;
    }
    return "";
  }

  let lastError = null;

  for (let index = activeModelIndex; index < MODEL_CANDIDATES.length; index += 1) {
    const model = getModel(index);
    if (!model) continue;

    for (let attempt = 1; attempt <= MAX_TRANSIENT_ATTEMPTS; attempt += 1) {
      try {
        const result = await withTimeout(
          model.generateContent(texto),
          REQUEST_TIMEOUT_MS
        );
        const reply = sanitizeReply(result?.response?.text?.() || "");
        if (!reply) return "";
        activeModelIndex = index;
        return reply;
      } catch (error) {
        lastError = error;
        const message = error?.message || String(error);
        const modelMissing =
          /\b404\b|not found|does not exist|not supported|unsupported/i.test(message);

        if (modelMissing) {
          if (index + 1 < MODEL_CANDIDATES.length) {
            console.warn(
              `[ai] modelo ${MODEL_CANDIDATES[index]} indisponivel; tentando ${MODEL_CANDIDATES[index + 1]}`
            );
            break;
          }
          continue;
        }

        const transient =
          /\b429\b|\b503\b|high demand|unavailable|overloaded|resource exhausted|rate limit|timeout/i.test(
            message
          );
        if (transient) {
          if (attempt < MAX_TRANSIENT_ATTEMPTS) {
            const delay = 900 * attempt;
            console.warn(
              `[ai] ${MODEL_CANDIDATES[index]} indisponivel agora; nova tentativa em ${delay}ms`
            );
            await sleep(delay);
            continue;
          }
          if (index + 1 < MODEL_CANDIDATES.length) {
            console.warn(
              `[ai] ${MODEL_CANDIDATES[index]} continua indisponivel; tentando ${MODEL_CANDIDATES[index + 1]}`
            );
            break;
          }
        }

        console.warn(`[ai] Gemini falhou (${MODEL_CANDIDATES[index]}): ${message}`);
        throw new Error(`Gemini indisponivel: ${message}`);
      }
    }
  }

  throw new Error(
    `Gemini indisponivel: ${lastError?.message || "erro desconhecido"}`
  );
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

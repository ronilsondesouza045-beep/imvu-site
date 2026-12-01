import axios from "axios";

const apiKey = String(process.env.FISH_AUDIO_API_KEY || "").trim();
const model = String(process.env.FISH_AUDIO_MODEL || "s2.1-pro-free").trim();
const singleVoiceId = String(process.env.FISH_AUDIO_REFERENCE_ID || "").trim();
const configuredVoiceIds = String(process.env.FISH_AUDIO_REFERENCE_IDS || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const timeoutMs = Math.max(
  5_000,
  Number(process.env.FISH_AUDIO_TIMEOUT_MS) || 20_000
);
const TTS_URL = "https://api.fish.audio/v1/tts";
const CACHE_TTL_MS = 10 * 60_000;
const MAX_CACHE = 160;
const cache = new Map();

// Vozes publicas testadas na Fish Audio (pt-BR / personagens).
// Pode sobrescrever com FISH_AUDIO_REFERENCE_IDS=a,b,c
const DEFAULT_VOICE_IDS = [
  "266461a86e574f78849fa8b69e2a454f", // Bob Esponja PT-BR
  "d90366f3f9df4827a5bf99fa69541d20", // Bob Esponja PT BR
  "092acf629b7a4611b4624045599b862f", // Voz mulher brasileira
  "0a7f3e0c8bee4c86aab45066da7fc6d0", // Brasileiro Voz
  "a5b93aeddcc948c19ea04f0afe9d178c", // Jarvis PT-BR
  "8d6854a33e074b409b24606bd5b82d01", // Locutor Brasileiro
  "225d877aa7c3485eaea3d4ca1fac2a6d", // Portuguese (Brazil)
  "d39ceb05a29e435593ea348b3ecbfe26", // Bob esponja PT-BR 3
];

const voiceIds = singleVoiceId
  ? [singleVoiceId]
  : configuredVoiceIds.length
    ? configuredVoiceIds
    : DEFAULT_VOICE_IDS;

function clean(value, max) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function pick(list, random) {
  if (!list.length) return "";
  const index = Math.min(
    list.length - 1,
    Math.max(0, Math.floor(random() * list.length))
  );
  return list[index];
}

function sanitizeSpeech(text) {
  return String(text || "")
    .replace(/[?!]+/g, ".")
    .replace(/\.{2,}/g, ".")
    .replace(/\s+/g, " ")
    .trim();
}

export function pickVoiceId(random = Math.random) {
  return pick(voiceIds, random);
}

export function isVoiceConfigured() {
  return Boolean(apiKey);
}

export function buildAlertVoiceText(
  {
    nick,
    roomName,
    privacy,
    occupants,
    total,
    kind = "room",
  } = {},
  random = Math.random
) {
  const name = clean(nick, 40) || "o alvo";
  const room = clean(roomName, 60) || "uma sala";
  const people = (Array.isArray(occupants) ? occupants : [])
    .map((person) =>
      clean(
        typeof person === "string"
          ? person
          : person?.displayName || person?.username,
        30
      )
    )
    .filter(Boolean)
    .slice(0, 3);
  const totalValue = Number(total);
  const totalCount =
    Number.isFinite(totalValue) && totalValue > 0
      ? Math.trunc(totalValue)
      : people.length + 1;
  const isPrivate = /priv/i.test(String(privacy || ""));
  const kindValue = String(kind || "room").toLowerCase();

  if (kindValue === "leave") {
    const templates = isPrivate
      ? [
          `Eita. ${name} saiu da sala privada. Vamos continuar vigiando.`,
          `Olha. ${name} saiu do privado. A gente continua de olho.`,
          `Eita. ${name} vazou da sala privada. Vamos continuar vigiando.`,
        ]
      : [
          `Eita. ${name} saiu da sala. Vamos continuar vigiando.`,
          `Olha. ${name} saiu. A gente continua de olho.`,
          `Eita. ${name} vazou. Vamos continuar vigiando.`,
        ];
    return sanitizeSpeech(pick(templates, random));
  }

  if (isPrivate) {
    const templates = people.length
      ? [
          `Cuidado. ${name} tá numa sala privada com ${people.join(
            ", "
          )}. Fica de olho.`,
          `Eita. ${name} entrou no privado com ${people.join(
            ", "
          )}. A situação tá suspeita.`,
          `Olha o ${name} no privado com ${people.join(
            ", "
          )}. Vamos continuar vigiando.`,
          `Atenção. ${name} tá numa sala privada com ${people.join(", ")}.`,
        ]
      : [
          `Cuidado. ${name} tá numa sala privada sem companhia. Fica de olho.`,
          `Eita. ${name} tá no privado sem companhia. Vamos continuar vigiando.`,
          `Eita. ${name} tá numa sala privada sem companhia. Será que vai atrair a esposa.`,
        ];
    return sanitizeSpeech(pick(templates, random));
  }

  const templates =
    totalCount > 1
      ? [
          `Entramos. ${name} tá na sala ${room} com ${totalCount} pessoas. Você vai entrar.`,
          `Achei ${name} na sala pública ${room}. Tá com ${totalCount} pessoas. Se quiser entrar, clica no botão.`,
          `Quem você está procurando. Achei ${name} na sala ${room} com ${totalCount} pessoas. Entra lá.`,
          `Olha o ${name} na sala ${room} com ${totalCount} pessoas. Aproveita e entra.`,
        ]
      : [
          `Achei ${name} na sala pública ${room}. A sala tá vazia. Aproveita e entra.`,
          `Entramos. ${name} tá na sala ${room} e a sala tá vazia. Bora entrar.`,
          `Olha o ${name} na sala ${room} sem companhia. Aproveita e entra.`,
        ];
  return sanitizeSpeech(pick(templates, random));
}

export async function generateAlertAudio(data) {
  if (!apiKey) throw new Error("FISH_AUDIO_API_KEY ausente");

  const voiceId = pickVoiceId();
  const text = buildAlertVoiceText(data);
  const cacheKey = `${voiceId}|${text.toLowerCase()}`;
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return {
      buffer: cached.buffer,
      text,
      voiceId,
      cached: true,
    };
  }

  const body = {
    text,
    format: "mp3",
    mp3_bitrate: 64,
    latency: "normal",
  };
  if (voiceId) body.reference_id = voiceId;

  const response = await axios.post(TTS_URL, body, {
    timeout: timeoutMs,
    responseType: "arraybuffer",
    validateStatus: () => true,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      model,
    },
  });

  if (response.status < 200 || response.status >= 300) {
    const detail = Buffer.from(response.data || "")
      .toString("utf8")
      .slice(0, 240);
    throw new Error(`Fish Audio HTTP ${response.status}: ${detail}`);
  }

  const buffer = Buffer.from(response.data || []);
  if (!buffer.length) throw new Error("Fish Audio retornou audio vazio");

  cache.set(cacheKey, { at: Date.now(), buffer });
  if (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }

  return {
    buffer,
    text,
    voiceId,
    cached: false,
  };
}

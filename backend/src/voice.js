import axios from "axios";

const apiKey = String(process.env.FISH_AUDIO_API_KEY || "").trim();
const model = String(process.env.FISH_AUDIO_MODEL || "s2.1-pro-free").trim();
const referenceId = String(process.env.FISH_AUDIO_REFERENCE_ID || "").trim();
const timeoutMs = Math.max(
  5_000,
  Number(process.env.FISH_AUDIO_TIMEOUT_MS) || 20_000
);
const TTS_URL = "https://api.fish.audio/v1/tts";
const CACHE_TTL_MS = 10 * 60_000;
const MAX_CACHE = 80;
const cache = new Map();

function clean(value, max) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function isVoiceConfigured() {
  return Boolean(apiKey);
}

export function buildAlertVoiceText({
  nick,
  roomName,
  privacy,
  occupants,
} = {}) {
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
  const isPrivate = /priv/i.test(String(privacy || ""));

  if (isPrivate) {
    return people.length
      ? `Cuidado! ${name} está em uma sala privada com ${people.join(
          ", "
        )}. Fica de olho, hein...`
      : `Cuidado! ${name} está em uma sala privada. Fica de olho, hein...`;
  }

  return people.length
    ? `Quem você está procurando? Achei ${name} na sala pública ${room}, com ${people.join(
        ", "
      )}. Se quiser entrar, é só clicar no botão.`
    : `Quem você está procurando? Achei ${name} na sala pública ${room}. A sala está vazia... aproveita e entra, hehe.`;
}

export async function generateAlertAudio(data) {
  if (!apiKey) throw new Error("FISH_AUDIO_API_KEY ausente");

  const text = buildAlertVoiceText(data);
  const cacheKey = text.toLowerCase();
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return { buffer: cached.buffer, text, cached: true };
  }

  const body = {
    text,
    format: "mp3",
    mp3_bitrate: 64,
    latency: "normal",
  };
  if (referenceId) body.reference_id = referenceId;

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

  return { buffer, text, cached: false };
}

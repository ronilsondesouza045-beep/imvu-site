/**
 * Roteador de comandos do chat + gatilho de perguntas sobre pessoas.
 *
 * Regras:
 * - Toda mensagem que comeca com "!" e comando e nunca vai para a IA.
 * - Mensagens normais que parecem "onde esta X" / "quem e X" acionam o radar
 *   em segundo plano e o resultado e injetado no contexto da IA.
 */

const COMMAND_ALIASES = new Map([
  ["vigiar", "vigiar"],
  ["monitorar", "vigiar"],
  ["localizar", "localizar"],
  ["localiza", "localizar"],
  ["loc", "localizar"],
  ["parar", "parar"],
  ["remover", "parar"],
  ["historico", "historico"],
  ["history", "historico"],
  ["chamar", "chamar"],
  ["chama", "chamar"],
  ["convidar", "chamar"],
  ["convida", "chamar"],
  ["invite", "chamar"],
  ["msg", "msg"],
  ["mensagem", "msg"],
  ["pm", "msg"],
  ["enviar", "msg"],
  ["manda", "msg"],
]);

const STOPWORDS = new Set([
  "aqui",
  "ai",
  "ai?",
  "agora",
  "sala",
  "salas",
  "meu",
  "minha",
  "meus",
  "minhas",
  "voce",
  "você",
  "vc",
  "guardiao",
  "guardião",
  "bot",
  "alguem",
  "alguém",
  "todo",
  "toda",
  "todos",
  "todas",
  "mundo",
  "pessoa",
  "pessoas",
  "gente",
  "ele",
  "ela",
  "eles",
  "elas",
  "eu",
  "tu",
  "no",
  "na",
  "nos",
  "nas",
  "do",
  "da",
  "dos",
  "das",
  "de",
  "em",
  "um",
  "uma",
  "uns",
  "umas",
  "o",
  "a",
  "os",
  "as",
  "que",
  "the",
  "is",
  "ta",
  "tá",
  "esta",
  "está",
  "online",
  "offline",
  "room",
  "my",
  "privado",
  "privada",
  "publico",
  "público",
  "publica",
  "pública",
  "imvu",
  "hoje",
  "ontem",
  "agorinha",
  "mesmo",
  "mesma",
  "nick",
  "dono",
  "dona",
  "host",
  "admin",
  "adm",
  "mod",
  "moderador",
  "moderadora",
  "criador",
  "criadora",
  "dessa",
  "desse",
  "desta",
  "deste",
  "nessa",
  "nesse",
  "nesta",
  "neste",
]);

function normalizar(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/**
 * Converte "!Vigiar @Maria" em { name: "vigiar", args: "@Maria", rawName: "Vigiar" }.
 * Retorna null quando a mensagem nao e um comando.
 */
export function parseCommand(text) {
  const raw = String(text ?? "").trim();
  if (!raw.startsWith("!")) return null;

  const match = /^!\s*([^\s]+)?(?:\s+([\s\S]*))?$/.exec(raw);
  if (!match) return { name: "", rawName: "", args: "" };

  const rawName = String(match[1] || "").replace(/^!+/, "");
  const args = String(match[2] || "").trim();
  const key = normalizar(rawName);
  return {
    name: COMMAND_ALIASES.get(key) || key,
    rawName,
    args,
  };
}

function nomeValido(value) {
  const nick = String(value || "").replace(/^@+/, "").trim();
  if (nick.length < 2 || nick.length > 32) return "";
  if (!/^[\p{L}\p{N}_.-]+$/u.test(nick)) return "";
  if (STOPWORDS.has(normalizar(nick))) return "";
  return nick;
}

const NICK = "([\\p{L}\\p{N}_.-]{2,32})";
const RADAR_PATTERNS = [
  new RegExp(
    `\\b(?:onde\\s+(?:est[áa]|ta|t[áa]))(?:\\s+(?:o|a|os|as|do|da))?\\s+@?${NICK}`,
    "iu"
  ),
  new RegExp(
    `\\b(?:cad[êe])(?:\\s+(?:o|a|os|as|do|da))?\\s+@?${NICK}`,
    "iu"
  ),
  new RegExp(
    `\\b(?:quem\\s+[ée])(?:\\s+(?:o|a|os|as|do|da))?\\s+@?${NICK}`,
    "iu"
  ),
  new RegExp(
    `\\b(?:quem\\s+(?:ta|t[áa]|est[áa]))(?:\\s+com)?(?:\\s+(?:o|a|os|as|do|da))?\\s+@?${NICK}`,
    "iu"
  ),
  new RegExp(
    `\\b(?:localiza(?:r)?|procura(?:r)?|busca(?:r)?|acha(?:r)?)(?:\\s+(?:o|a|os|as|pelo|pela))?\\s+@?${NICK}`,
    "iu"
  ),
  new RegExp(
    `\\b(?:hist[óo]rico)(?:\\s+(?:de|do|da))?\\s+@?${NICK}`,
    "iu"
  ),
  new RegExp(`@${NICK}`, "iu"),
];

/**
 * Extrai o nick de uma pergunta sobre alguem.
 * "quem ta aqui", "onde esta voce" e perguntas genericas nao retornam nick.
 */
export function extractNickFromQuestion(text) {
  const raw = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!raw || raw.startsWith("!")) return "";

  for (const pattern of RADAR_PATTERNS) {
    const match = pattern.exec(raw);
    if (!match) continue;
    const nick = nomeValido(match[1]);
    if (nick) return nick;
  }
  return "";
}

/** True quando a fala parece uma pergunta sobre uma pessoa especifica. */
export function isRadarQuestion(text) {
  return Boolean(extractNickFromQuestion(text));
}

export { normalizar as normalizeText, STOPWORDS as RADAR_STOPWORDS };

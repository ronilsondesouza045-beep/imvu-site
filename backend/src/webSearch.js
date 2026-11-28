import axios from "axios";
import * as cheerio from "cheerio";

/**
 * Busca web best-effort para o Guardião.
 *
 * - Notícias/atualidades: Google News RSS (público, sem chave).
 * - Data, cotação, clima e buscas gerais: Bing HTML.
 * - Se o provedor bloquear, retorna vazio e o Gemini responde com o
 *   conhecimento dele, avisando que não tem informação em tempo real.
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";

const CACHE_TTL = 5 * 60_000;
const MAX_RESULTS = 3;
const cache = new Map();

const SEARCH_TRIGGERS =
  /\b(hoje|agora|ontem|amanha|noticia|noticias|ultimas|cotacao|preco|clima|temperatura|previsao|resultado|jogo|placar|quem ganhou|eleicao|presidente|pesquise|pesquisar|procure|busque|google|internet|lancamento|estreia|morreu|nasceu|qual a data|que dia e)\b/;

const NEWS_TRIGGERS =
  /\b(noticia|noticias|ultimas|resultado|jogo|placar|quem ganhou|eleicao|presidente|morreu|nasceu|lancamento|estreia|hoje|ontem|agora)\b/;

const WEB_ONLY_TRIGGERS =
  /\b(que dia|data|dia da semana|horas|horario|cotacao|preco|clima|temperatura|previsao)\b/;

function normalizar(value) {
  return String(value ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function precisaPesquisar(textoUsuario) {
  const texto = String(textoUsuario || "").trim();
  if (!texto) return false;
  return SEARCH_TRIGGERS.test(normalizar(texto));
}

function limparQuery(texto) {
  return String(texto || "")
    .replace(/^(pesquise|pesquisar|procure|busque|google)\s*:?\s+/i, "")
    .replace(/^(na internet|na web|no google)\s*:?\s*/i, "")
    .replace(/^:\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function limparQueryNoticia(query) {
  const topic = query
    .replace(/\b(noticias?|ultimas?|de hoje|hoje|agora|ontem)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^d[aeo]s?\s+/i, "")
    .trim();
  return topic || query;
}

function guardarCache(key, text) {
  cache.set(key, { at: Date.now(), text });
  if (cache.size > 50) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
}

async function pesquisarNoticias(query) {
  const topic = limparQueryNoticia(query);
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(
    topic
  )}&hl=pt-BR&gl=BR&ceid=BR:pt-419`;

  const response = await axios.get(url, {
    timeout: 10_000,
    responseType: "text",
    validateStatus: () => true,
    headers: {
      "User-Agent": UA,
      Accept: "application/rss+xml,text/xml,*/*",
    },
  });
  if (response.status < 200 || response.status >= 300) return "";

  const $ = cheerio.load(String(response.data || ""), { xmlMode: true });
  const results = [];
  $("item").each((_, element) => {
    if (results.length >= MAX_RESULTS) return false;
    const node = $(element);
    const title = node.find("title").first().text().replace(/\s+/g, " ").trim();
    const pubDate = node.find("pubDate").first().text().trim();
    const description = node
      .find("description")
      .first()
      .text()
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (title) results.push({ title, pubDate, description });
    return undefined;
  });

  if (!results.length) return "";

  return results
    .map(
      (item, index) =>
        `${index + 1}. ${item.title}${item.pubDate ? ` (${item.pubDate})` : ""}${
          item.description ? ` — ${item.description.slice(0, 220)}` : ""
        }`
    )
    .join("\n")
    .slice(0, 1200);
}

async function pesquisarBing(query) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(
    query
  )}&setlang=pt-BR&cc=BR`;

  const response = await axios.get(url, {
    timeout: 10_000,
    validateStatus: () => true,
    headers: {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml",
      "Accept-Language": "pt-BR,pt;q=0.9,en;q=0.8",
    },
  });
  if (response.status < 200 || response.status >= 300) return "";

  const $ = cheerio.load(String(response.data || ""));
  const results = [];
  $("li.b_algo").each((_, element) => {
    if (results.length >= MAX_RESULTS) return false;
    const node = $(element);
    const title = node.find("h2").text().replace(/\s+/g, " ").trim();
    const snippet = node
      .find(".b_caption p, p")
      .first()
      .text()
      .replace(/\s+/g, " ")
      .trim();
    if (title) results.push({ title, snippet });
    return undefined;
  });

  if (!results.length) return "";

  return results
    .map(
      (item, index) =>
        `${index + 1}. ${item.title}${item.snippet ? ` — ${item.snippet}` : ""}`
    )
    .join("\n")
    .slice(0, 1200);
}

export async function pesquisarWeb(textoUsuario) {
  const query = limparQuery(textoUsuario);
  if (!query) return "";

  const cacheKey = normalizar(query);
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.text;

  const normalized = normalizar(query);

  if (NEWS_TRIGGERS.test(normalized) && !WEB_ONLY_TRIGGERS.test(normalized)) {
    const noticias = await pesquisarNoticias(query).catch(() => "");
    if (noticias) {
      guardarCache(cacheKey, noticias);
      return noticias;
    }
  }

  const bing = await pesquisarBing(query).catch(() => "");
  if (bing) {
    guardarCache(cacheKey, bing);
    return bing;
  }

  return "";
}

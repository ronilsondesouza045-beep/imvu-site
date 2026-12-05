import { Agent, Dispatcher, ProxyAgent, setGlobalDispatcher } from "undici";
import { HttpsProxyAgent } from "https-proxy-agent";
import { HttpProxyAgent } from "http-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";

/**
 * Proxy de saida SO para o IMVU.
 *
 * Configure `IMVU_PROXY` no backend/.env, por exemplo:
 *   IMVU_PROXY=http://usuario:senha@gate.provedor.com:8000
 *
 * - fetch (REST do IMVU, XMLRPC, @imvu/client) passa pelo proxy;
 * - WebSocket do IMQ (@imvu/imq usa o WebSocket global) tambem;
 * - o tracker proprio (src/imq.js, pacote `ws`) recebe o agent via getWsAgent();
 * - NVIDIA/Tavily e o resto da internet continuam saindo direto.
 *
 * Use proxy RESIDENCIAL com sessao fixa (sticky). IP de datacenter e IP
 * rotativo a cada request aumentam muito o risco de ban.
 */

function normalizarProxy(raw) {
  const value = String(raw || "").trim();
  if (!value) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
    ? value
    : `http://${value}`;
  try {
    const url = new URL(withScheme);
    if (!url.hostname) return null;
    return url;
  } catch {
    return null;
  }
}

const proxyUrl = normalizarProxy(
  process.env.IMVU_PROXY || process.env.IMVU_HTTPS_PROXY
);

const IMVU_HOST = /(^|\.)imvu\.com$/i;

class ImvuOnlyDispatcher extends Dispatcher {
  #proxy;
  #direct;

  constructor(uri) {
    super();
    this.#proxy = new ProxyAgent({ uri: uri.toString() });
    this.#direct = new Agent();
  }

  #hostDaOrigem(origin) {
    try {
      const value =
        typeof origin === "string" ? origin : String(origin?.toString?.() || "");
      return new URL(value).hostname;
    } catch {
      return "";
    }
  }

  dispatch(options, handler) {
    const host = this.#hostDaOrigem(options?.origin);
    const dispatcher = IMVU_HOST.test(host) ? this.#proxy : this.#direct;
    return dispatcher.dispatch(options, handler);
  }

  async close() {
    await Promise.allSettled([this.#proxy.close(), this.#direct.close()]);
  }

  async destroy() {
    await Promise.allSettled([this.#proxy.destroy(), this.#direct.destroy()]);
  }
}

if (proxyUrl) {
  setGlobalDispatcher(new ImvuOnlyDispatcher(proxyUrl));
  const auth = proxyUrl.username ? " (com auth)" : "";
  console.log(
    `[proxy] IMVU saindo por ${proxyUrl.protocol}//${proxyUrl.host}${auth}; resto direto`
  );
}

/** Agent para o pacote `ws` (tracker IMQ). Sem proxy, retorna undefined. */
export function getWsAgent(targetUrl = "wss://wss-imq.imvu.com") {
  if (!proxyUrl) return undefined;
  const scheme = proxyUrl.protocol.replace(":", "").toLowerCase();
  if (["socks", "socks4", "socks5", "socks5h"].includes(scheme)) {
    return new SocksProxyAgent(proxyUrl.toString());
  }
  let secure = true;
  try {
    secure = new URL(targetUrl).protocol === "wss:";
  } catch {
    /* assume wss */
  }
  return secure
    ? new HttpsProxyAgent(proxyUrl.toString())
    : new HttpProxyAgent(proxyUrl.toString());
}

export function proxyStatus() {
  if (!proxyUrl) return "";
  return `${proxyUrl.protocol}//${proxyUrl.host}`;
}

export function proxyEnabled() {
  return Boolean(proxyUrl);
}

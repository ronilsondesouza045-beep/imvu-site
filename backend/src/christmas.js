import { randomUUID } from "node:crypto";
import { createSqliteStore } from "./christmasStore.js";

/**
 * Presente de Natal do bot: um item da wishlist de ate 600 creditos
 * por pessoa a cada 24h.
 *
 * O bloqueio e server-side e combina nick, IP, clientId do navegador e
 * fingerprint do dispositivo. O envio so acontece depois de conferir o
 * saldo real do bot (credits, nao promo_credits) e o IMVU confirmar.
 *
 * O estado fica em um store abstrato:
 * - SQLite local (CHRISTMAS_DB=/caminho/arquivo.db) para disco persistente;
 * - GitHub privado (CHRISTMAS_DB=github:owner/repo/state.json) para o
 *   Render free, cujo disco e efemero. Nesse caso o estado e carregado e
 *   salvo a cada resgate, entao restart/deploy nao zera o bloqueio de 24h.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = 30 * DAY_MS;
const DEFAULT_MAX_GIFT_CREDITS = 600;
const MAX_TEXT = 128;
const MAX_NICK = 64;
const BLOCK_STATUSES = new Set(["pending", "sent", "unknown"]);

const clean = (value, max = MAX_TEXT) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, max);

const keyOf = (value, max = MAX_TEXT) => clean(value, max).toLowerCase();

const maxCreditsOf = (value) => {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number > 0
    ? number
    : DEFAULT_MAX_GIFT_CREDITS;
};

function receiptText(result) {
  try {
    if (Array.isArray(result)) {
      return result.map((item) => String(item)).join("\n").slice(0, 2000);
    }
    if (result === undefined || result === null) return "";
    return String(
      typeof result === "object" ? JSON.stringify(result) : result
    ).slice(0, 2000);
  } catch {
    return "";
  }
}

function isFault(error) {
  return (
    error?.name === "XmlRpcFault" ||
    error?.name === "CreditTransferFault"
  );
}

function isPreflight(error) {
  return error?.code === "CREDIT_PREFLIGHT";
}

function faultText(error) {
  return String(error?.message || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function failedResult(result) {
  if (result === null || result === false) {
    return "Resposta vazia do gateway do IMVU.";
  }
  if (typeof result === "string") {
    const text = result.trim();
    if (!text) return "Resposta vazia do gateway do IMVU.";
    if (
      /error|fail|invalid|insufficient|not enough|not have|cannot|unable|denied|limit|verified|email/i.test(
        text
      )
    ) {
      return text.slice(0, 300);
    }
    return "";
  }
  if (Array.isArray(result)) return "";
  if (typeof result === "object") {
    if (result.success === false || result.ok === false || result.error) {
      return String(
        result.error || result.message || "Falha no envio."
      ).slice(0, 300);
    }
  }
  return "";
}

function friendlyFault(error) {
  const text = faultText(error).toLowerCase();
  const code = String(error?.code || "").toLowerCase();
  if (code === "recipient_email_unverified") {
    return {
      code: "email_verification",
      error:
        "O destinatario precisa verificar o e-mail no IMVU antes de receber creditos.",
    };
  }
  if (code === "recipient_unavailable") {
    return {
      code: "recipient_unavailable",
      error:
        "O IMVU nao esta liberando o recebimento de creditos para essa conta agora. Nao e o nosso site; tente mais tarde ou outro nick.",
    };
  }
  if (code === "gift_unavailable") {
    return {
      code: "gift_unavailable",
      error:
        "O IMVU nao liberou o envio desse presente para essa conta agora. Tente outro item da wishlist ou mais tarde.",
    };
  }
  if (code === "gift_invalid") {
    return {
      code: "gift_invalid",
      error:
        "Esse item da wishlist nao pode ser enviado agora. Tente outro presente.",
    };
  }
  if (code === "gift_failed") {
    return {
      code: "gift_failed",
      error:
        "O IMVU recusou o envio do presente agora. Tente outro item ou volte mais tarde.",
    };
  }
  if (code === "insufficient_credits") {
    return {
      code: "no_balance",
      error:
        "O bot ficou sem saldo para esse envio. Tente novamente mais tarde.",
    };
  }
  if (code === "recipient_not_found") {
    return {
      code: "not_found",
      error: "Nick nao encontrado no IMVU. Confira o nick e tente de novo.",
    };
  }
  if (code === "rate_limited") {
    return {
      code: "limit",
      error:
        "O IMVU limitou a transferencia agora. Tente novamente mais tarde.",
    };
  }
  if (code === "two_factor") {
    return {
      code: "two_factor",
      error:
        "O envio de creditos do bot esta bloqueado por 2FA. O dono precisa ajustar.",
    };
  }
  if (code === "auth_failed") {
    return {
      code: "auth_failed",
      error:
        "O IMVU recusou as credenciais do bot. O dono precisa conferir a senha.",
    };
  }
  if (
    /insufficient|not enough|sem saldo|saldo insuficiente|no credits/.test(text)
  ) {
    return {
      code: "no_balance",
      error:
        "O bot ficou sem saldo para esse envio. Tente novamente mais tarde.",
    };
  }
  if (
    /not found|invalid.*user|unknown user|invalid.*username|invalid.*avatar|avatar.*not found|does not exist/.test(
      text
    )
  ) {
    return {
      code: "not_found",
      error: "Nick nao encontrado no IMVU. Confira o nick e tente de novo.",
    };
  }
  if (/verified email|email.*verif|verify.*email/.test(text)) {
    return {
      code: "email_verification",
      error:
        "Uma das contas precisa ter o e-mail verificado no IMVU para receber creditos.",
    };
  }
  if (/24 hours|limit|too many|exceeded|transfer.*blocked/.test(text)) {
    return {
      code: "limit",
      error:
        "O IMVU limitou a transferencia agora. Tente novamente mais tarde.",
    };
  }
  if (/password|login|credentials|auth/.test(text)) {
    return {
      code: "auth_failed",
      error:
        "O IMVU recusou as credenciais do bot. O dono precisa conferir a senha.",
    };
  }
  if (error?.code === 107 || /2fa|two.factor|two factor/.test(text)) {
    return {
      code: "two_factor",
      error:
        "O envio de creditos do bot esta bloqueado por 2FA. O dono precisa ajustar.",
    };
  }
  return {
    code: "transfer_failed",
    error: "O IMVU recusou o envio do presente agora. Tente novamente mais tarde.",
  };
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timeout`)),
      Math.max(1_000, Number(ms) || 20_000)
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function claimsOf(state) {
  return Array.isArray(state?.claims) ? state.claims : [];
}

function activeClaim(claim, cutoff) {
  return (
    claim &&
    BLOCK_STATUSES.has(String(claim.status || "")) &&
    Number(claim.created_at) >= cutoff
  );
}

function pruneState(state, nowMs) {
  const cutoff = nowMs - RETENTION_MS;
  state.claims = claimsOf(state).filter(
    (claim) => Number(claim.created_at) >= cutoff
  );
}

function findBlock(state, { nickKey, ipKey, clientKey, fpKey, cutoff }) {
  const claims = claimsOf(state);
  if (
    nickKey &&
    claims.some(
      (claim) => claim.nick_key === nickKey && activeClaim(claim, cutoff)
    )
  ) {
    return "nick";
  }
  if (
    ipKey &&
    claims.some(
      (claim) => claim.ip_key === ipKey && activeClaim(claim, cutoff)
    )
  ) {
    return "ip";
  }
  if (
    clientKey &&
    claims.some(
      (claim) => claim.client_id === clientKey && activeClaim(claim, cutoff)
    )
  ) {
    return "client";
  }
  if (
    fpKey &&
    claims.some(
      (claim) => claim.fingerprint === fpKey && activeClaim(claim, cutoff)
    )
  ) {
    return "fingerprint";
  }
  return "";
}

function recentTotal(state, cutoff) {
  return claimsOf(state)
    .filter((claim) => activeClaim(claim, cutoff))
    .reduce((sum, claim) => sum + (Number(claim.amount) || 0), 0);
}

export function createChristmasGift({
  store = null,
  dbPath,
  db = null,
  maxGiftCredits = DEFAULT_MAX_GIFT_CREDITS,
  dailyBudget = 0,
  resolveNick,
  getWishlist,
  getWallet,
  giveGift,
  now = Date.now,
  log = console,
} = {}) {
  if (typeof resolveNick !== "function") {
    throw new Error("resolveNick obrigatorio");
  }
  if (typeof getWishlist !== "function") {
    throw new Error("getWishlist obrigatorio");
  }
  if (typeof getWallet !== "function") {
    throw new Error("getWallet obrigatorio");
  }
  if (typeof giveGift !== "function") {
    throw new Error("giveGift obrigatorio");
  }

  const claimStore = store || createSqliteStore({ dbPath, db });
  if (
    !claimStore ||
    typeof claimStore.load !== "function" ||
    typeof claimStore.save !== "function"
  ) {
    throw new Error("Store do presente de Natal invalido.");
  }

  const maxGiftCreditsValue = maxCreditsOf(maxGiftCredits);
  const budget = Math.max(0, Math.floor(Number(dailyBudget) || 0));
  const locks = new Set();

  function lockName(kind, value) {
    return `${kind}:${value}`;
  }

  function exactPerson(cleanNick, person) {
    const username = clean(person?.username, MAX_NICK);
    const displayName = clean(person?.displayName, MAX_NICK);
    if (!username) {
      return {
        ok: false,
        code: "not_found",
        error: "Nick nao encontrado no IMVU. Confira o nick e tente de novo.",
      };
    }
    const canonicalKey = keyOf(username, MAX_NICK);
    const strippedKey = keyOf(username.replace(/^Guest_/i, ""), MAX_NICK);
    const displayKey = displayName ? keyOf(displayName, MAX_NICK) : "";
    const accepted = new Set(
      [canonicalKey, strippedKey, displayKey].filter(Boolean)
    );
    if (!accepted.has(keyOf(cleanNick, MAX_NICK))) {
      return {
        ok: false,
        code: "not_found",
        error: "Nick nao encontrado no IMVU. Confira o nick e tente de novo.",
      };
    }
    return { ok: true, username, displayName, canonicalKey };
  }

  function wishlistItems(list) {
    const raw = Array.isArray(list?.items) ? list.items : [];
    return raw
      .map((item) => {
        const price = Math.floor(Number(item?.price));
        return {
          id: clean(item?.id, MAX_NICK),
          name: clean(item?.name, 120),
          price: Number.isFinite(price) ? price : -1,
          listPrice: Math.floor(Number(item?.listPrice)),
          image: clean(item?.image, 500),
          page: clean(item?.page, 500),
        };
      })
      .filter(
        (item) =>
          item.id &&
          item.price > 0 &&
          item.price <= maxGiftCreditsValue
      );
  }

  async function wishlist({ nick } = {}) {
    const cleanNick = clean(nick, MAX_NICK);
    if (!cleanNick) {
      return {
        ok: false,
        code: "invalid_nick",
        error: "Digite um nick valido.",
      };
    }

    let person = null;
    try {
      person = await withTimeout(resolveNick(cleanNick), 15_000, "resolve");
    } catch (error) {
      log.warn?.(`[natal] resolve falhou: ${error?.message || error}`);
      return {
        ok: false,
        code: "lookup_failed",
        error:
          "Nao consegui consultar o nick agora. Tente novamente em instantes.",
      };
    }

    const exact = exactPerson(cleanNick, person);
    if (!exact.ok) return exact;

    let list = null;
    try {
      list = await withTimeout(
        getWishlist(exact.username, maxGiftCreditsValue),
        20_000,
        "wishlist"
      );
    } catch (error) {
      log.warn?.(`[natal] wishlist falhou: ${error?.message || error}`);
      return {
        ok: false,
        code: "wishlist_unavailable",
        error:
          "Nao consegui ler a wishlist agora. Tente novamente em instantes.",
      };
    }

    const items = wishlistItems(list);
    return {
      ok: true,
      username: exact.username,
      displayName: exact.displayName || exact.username,
      maxCredits: maxGiftCreditsValue,
      items,
    };
  }

  function already(field) {
    log.info?.(`[natal] bloqueado por ${field}`);
    return {
      ok: false,
      code: "already_claimed",
      error: "Voce ja resgatou nas ultimas 24 horas. Volte amanha.",
    };
  }

  async function claim({
    nick,
    productId = "",
    ip = "",
    clientId = "",
    fingerprint = "",
  } = {}) {
    const cleanNick = clean(nick, MAX_NICK);
    if (!cleanNick) {
      return {
        ok: false,
        code: "invalid_nick",
        error: "Digite um nick valido.",
      };
    }

    const nickKey = keyOf(cleanNick, MAX_NICK);
    const ipKey = keyOf(ip);
    const clientKey = keyOf(clientId);
    const fpKey = keyOf(fingerprint);
    const acquired = [
      lockName("nick", nickKey),
      ipKey ? lockName("ip", ipKey) : "",
      clientKey ? lockName("client", clientKey) : "",
      fpKey ? lockName("fp", fpKey) : "",
    ].filter(Boolean);

    // Duas requisicoes simultaneas do mesmo nick/IP nao podem passar juntas.
    if (acquired.some((key) => locks.has(key))) {
      return {
        ok: false,
        code: "busy",
        error: "Ja existe um resgate em andamento. Aguarde alguns segundos.",
      };
    }
    for (const key of acquired) locks.add(key);

    try {
      const startedAt = now();
      const cutoff = startedAt - DAY_MS;

      let state;
      try {
        state = await withTimeout(claimStore.load(), 20_000, "state");
      } catch (error) {
        log.warn?.(`[natal] load do estado falhou: ${error?.message || error}`);
        return {
          ok: false,
          code: "persistence_unavailable",
          error:
            "Nao consegui carregar o controle do presente agora. Tente novamente em instantes.",
        };
      }

      if (!state || typeof state !== "object") {
        state = { version: 1, claims: [] };
      }
      pruneState(state, startedAt);

      const earlyBlock = findBlock(state, {
        nickKey,
        ipKey,
        clientKey,
        fpKey,
        cutoff,
      });
      if (earlyBlock) return already(earlyBlock);

      let person = null;
      try {
        person = await withTimeout(resolveNick(cleanNick), 15_000, "resolve");
      } catch (error) {
        log.warn?.(`[natal] resolve falhou: ${error?.message || error}`);
        return {
          ok: false,
          code: "lookup_failed",
          error:
            "Nao consegui consultar o nick agora. Tente novamente em instantes.",
        };
      }

      const exact = exactPerson(cleanNick, person);
      if (!exact.ok) return exact;
      const username = exact.username;
      const displayName = exact.displayName;
      const canonicalKey = exact.canonicalKey;

      if (canonicalKey !== nickKey) {
        const lateBlock = findBlock(state, {
          nickKey: canonicalKey,
          ipKey,
          clientKey,
          fpKey,
          cutoff,
        });
        if (lateBlock) return already(lateBlock);
      }

      let list = null;
      try {
        list = await withTimeout(
          getWishlist(username, maxGiftCreditsValue),
          20_000,
          "wishlist"
        );
      } catch (error) {
        log.warn?.(`[natal] wishlist falhou: ${error?.message || error}`);
        return {
          ok: false,
          code: "wishlist_unavailable",
          error:
            "Nao consegui ler a wishlist agora. Tente novamente em instantes.",
        };
      }

      const items = wishlistItems(list);
      if (!items.length) {
        return {
          ok: false,
          code: "wishlist_empty",
          error: `Essa conta nao tem nenhum presente de ate ${maxGiftCreditsValue} creditos na wishlist. Nao da para enviar.`,
        };
      }

      const wantedProduct = clean(productId, MAX_NICK);
      const product = wantedProduct
        ? items.find((item) => String(item.id) === wantedProduct)
        : items[0];
      if (!product) {
        return {
          ok: false,
          code: "product_not_allowed",
          error: `Esse presente nao esta na wishlist ou passa do limite de ${maxGiftCreditsValue} creditos.`,
        };
      }

      const price = product.price;
      const productName = product.name || "Presente";

      let wallet = null;
      try {
        wallet = await withTimeout(getWallet(), 15_000, "wallet");
      } catch (error) {
        log.warn?.(`[natal] wallet falhou: ${error?.message || error}`);
        return {
          ok: false,
          code: "wallet_unavailable",
          error:
            "Nao consegui conferir o saldo do bot agora. Tente novamente em instantes.",
        };
      }

      const credits = Number(wallet?.credits) || 0;
      if (wallet?.credit_2fa_required) {
        return {
          ok: false,
          code: "two_factor",
          error:
            "O envio de creditos do bot esta bloqueado por 2FA. O dono precisa ajustar.",
        };
      }
      if (credits < price) {
        log.warn?.(`[natal] sem saldo: ${credits} < ${price}`);
        return {
          ok: false,
          code: "no_balance",
          error:
            "O presente esta temporariamente indisponivel: o bot ainda nao tem saldo. Tente novamente mais tarde.",
        };
      }

      if (budget > 0 && recentTotal(state, cutoff) + price > budget) {
        return {
          ok: false,
          code: "budget",
          error: "O limite de presentes de hoje foi atingido. Volte amanha.",
        };
      }

      const transactionId = randomUUID();
      const createdAt = now();
      const record = {
        nick: cleanNick,
        nick_key: canonicalKey,
        username,
        ip: clean(ip),
        ip_key: ipKey,
        client_id: clean(clientId),
        fingerprint: clean(fingerprint),
        amount: price,
        product_id: product.id,
        product_name: productName,
        transaction_id: transactionId,
        status: "pending",
        receipt: "",
        error: "",
        created_at: createdAt,
        updated_at: createdAt,
      };

      state.claims.push(record);

      // Persiste o pending ANTES de transferir. Se isso falhar, nao envia.
      try {
        await withTimeout(claimStore.save(state), 20_000, "state");
      } catch (error) {
        log.warn?.(
          `[natal] pending nao persistiu: ${error?.message || error}`
        );
        if (error?.code === "GITHUB_CONFLICT") {
          return {
            ok: false,
            code: "busy",
            error:
              "Ja existe um resgate em andamento. Aguarde alguns segundos.",
          };
        }
        return {
          ok: false,
          code: "persistence_unavailable",
          error:
            "Nao consegui salvar o controle do presente agora. Tente novamente em instantes.",
        };
      }

      async function persistCurrent(message) {
        try {
          await withTimeout(claimStore.save(state), 20_000, "state");
          return true;
        } catch (error) {
          log.warn?.(
            `[natal] estado ${message} nao persistiu: ${error?.message || error}`
          );
          return false;
        }
      }

      try {
        const result = await giveGift({
          username,
          productId: product.id,
          price,
          productName,
          transactionId,
        });

        const failure = failedResult(result);
        if (failure) {
          const error = new Error(failure);
          error.name = "XmlRpcFault";
          error.code = 0;
          throw error;
        }

        record.status = "sent";
        record.receipt = receiptText(result);
        record.error = "";
        record.updated_at = now();
        await persistCurrent("sent");

        return {
          ok: true,
          amount: price,
          productId: product.id,
          productName,
          productImage: product.image,
          username,
          displayName: displayName || username,
          transactionId,
          message: `Presente enviado! ${productName} (${price} creditos) foi para ${
            displayName || username
          }.`,
        };
      } catch (error) {
        const preflight = isPreflight(error);
        const fault = isFault(error);
        const status = preflight || fault ? "failed" : "unknown";
        const errorText = faultText(error);

        record.status = status;
        record.receipt = "";
        record.error = errorText;
        record.updated_at = now();
        await persistCurrent(status);

        log.warn?.(
          `[natal] envio ${status} (${username}, ${transactionId}): ${errorText}`
        );

        if (preflight) {
          return {
            ok: false,
            code: "transfer_failed",
            error:
              "O bot nao estava pronto para enviar. Tente novamente em instantes.",
            transactionId,
          };
        }
        if (fault) {
          return {
            ok: false,
            ...friendlyFault(error),
            transactionId,
          };
        }
        return {
          ok: false,
          code: "unknown",
          error:
            "Nao consegui confirmar o envio do presente. Se os creditos nao aparecerem, fale com o dono e informe o codigo abaixo.",
          transactionId,
        };
      }
    } catch (error) {
      log.error?.(`[natal] erro inesperado: ${error?.stack || error}`);
      return {
        ok: false,
        code: "error",
        error: "Nao consegui processar o presente agora. Tente novamente.",
      };
    } finally {
      for (const key of acquired) locks.delete(key);
    }
  }

  function close() {
    claimStore.close?.();
  }

  return { claim, wishlist, close };
}

import test from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { createChristmasGift } from "../src/christmas.js";

const DAY = 24 * 60 * 60 * 1000;
const QUIET = { info() {}, warn() {}, error() {} };

function setup(overrides = {}) {
  const db = new Database(":memory:");
  let clock = 1_000_000;
  const calls = { give: [] };
  const product = {
    id: "75139017",
    name: "Test Gift",
    price: 200,
    image: "",
    page: "",
  };
  const gift = createChristmasGift({
    db,
    now: () => clock,
    log: QUIET,
    resolveNick: async (nick) => ({ username: nick }),
    getWishlist: async () => ({ ok: true, items: [product] }),
    getWallet: async () => ({ credits: 1000, credit_2fa_required: false }),
    giveGift: async (payload) => {
      calls.give.push(payload);
      return { status: "success" };
    },
    ...overrides,
  });
  return { db, gift, calls, tick: (value) => { clock = value; } };
}

function countRows(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM christmas_claims").get().n;
}

function statuses(db) {
  return db.prepare("SELECT status FROM christmas_claims ORDER BY id").all().map((row) => row.status);
}

test("envia 200 e bloqueia o mesmo nick por 24h", async (t) => {
  const { db, gift, calls, tick } = setup();
  t.after(() => db.close());

  const first = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(first.ok, true);
  assert.equal(first.amount, 200);
  assert.equal(first.username, "Alice");
  assert.equal(calls.give.length, 1);

  const second = await gift.claim({
    nick: "alice",
    ip: "2.2.2.2",
    clientId: "client-bbbb",
    fingerprint: "fp_22222222",
  });
  assert.equal(second.code, "already_claimed");
  assert.equal(calls.give.length, 1);

  tick(1_000_000 + DAY + 1);
  const third = await gift.claim({
    nick: "Alice",
    ip: "2.2.2.2",
    clientId: "client-bbbb",
    fingerprint: "fp_22222222",
  });
  assert.equal(third.ok, true);
  assert.equal(calls.give.length, 2);
});

test("wishlist filtra ate 600 e envia o item escolhido", async (t) => {
  const { db, gift, calls } = setup({
    getWishlist: async () => ({
      ok: true,
      items: [
        { id: "1", name: "Caro", price: 700, image: "", page: "" },
        { id: "2", name: "Bom", price: 599, image: "", page: "" },
      ],
    }),
  });
  t.after(() => db.close());

  const list = await gift.wishlist({ nick: "Alice" });
  assert.equal(list.ok, true);
  assert.deepEqual(list.items.map((item) => item.id), ["2"]);

  const result = await gift.claim({
    nick: "Alice",
    productId: "2",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(result.ok, true);
  assert.equal(result.amount, 599);
  assert.equal(calls.give.length, 1);
  assert.equal(calls.give[0].productId, "2");
  assert.equal(calls.give[0].price, 599);
});

test("sem item ate 600 nao envia nada", async (t) => {
  const { db, gift, calls } = setup({
    getWishlist: async () => ({
      ok: true,
      items: [{ id: "1", name: "Caro", price: 601, image: "", page: "" }],
    }),
  });
  t.after(() => db.close());

  const list = await gift.wishlist({ nick: "Alice" });
  assert.equal(list.ok, true);
  assert.equal(list.items.length, 0);

  const result = await gift.claim({
    nick: "Alice",
    productId: "1",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(result.code, "wishlist_empty");
  assert.equal(calls.give.length, 0);
  assert.equal(countRows(db), 0);
});

test("sem saldo real nao envia e nao registra", async (t) => {
  const { db, gift, calls } = setup({
    getWallet: async () => ({ credits: 199, credit_2fa_required: false }),
  });
  t.after(() => db.close());

  const result = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(result.code, "no_balance");
  assert.equal(calls.give.length, 0);
  assert.equal(countRows(db), 0);
});

test("bloqueia por IP, navegador e fingerprint", async (t) => {
  const { db, gift } = setup();
  t.after(() => db.close());

  assert.equal((await gift.claim({
    nick: "Alice",
    ip: "10.0.0.1",
    clientId: "client-a",
    fingerprint: "fp_aaaaaaaa",
  })).ok, true);

  assert.equal((await gift.claim({
    nick: "Bob",
    ip: "10.0.0.1",
    clientId: "client-b",
    fingerprint: "fp_bbbbbbbb",
  })).code, "already_claimed");

  assert.equal((await gift.claim({
    nick: "Bob",
    ip: "10.0.0.2",
    clientId: "client-a",
    fingerprint: "fp_bbbbbbbb",
  })).code, "already_claimed");

  assert.equal((await gift.claim({
    nick: "Bob",
    ip: "10.0.0.2",
    clientId: "client-b",
    fingerprint: "fp_aaaaaaaa",
  })).code, "already_claimed");

  assert.equal((await gift.claim({
    nick: "Bob",
    ip: "10.0.0.2",
    clientId: "client-b",
    fingerprint: "fp_bbbbbbbb",
  })).ok, true);
});

test("nick inexato nao envia", async (t) => {
  const { db, gift, calls } = setup({
    resolveNick: async () => ({ username: "Alicia" }),
  });
  t.after(() => db.close());

  const result = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(result.code, "not_found");
  assert.equal(calls.give.length, 0);
  assert.equal(countRows(db), 0);
});

test("falha de XML-RPC libera nova tentativa", async (t) => {
  let fail = true;
  const { db, gift } = setup({
    giveGift: async () => {
      if (fail) {
        const error = new Error("server busy");
        error.name = "XmlRpcFault";
        error.code = 500;
        throw error;
      }
      return ["ok"];
    },
  });
  t.after(() => db.close());

  const first = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(first.code, "transfer_failed");
  assert.deepEqual(statuses(db), ["failed"]);

  fail = false;
  const second = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(second.ok, true);
  assert.deepEqual(statuses(db), ["failed", "sent"]);
});

test("e-mail nao verificado libera nova tentativa", async (t) => {
  let fail = true;
  const { db, gift } = setup({
    giveGift: async () => {
      if (fail) {
        const error = new Error("recipient email is not verified");
        error.name = "CreditTransferFault";
        error.code = "recipient_email_unverified";
        throw error;
      }
      return ["ok"];
    },
  });
  t.after(() => db.close());

  const first = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(first.code, "email_verification");
  assert.deepEqual(statuses(db), ["failed"]);

  fail = false;
  const second = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(second.ok, true);
  assert.deepEqual(statuses(db), ["failed", "sent"]);
});

test("erro indeterminado bloqueia para evitar envio duplo", async (t) => {
  const { db, gift } = setup({
    giveGift: async () => {
      throw new Error("network down");
    },
  });
  t.after(() => db.close());

  const first = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(first.code, "unknown");
  assert.deepEqual(statuses(db), ["unknown"]);

  const second = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(second.code, "already_claimed");
});

test("respeita orcamento diario", async (t) => {
  const { db, gift } = setup({ dailyBudget: 400 });
  t.after(() => db.close());

  assert.equal((await gift.claim({
    nick: "Alice",
    ip: "10.0.0.1",
    clientId: "client-a",
    fingerprint: "fp_aaaaaaaa",
  })).ok, true);
  assert.equal((await gift.claim({
    nick: "Bob",
    ip: "10.0.0.2",
    clientId: "client-b",
    fingerprint: "fp_bbbbbbbb",
  })).ok, true);
  assert.equal((await gift.claim({
    nick: "Carol",
    ip: "10.0.0.3",
    clientId: "client-c",
    fingerprint: "fp_cccccccc",
  })).code, "budget");
});

test("claim simultaneo retorna busy", async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { db, gift } = setup({
    giveGift: async () => {
      await gate;
      return ["ok"];
    },
  });
  t.after(() => db.close());

  const first = gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  const second = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(second.code, "busy");
  release();
  assert.equal((await first).ok, true);
});

test("aceita Guest_/display name mas envia para o username real", async (t) => {
  const { db, gift, calls } = setup({
    resolveNick: async () => ({
      username: "Guest_tropinha1",
      displayName: "tropinha",
    }),
  });
  t.after(() => db.close());

  const first = await gift.claim({
    nick: "tropinha1",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(first.ok, true);
  assert.equal(first.username, "Guest_tropinha1");
  assert.equal(first.displayName, "tropinha");
  assert.equal(calls.give[0].username, "Guest_tropinha1");

  const second = await gift.claim({
    nick: "tropinha",
    ip: "2.2.2.2",
    clientId: "client-bbbb",
    fingerprint: "fp_22222222",
  });
  assert.equal(second.code, "already_claimed");
  assert.equal(calls.give.length, 1);
});

test("resposta de erro do gateway nao vira sucesso", async (t) => {
  const { db, gift } = setup({
    giveGift: async () => "Insufficient credits",
  });
  t.after(() => db.close());

  const result = await gift.claim({
    nick: "Alice",
    ip: "1.1.1.1",
    clientId: "client-aaaa",
    fingerprint: "fp_11111111",
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "no_balance");
  assert.deepEqual(statuses(db), ["failed"]);
});

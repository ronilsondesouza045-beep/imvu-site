import test from "node:test";
import assert from "node:assert/strict";
import { guardianBot } from "../src/guardianBot.js";

function fakeClient(overrides = {}) {
  return {
    authenticated: true,
    rest: { cid: "394019688" },
    utils: {
      id: async () => "391509865",
    },
    request: async () => ({ ok: true }),
    ...overrides,
  };
}

test("giveCredits usa o endpoint normal de gifts com credit_amount", async (t) => {
  const originalEnsure = guardianBot.ensureBot;
  const originalClient = guardianBot.client;
  const calls = [];
  guardianBot.ensureBot = async () => {};
  guardianBot.client = fakeClient({
    request: async (url, options) => {
      calls.push({ url, options });
      return { id: "https://api.imvu.com/user/user-394019688/gifts/gift-1" };
    },
  });
  t.after(() => {
    guardianBot.ensureBot = originalEnsure;
    guardianBot.client = originalClient;
  });

  const result = await guardianBot.giveCredits({
    username: "tropinha1",
    amount: 200,
    transactionId: "tx-123",
  });

  assert.equal(
    result.id,
    "https://api.imvu.com/user/user-394019688/gifts/gift-1"
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/user/user-394019688/gifts");
  assert.equal(calls[0].options.method, "POST");
  assert.deepEqual(calls[0].options.data, {
    message: "",
    is_thank_you: false,
    txn_id: "tx-123",
    type: 0,
    credit_amount: 200,
    id: "https://api.imvu.com/user/user-391509865",
  });
});

test("giveCredits sinaliza e-mail nao verificado do destinatario", async (t) => {
  const originalEnsure = guardianBot.ensureBot;
  const originalClient = guardianBot.client;
  guardianBot.ensureBot = async () => {};
  guardianBot.client = fakeClient({
    request: async () => {
      const error = new Error("recipient email is not verified");
      error.name = "IMVUAPIError";
      error.apiCode = "recipient_email_unverified";
      throw error;
    },
  });
  t.after(() => {
    guardianBot.ensureBot = originalEnsure;
    guardianBot.client = originalClient;
  });

  await assert.rejects(
    guardianBot.giveCredits({
      username: "tropinha1",
      amount: 200,
      transactionId: "tx-456",
    }),
    (error) => {
      assert.equal(error.name, "CreditTransferFault");
      assert.equal(error.code, "recipient_email_unverified");
      return true;
    }
  );
});

test("giveCredits sinaliza conta indisponivel para receber creditos", async (t) => {
  const originalEnsure = guardianBot.ensureBot;
  const originalClient = guardianBot.client;
  guardianBot.ensureBot = async () => {};
  guardianBot.client = fakeClient({
    request: async () => {
      const error = new Error(
        "Transferring Credits to this customer is currently not available. Please try again later"
      );
      error.name = "IMVUAPIError";
      error.apiCode = "USER_GIFT-204";
      throw error;
    },
  });
  t.after(() => {
    guardianBot.ensureBot = originalEnsure;
    guardianBot.client = originalClient;
  });

  await assert.rejects(
    guardianBot.giveCredits({
      username: "lsaory",
      amount: 200,
      transactionId: "tx-789",
    }),
    (error) => {
      assert.equal(error.name, "CreditTransferFault");
      assert.equal(error.code, "recipient_unavailable");
      return true;
    }
  );
});

test("wishlist usa o limite de 600 e ignora item nao compravel", async (t) => {
  const originalEnsure = guardianBot.ensureBot;
  const originalClient = guardianBot.client;
  guardianBot.ensureBot = async () => {};
  guardianBot.client = fakeClient({
    users: {
      fetch: async () => ({
        id: "222899498",
        username: "lsaory",
        displayName: "lSaory",
        wishlist: async () => ({
          page: async () => [
            {
              id: "1",
              name: "Caro",
              price: 700,
              discountPrice: -1,
              image: "",
              page: "",
              isPurchasable: true,
            },
            {
              id: "2",
              name: "Bom",
              price: 630,
              discountPrice: 599,
              image: "",
              page: "",
              isPurchasable: true,
            },
            {
              id: "3",
              name: "Bloqueado",
              price: 500,
              discountPrice: -1,
              image: "",
              page: "",
              isPurchasable: false,
            },
          ],
        }),
      }),
    },
  });
  t.after(() => {
    guardianBot.ensureBot = originalEnsure;
    guardianBot.client = originalClient;
  });

  const list = await guardianBot.wishlist({
    username: "lsaory",
    maxCredits: 600,
  });
  assert.equal(list.ok, true);
  assert.deepEqual(list.items.map((item) => item.id), ["2"]);
  assert.equal(list.items[0].price, 599);
});

test("giveGift envia produto com product_id numerico e type 1", async (t) => {
  const originalEnsure = guardianBot.ensureBot;
  const originalClient = guardianBot.client;
  const calls = [];
  guardianBot.ensureBot = async () => {};
  guardianBot.client = fakeClient({
    request: async (url, options) => {
      calls.push({ url, options });
      return { status: "success" };
    },
  });
  t.after(() => {
    guardianBot.ensureBot = originalEnsure;
    guardianBot.client = originalClient;
  });

  const result = await guardianBot.giveGift({
    username: "lsaory",
    productId: "2",
    message: "Feliz Natal!",
    transactionId: "tx-gift-1",
  });

  assert.equal(result.status, "success");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/user/user-394019688/gifts");
  assert.deepEqual(calls[0].options.data, {
    id: "https://api.imvu.com/user/user-391509865",
    product_id: 2,
    is_thank_you: false,
    txn_id: "tx-gift-1",
    type: 1,
    message: "Feliz Natal!",
  });
});
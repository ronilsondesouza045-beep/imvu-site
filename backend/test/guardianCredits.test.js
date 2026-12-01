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

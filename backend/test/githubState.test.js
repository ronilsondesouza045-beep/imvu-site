import test from "node:test";
import assert from "node:assert/strict";
import {
  createGitHubStateStore,
  GitHubStateConflictError,
  parseGitHubDb,
} from "../src/githubState.js";

const QUIET = { info() {}, warn() {}, error() {} };

test("parseGitHubDb aceita github:owner/repo/caminho e rejeita o resto", () => {
  assert.deepEqual(
    parseGitHubDb("github:ronis/imvu-natal-state/state/christmas.json"),
    {
      owner: "ronis",
      repo: "imvu-natal-state",
      path: "state/christmas.json",
    }
  );
  assert.equal(parseGitHubDb("/var/data/christmas.db"), null);
  assert.equal(parseGitHubDb(""), null);
  assert.throws(
    () => parseGitHubDb("github:owner/repo"),
    /CHRISTMAS_DB invalido/
  );
});

test("github store cria, carrega e atualiza o estado com SHA", async () => {
  let remote = null;
  const puts = [];
  const fetchImpl = async (_url, init = {}) => {
    const method = init.method || "GET";
    if (method === "GET") {
      if (!remote) return new Response("", { status: 404 });
      return new Response(
        JSON.stringify({ content: remote.content, sha: remote.sha }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (method === "PUT") {
      const payload = JSON.parse(init.body);
      puts.push(payload);
      if (payload.sha !== remote?.sha) {
        return new Response("conflict", { status: 409 });
      }
      remote = { content: payload.content, sha: `sha-${puts.length}` };
      return new Response(
        JSON.stringify({ content: { sha: remote.sha } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response("", { status: 404 });
  };

  const store = createGitHubStateStore({
    token: "token",
    owner: "owner",
    repo: "repo",
    path: "state/christmas.json",
    fetchImpl,
    log: QUIET,
  });

  const empty = await store.load();
  assert.deepEqual(empty.claims, []);

  const state = {
    version: 1,
    claims: [
      {
        nick: "Alice",
        nick_key: "alice",
        username: "Alice",
        ip: "1.1.1.1",
        ip_key: "1.1.1.1",
        client_id: "client-a",
        fingerprint: "fp_a",
        amount: 200,
        transaction_id: "tx-1",
        status: "sent",
        receipt: "ok",
        error: "",
        created_at: 1_000,
        updated_at: 1_000,
      },
    ],
  };
  await store.save(state);
  assert.equal(puts.length, 1);
  assert.equal(puts[0].sha, undefined);
  assert.deepEqual(
    JSON.parse(Buffer.from(puts[0].content, "base64").toString("utf8")),
    state
  );

  const loaded = await store.load();
  assert.deepEqual(loaded.claims, state.claims);

  await store.save(state);
  assert.equal(puts.length, 2);
  assert.equal(puts[1].sha, "sha-1");
});

test("github store converte conflito de SHA em GitHubStateConflictError", async () => {
  const content = Buffer.from(
    JSON.stringify({ version: 1, claims: [] }),
    "utf8"
  ).toString("base64");
  const fetchImpl = async (_url, init = {}) => {
    if ((init.method || "GET") === "GET") {
      return new Response(JSON.stringify({ content, sha: "sha-old" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("conflict", { status: 409 });
  };

  const store = createGitHubStateStore({
    token: "token",
    owner: "owner",
    repo: "repo",
    path: "state/christmas.json",
    fetchImpl,
    log: QUIET,
  });

  await store.load();
  await assert.rejects(
    () => store.save({ version: 1, claims: [] }),
    (error) => {
      assert.ok(error instanceof GitHubStateConflictError);
      assert.equal(error.code, "GITHUB_CONFLICT");
      return true;
    }
  );
});

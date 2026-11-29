import test from "node:test";
import assert from "node:assert/strict";
import { buscarPorGrafoSocial } from "../src/socialGraph.js";

function friendsEnvelope(targetCid, friends) {
  const den = {
    [`https://api.imvu.com/user/user-${targetCid}/friends`]: {
      data: {
        items: friends.map(
          (friend) => `https://api.imvu.com/user/user-${friend.cid}`
        ),
      },
    },
  };
  for (const friend of friends) {
    den[`https://api.imvu.com/user/user-${friend.cid}`] = {
      data: {
        username: friend.username,
        display_name: friend.username,
        online: friend.online,
      },
    };
  }
  return { denormalized: den };
}

test("buscarPorGrafoSocial acha o alvo no roster de uma amiga online", async () => {
  const calls = { currentRoom: [], roster: [] };
  const api = {
    getJson: async () =>
      friendsEnvelope("123", [
        { cid: "11", username: "amiga1", online: true },
        { cid: "22", username: "amiga2", online: false },
      ]),
    friendCidsOf: async () => new Set(),
    presence: async () => false,
    currentRoom: async (cid) => {
      calls.currentRoom.push(cid);
      return cid === "11" ? "999-1" : "";
    },
    roster: async (rid) => {
      calls.roster.push(rid);
      return [
        { cid: "123", username: "alvo", displayName: "Alvo" },
        { cid: "11", username: "amiga1", displayName: "Amiga 1" },
      ];
    },
    roomInfo: async (rid) => ({
      roomId: rid,
      name: "Casa da Amiga",
      privacy: "private",
      owner: "amiga1",
      occupancy: 2,
    }),
    usernameOf: async () => "amiga1",
  };

  const result = await buscarPorGrafoSocial("123", {
    api,
    log: { warn: () => {} },
    deadlineMs: 3000,
  });

  assert.ok(result);
  assert.equal(result.room.roomId, "999-1");
  assert.equal(result.room.name, "Casa da Amiga");
  assert.equal(result.room.source, "social_graph");
  assert.equal(result.room.detectedBy, "social_graph");
  assert.equal(result.room.owner, "amiga1");
  assert.equal(result.occupants.length, 2);
  assert.deepEqual(calls.currentRoom, ["11"]);
  assert.deepEqual(calls.roster, ["999-1"]);
});

test("buscarPorGrafoSocial retorna null quando nenhuma amiga online tem o alvo", async () => {
  const api = {
    getJson: async () =>
      friendsEnvelope("456", [
        { cid: "33", username: "amiga3", online: true },
      ]),
    friendCidsOf: async () => new Set(),
    presence: async () => false,
    currentRoom: async () => "888-1",
    roster: async () => [{ cid: "33", username: "amiga3" }],
    roomInfo: async () => null,
    usernameOf: async () => "amiga3",
  };

  const result = await buscarPorGrafoSocial("456", {
    api,
    log: { warn: () => {} },
    deadlineMs: 3000,
  });

  assert.equal(result, null);
});

test("buscarPorGrafoSocial retorna null sem amigos", async () => {
  const api = {
    getJson: async () => friendsEnvelope("789", []),
    friendCidsOf: async () => new Set(),
    presence: async () => false,
    currentRoom: async () => "",
    roster: async () => [],
    roomInfo: async () => null,
    usernameOf: async () => "",
  };

  const result = await buscarPorGrafoSocial("789", {
    api,
    log: { warn: () => {} },
    deadlineMs: 3000,
  });

  assert.equal(result, null);
});

test("buscarPorGrafoSocial cai na My Room do amigo sem current_room", async () => {
  const api = {
    getJson: async () =>
      friendsEnvelope("321", [
        { cid: "44", username: "amigo44", online: true },
      ]),
    presence: async () => false,
    currentRoom: async () => "",
    roster: async (rid) =>
      rid === "44-1"
        ? [
            { cid: "321", username: "alvo", displayName: "Alvo" },
            { cid: "44", username: "amigo44", displayName: "Amigo 44" },
          ]
        : [],
    roomInfo: async (rid) => ({
      roomId: rid,
      name: "My Room",
      privacy: "private",
      owner: "amigo44",
      occupancy: 2,
    }),
    usernameOf: async () => "amigo44",
  };

  const result = await buscarPorGrafoSocial("321", {
    api,
    log: { info: () => {}, warn: () => {} },
    deadlineMs: 3000,
  });

  assert.ok(result);
  assert.equal(result.room.roomId, "44-1");
  assert.equal(result.room.source, "social_graph");
  assert.equal(result.viaFriend.viaMyRoom, true);
});

test("buscarPorGrafoSocial retorna null em 403 da lista de amigos", async () => {
  const logs = [];
  const api = {
    lastStatus: 403,
    getJson: async () => null,
    presence: async () => false,
    currentRoom: async () => "",
    roster: async () => [],
    roomInfo: async () => null,
    usernameOf: async () => "",
  };

  const result = await buscarPorGrafoSocial("890", {
    api,
    log: {
      info: () => {},
      warn: (message) => logs.push(message),
    },
    deadlineMs: 3000,
  });

  assert.equal(result, null);
  assert.ok(logs.includes("Lista de amigos bloqueada por privacidade"));
});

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

test("buscarPorGrafoSocial cai nos seguidores quando amigos dao 403", async () => {
  const api = {
    lastStatus: 0,
    getJson: async (path) => {
      if (String(path).includes("/friends")) {
        api.lastStatus = 403;
        return null;
      }
      if (String(path).includes("/subscribers")) {
        api.lastStatus = 200;
        return friendsEnvelope("910", [
          { cid: "66", username: "seguidora66", online: true },
          { cid: "67", username: "seguidora67", online: false },
        ]);
      }
      return null;
    },
    presence: async () => false,
    currentRoom: async (cid) => (cid === "66" ? "777-1" : ""),
    roster: async () => [
      { cid: "910", username: "alvo", displayName: "Alvo" },
      { cid: "66", username: "seguidora66", displayName: "Seguidora 66" },
    ],
    roomInfo: async (rid) => ({
      roomId: rid,
      name: "Sala da Seguidora",
      privacy: "private",
      owner: "seguidora66",
      occupancy: 2,
    }),
    usernameOf: async () => "seguidora66",
  };

  const result = await buscarPorGrafoSocial("910", {
    api,
    log: { info: () => {}, warn: () => {} },
    deadlineMs: 10_000,
  });

  assert.ok(result);
  assert.equal(result.room.roomId, "777-1");
  assert.equal(result.room.source, "social_graph_followers");
  assert.equal(result.room.detectedBy, "social_graph_followers");
  assert.equal(result.viaFriend.cid, "66");
});

test("buscarPorGrafoSocial usa My Room do seguidor sem current_room", async () => {
  const api = {
    lastStatus: 403,
    getJson: async (path) => {
      if (String(path).includes("/friends")) {
        api.lastStatus = 403;
        return null;
      }
      if (String(path).includes("/subscribers")) {
        api.lastStatus = 200;
        return friendsEnvelope("913", [
          { cid: "77", username: "seguidora77", online: true },
        ]);
      }
      return null;
    },
    presence: async () => false,
    currentRoom: async () => "",
    roster: async (rid) =>
      rid === "77-1"
        ? [
            { cid: "913", username: "alvo", displayName: "Alvo" },
            { cid: "77", username: "seguidora77", displayName: "Seguidora 77" },
          ]
        : [],
    roomInfo: async (rid) => ({
      roomId: rid,
      name: "My Room",
      privacy: "private",
      owner: "seguidora77",
      occupancy: 2,
    }),
    usernameOf: async () => "seguidora77",
  };

  const result = await buscarPorGrafoSocial("913", {
    api,
    log: { info: () => {}, warn: () => {} },
    deadlineMs: 10_000,
  });

  assert.ok(result);
  assert.equal(result.room.roomId, "77-1");
  assert.equal(result.room.source, "social_graph_followers");
  assert.equal(result.viaFriend.viaMyRoom, true);
});

test("buscarPorGrafoSocial limita a 20 seguidores online", async () => {
  const online = Array.from({ length: 25 }, (_, index) => ({
    cid: String(100 + index),
    username: `online${index}`,
    online: true,
  }));
  const offline = Array.from({ length: 5 }, (_, index) => ({
    cid: String(200 + index),
    username: `offline${index}`,
    online: false,
  }));
  const roomsChecked = [];
  const api = {
    lastStatus: 403,
    getJson: async (path) => {
      if (String(path).includes("/friends")) {
        api.lastStatus = 403;
        return null;
      }
      if (String(path).includes("/subscribers")) {
        api.lastStatus = 200;
        return friendsEnvelope("914", [...online, ...offline]);
      }
      return null;
    },
    presence: async () => false,
    currentRoom: async (cid) => {
      roomsChecked.push(cid);
      return `room-${cid}`.replace("room-", "") + "-1";
    },
    roster: async () => [{ cid: "999", username: "outra" }],
    roomInfo: async () => null,
    usernameOf: async () => "",
  };

  const result = await buscarPorGrafoSocial("914", {
    api,
    log: { info: () => {}, warn: () => {} },
    deadlineMs: 15_000,
  });

  assert.equal(result, null);
  assert.equal(roomsChecked.length, 20);
  assert.ok(roomsChecked.every((cid) => Number(cid) < 200));
});

test("buscarPorGrafoSocial usa Following quando amigos e seguidores falham", async () => {
  const logs = [];
  const api = {
    lastStatus: 0,
    getJson: async (path) => {
      if (String(path).includes("/friends")) {
        api.lastStatus = 403;
        return null;
      }
      if (String(path).includes("/subscribers")) {
        api.lastStatus = 403;
        return null;
      }
      if (String(path).includes("/subscriptions")) {
        api.lastStatus = 200;
        return friendsEnvelope("920", [
          { cid: "88", username: "seguindo88", online: true },
        ]);
      }
      return null;
    },
    presence: async () => false,
    currentRoom: async (cid) => (cid === "88" ? "555-1" : ""),
    roster: async () => [
      { cid: "920", username: "alvo", displayName: "Alvo" },
      { cid: "88", username: "seguindo88", displayName: "Seguindo 88" },
    ],
    roomInfo: async (rid) => ({
      roomId: rid,
      name: "Sala do Following",
      privacy: "private",
      owner: "seguindo88",
      occupancy: 2,
    }),
    usernameOf: async () => "seguindo88",
  };

  const result = await buscarPorGrafoSocial("920", {
    api,
    log: {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
    },
    deadlineMs: 12_000,
  });

  assert.ok(result);
  assert.equal(result.room.roomId, "555-1");
  assert.equal(result.room.source, "social_graph_following");
  assert.equal(result.room.detectedBy, "social_graph_following");
  assert.ok(logs.includes("Tentando grafo social via Following..."));
  assert.ok(
    logs.some((message) =>
      message.includes(
        "pessoas online encontradas na lista de Following"
      )
    )
  );
});

test("buscarPorGrafoSocial retorna null em 403 do Following", async () => {
  const logs = [];
  const api = {
    lastStatus: 0,
    getJson: async (path) => {
      if (String(path).includes("/friends")) {
        api.lastStatus = 403;
        return null;
      }
      if (String(path).includes("/subscribers")) {
        api.lastStatus = 403;
        return null;
      }
      if (String(path).includes("/subscriptions")) {
        api.lastStatus = 403;
        return null;
      }
      return null;
    },
    presence: async () => false,
    currentRoom: async () => "",
    roster: async () => [],
    roomInfo: async () => null,
    usernameOf: async () => "",
  };

  const result = await buscarPorGrafoSocial("921", {
    api,
    log: {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
    },
    deadlineMs: 12_000,
  });

  assert.equal(result, null);
  assert.ok(logs.includes("Tentando grafo social via Following..."));
  assert.ok(logs.includes("Lista de seguindo bloqueada por privacidade"));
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

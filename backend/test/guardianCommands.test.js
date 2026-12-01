import test from "node:test";
import assert from "node:assert/strict";
import {
  descreverSala,
  roomLink,
  iniciarBuscaLocalizacao,
  initGuardianCommands,
  handleCommand,
  podeUsarMensagens,
} from "../src/guardianCommands.js";

test("roomLink monta o link web da sala", () => {
  assert.equal(
    roomLink("123-1"),
    "https://www.imvu.com/next/chat/room-123-1/"
  );
  assert.equal(roomLink("invalido"), "");
});

test("descreverSala lista ocupantes e o link da sala", () => {
  const texto = descreverSala(
    { roomId: "123-1", name: "The Penthouse", privacy: "public" },
    [{ username: "Maria" }, { displayName: "Roni" }]
  );

  assert.match(texto, /The Penthouse/);
  assert.match(texto, /Maria/);
  assert.match(texto, /Roni/);
  assert.match(
    texto,
    /https:\/\/www\.imvu\.com\/next\/chat\/room-123-1\//
  );
});

test("iniciarBuscaLocalizacao usa o watch do tracker e avisa quando acha", async () => {
  const sent = [];
  let unwatched = 0;

  const guardianBot = {
    onCommand: null,
    onRadarQuery: null,
    isConnected: () => true,
    sendToRoom: async (roomId, text) => {
      sent.push({ roomId, text });
      return true;
    },
    getRoomParticipants: () => [],
    botCid: () => "",
    findParticipantRoom: () => null,
    roomContext: () => null,
  };

  const tracker = {
    ensureLogin: async () => true,
    api: {
      resolve: async (nick) => ({
        cid: "999",
        username: nick,
        displayName: nick,
      }),
      currentRoom: async () => "",
      roomInfo: async () => null,
      roster: async () => [],
    },
    tracks: new Map(),
    watch: async (client, nick) => {
      client.track = {
        cid: "999",
        nick,
        profile: { username: nick },
        occupants: new Map(),
      };
      client.send({
        type: "room",
        room: {
          roomId: "123-1",
          name: "The Penthouse",
          privacy: "public",
        },
        occupants: [
          { cid: "999", username: nick, displayName: nick },
          { cid: "111", username: "Roni", displayName: "Roni" },
        ],
      });
    },
    unwatch: () => {
      unwatched += 1;
    },
    occupantList: (track) => [...(track?.occupants?.values?.() || [])],
  };

  initGuardianCommands({
    tracker,
    guardianBot,
    detective: null,
    log: console,
  });

  const result = iniciarBuscaLocalizacao({
    roomId: "123-1",
    nick: "xtryss",
    profile: { cid: "999", username: "xtryss", displayName: "xtryss" },
  });

  assert.equal(result.started, true);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Achei xtryss/);
  assert.match(
    sent[0].text,
    /https:\/\/www\.imvu\.com\/next\/chat\/room-123-1\//
  );
  assert.ok(unwatched >= 1);
});

test("!chamar e !msg usam whisper/IM com permissao e cooldown", async () => {
  const prev = {
    allow: process.env.GUARDIAN_MSG_ALLOW,
    allowAll: process.env.GUARDIAN_MSG_ALLOW_ALL,
    cooldown: process.env.GUARDIAN_MSG_COOLDOWN_MS,
    imvuUser: process.env.IMVU_USER,
  };
  process.env.GUARDIAN_MSG_ALLOW = "roni";
  process.env.GUARDIAN_MSG_ALLOW_ALL = "0";
  process.env.GUARDIAN_MSG_COOLDOWN_MS = "30000";
  process.env.IMVU_USER = "tropinha1";

  const privadas = [];
  const whispers = [];
  const guardianBot = {
    onCommand: null,
    onRadarQuery: null,
    isConnected: () => true,
    sendToRoom: async () => true,
    getRoomParticipants: () => [],
    botCid: () => "",
    findParticipantRoom: () => null,
    roomContext: (roomId) => ({
      roomId,
      name: "The Penthouse",
      owner: "tropinha2",
      occupants: [],
      people: [],
    }),
    hasParticipant: (_roomId, cid) => String(cid) === "998",
    whisperParticipant: async (roomId, cid, text) => {
      whispers.push({ roomId, cid, text });
      return true;
    },
    sendPrivateMessage: async (cid, text) => {
      privadas.push({ cid, text });
      return true;
    },
  };

  const tracker = {
    ensureLogin: async () => true,
    api: {
      resolve: async (nick) => ({
        cid: nick === "alvo2" ? "998" : "999",
        username: nick,
        displayName: nick,
      }),
      currentRoom: async () => "",
      roomInfo: async () => null,
      roster: async () => [],
    },
    tracks: new Map(),
  };

  try {
    initGuardianCommands({
      tracker,
      guardianBot,
      detective: null,
      log: console,
    });

    assert.equal(
      podeUsarMensagens({ roomId: "123-1", author: { username: "tropinha1" } }),
      true
    );
    assert.equal(
      podeUsarMensagens({ roomId: "123-1", author: { displayName: "Roni" } }),
      true
    );
    assert.equal(
      podeUsarMensagens({ roomId: "123-1", author: { username: "outro" } }),
      false
    );

    const enviada = await handleCommand({
      roomId: "123-1",
      text: "!msg alvo oi tudo bem",
      author: { username: "tropinha1" },
      participant: null,
      userId: "111",
    });
    assert.equal(enviada, "✅ Mensagem enviada para alvo.");
    assert.equal(privadas.length, 1);
    assert.equal(privadas[0].cid, "999");
    assert.match(privadas[0].text, /Mensagem de tropinha1: oi tudo bem/);

    const bloqueada = await handleCommand({
      roomId: "123-1",
      text: "!msg alvo2 oi",
      author: { username: "outro" },
      participant: null,
      userId: "222",
    });
    assert.match(bloqueada, /permissão/);
    assert.equal(privadas.length, 1);

    const repetida = await handleCommand({
      roomId: "123-1",
      text: "!msg alvo de novo",
      author: { username: "tropinha1" },
      participant: null,
      userId: "111",
    });
    assert.match(repetida, /Aguarde/);
    assert.equal(privadas.length, 1);

    const chamadaNaSala = await handleCommand({
      roomId: "456-1",
      text: "!chamar alvo2",
      author: { username: "tropinha1" },
      participant: null,
      userId: "111",
    });
    assert.equal(chamadaNaSala, "✅ Convite enviado para alvo2.");
    assert.equal(whispers.length, 1);
    assert.match(whispers[0].text, /está te chamando aqui na sala/);

    const chamadaFora = await handleCommand({
      roomId: "789-1",
      text: "!chamar alvo",
      author: { username: "tropinha1" },
      participant: null,
      userId: "111",
    });
    assert.equal(chamadaFora, "✅ Convite enviado para alvo.");
    assert.equal(privadas.length, 2);
    assert.match(
      privadas[1].text,
      /https:\/\/www\.imvu\.com\/next\/chat\/room-789-1\//
    );
  } finally {
    if (prev.allow === undefined) delete process.env.GUARDIAN_MSG_ALLOW;
    else process.env.GUARDIAN_MSG_ALLOW = prev.allow;
    if (prev.allowAll === undefined) delete process.env.GUARDIAN_MSG_ALLOW_ALL;
    else process.env.GUARDIAN_MSG_ALLOW_ALL = prev.allowAll;
    if (prev.cooldown === undefined) delete process.env.GUARDIAN_MSG_COOLDOWN_MS;
    else process.env.GUARDIAN_MSG_COOLDOWN_MS = prev.cooldown;
    if (prev.imvuUser === undefined) delete process.env.IMVU_USER;
    else process.env.IMVU_USER = prev.imvuUser;
  }
});

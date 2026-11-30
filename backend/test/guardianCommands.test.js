import test from "node:test";
import assert from "node:assert/strict";
import {
  descreverSala,
  roomLink,
  iniciarBuscaLocalizacao,
  initGuardianCommands,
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

import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";

process.env.DETECTIVE_DB = path.join(
  os.tmpdir(),
  `imvu-detective-watcher-${process.pid}.db`
);
process.env.DETECTIVE_ROSTER_WAIT_MS = "3000";
process.env.DETECTIVE_ROOM_WATCH_MS = "50";

const { initDetective } = await import("../src/detective.js");

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("Detetive avisa quando um acompanhante entra depois do alvo", async () => {
  const target = { cid: "444", username: "alvo", displayName: "Alvo" };
  const friend = { cid: "555", username: "amigo", displayName: "Amigo" };
  let roster = [target];

  const track = {
    cid: "444",
    nick: "alvo",
    profile: { username: "alvo", displayName: "Alvo" },
    room: { roomId: "111-1", name: "My Room", privacy: "private", occupancy: 1 },
    rooms: new Map([
      ["111-1", { occupants: new Map([[target.cid, target]]) }],
    ]),
  };

  const sent = [];
  const guardianBot = {
    botCid: () => "999",
    isConnected: (roomId) => roomId === "999-1",
    roomInfoFor: () => null,
    getRoomParticipants: () => [],
    findParticipantRoom: () => null,
    sendToRoom: async (roomId, text) => {
      sent.push({ roomId, text });
      return true;
    },
  };

  const tracker = {
    tracks: new Map([["444", track]]),
    api: {
      roomInfo: async (roomId) => ({
        roomId,
        name: "My Room",
        privacy: "private",
        privacy_type: "private",
        occupancy: 1,
      }),
      roster: async () => roster,
      currentRoom: async () => "",
    },
    occupantList: () => [target],
    watch: async (client) => {
      client.track = track;
    },
    unwatch: () => {},
  };

  const detective = initDetective({
    tracker,
    guardianBot,
    log: { info: () => {}, warn: console.warn },
  });

  try {
    await detective.ativar({
      donoId: "dono_watcher_123",
      salaDoDono: "999-1",
      nickAlvo: "alvo",
      cidAlvo: "444",
    });

    await detective.notifyRoomChange(track, null);
    await wait(150);
    assert.equal(
      sent.some((item) =>
        item.text.includes(
          "O alvo mudou de sala. Ele está no privado 111-1. (Total: 1 pessoas)"
        )
      ),
      true
    );
    assert.equal(detective.stats().roomWatchers.active, 1);

    // O alvo já entrou sozinho e o watcher já foi semeado. Agora o
    // acompanhante entra e deve aparecer no próximo tick.
    roster = [target, friend];
    await wait(300);

    assert.equal(
      sent.some((item) =>
        item.text.includes(
          "A pessoa Amigo entrou na sala privada. (Total: 2 pessoas)"
        )
      ),
      true
    );
    assert.equal(
      sent.some((item) =>
        item.text.includes("https://www.imvu.com/next/u/amigo/")
      ),
      true
    );

    roster = [target];
    await wait(300);
    assert.equal(
      sent.some((item) =>
        item.text.includes(
          "SAÍDA: A pessoa Amigo saiu da sala privada. (Total: 1 pessoas)"
        )
      ),
      true
    );

    detective.notifyRoomLeave(track, "111-1", "left");
    assert.equal(
      detective.stats().roomWatchers.active,
      0,
      "sair da sala deve parar o watcher"
    );
  } finally {
    detective.stop();
  }

  assert.equal(detective.stats().roomWatchers.active, 0);
});

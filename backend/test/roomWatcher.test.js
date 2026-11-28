import assert from "node:assert/strict";
import test from "node:test";
import { createRoomWatcherManager } from "../src/roomWatcher.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeTrack({ roomId = "444-1", occupants = [] } = {}) {
  return {
    cid: "444",
    nick: "alvo",
    profile: { username: "alvo", displayName: "Alvo" },
    room: { roomId, name: "My Room" },
    rooms: new Map([
      [
        roomId,
        {
          occupants: new Map(
            occupants.map((person) => [person.cid, person])
          ),
        },
      ],
    ]),
  };
}

const TARGET = { cid: "444", username: "alvo", displayName: "Alvo" };
const FRIEND = { cid: "555", username: "amigo", displayName: "Amigo" };
const OTHER = { cid: "666", username: "outro", displayName: "Outro" };

test("room watcher detecta novo ocupante e para no stop", async () => {
  let roster = [TARGET];
  const track = makeTrack();
  const tracker = {
    tracks: new Map([["444", track]]),
    api: {
      roster: async () => roster,
      lastStatus: 200,
    },
    occupantList: () => [],
  };

  const joined = [];
  const left = [];
  const manager = createRoomWatcherManager({
    tracker,
    log: { info() {}, warn() {} },
    onOccupantJoin: (event) => joined.push(event),
    onOccupantLeave: (event) => left.push(event),
    intervalMs: 25,
    fetchSnapshot: async () => null,
  });

  assert.equal(
    manager.start("444", "444-1", {
      targetName: "Alvo",
      roomName: "My Room",
    }),
    true
  );
  await wait(80);
  assert.equal(joined.length, 0, "alvo sozinho não deve alertar");

  roster = [TARGET, FRIEND];
  await wait(100);
  assert.equal(joined.length, 1);
  assert.equal(joined[0].targetCid, "444");
  assert.equal(joined[0].roomId, "444-1");
  assert.equal(joined[0].person.username, "amigo");
  assert.equal(joined[0].total, 2);

  roster = [TARGET];
  await wait(100);
  assert.equal(left.length, 1);
  assert.equal(left[0].person.username, "amigo");
  assert.equal(left[0].total, 1);

  manager.stop("444");
  roster = [TARGET, FRIEND, OTHER];
  await wait(80);
  assert.equal(joined.length, 1, "stop deve encerrar o intervalo");
  manager.stopAll();
});

test("room watcher anuncia troca de sala e reseta o roster anterior", async () => {
  const track = makeTrack();
  const tracker = {
    tracks: new Map([["444", track]]),
    api: { roster: async () => [TARGET, FRIEND], lastStatus: 200 },
    occupantList: () => [TARGET, FRIEND],
  };
  const changes = [];
  const manager = createRoomWatcherManager({
    tracker,
    log: { info() {}, warn() {} },
    onRoomChange: (event) => changes.push(event),
    intervalMs: 25,
    fetchSnapshot: async () => null,
  });

  manager.start("444", "444-1", {
    targetName: "Alvo",
    seed: [TARGET],
    announce: true,
  });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].roomId, "444-1");
  assert.equal(changes[0].total, 1);

  track.room = { roomId: "777-7", name: "Outra" };
  track.rooms.set("777-7", { occupants: new Map() });
  manager.start("444", "777-7", {
    targetName: "Alvo",
    seed: [TARGET, FRIEND],
    announce: true,
  });
  assert.equal(changes.length, 2);
  assert.equal(changes[1].previousRoomId, "444-1");
  assert.equal(changes[1].roomId, "777-7");
  assert.equal(changes[1].total, 2);
  assert.equal(manager.stats().active, 1);
  manager.stopAll();
});

test("room watcher usa cache do IMQ quando API responde 403", async () => {
  const track = makeTrack({ occupants: [TARGET, FRIEND] });
  const tracker = {
    tracks: new Map([["444", track]]),
    api: {
      roster: async () => [],
      lastStatus: 403,
    },
    occupantList: () => [TARGET, FRIEND],
  };

  const events = [];
  const warnings = [];
  const manager = createRoomWatcherManager({
    tracker,
    log: { info() {}, warn: (...args) => warnings.push(args.join(" ")) },
    onOccupantJoin: (event) => events.push(event),
    intervalMs: 25,
    fetchSnapshot: async () => null,
  });

  manager.start("444", "444-1", { targetName: "Alvo" });
  await wait(100);
  assert.equal(events.length, 0, "cache inicial não deve virar alerta");
  assert.equal(
    warnings.some((line) => line.includes("Roster da sala privada")),
    false,
    "com cache do alvo não deve logar bloqueio"
  );
  manager.stopAll();
});

test("room watcher loga bloqueio quando não existe roster e para ao mudar de sala", async () => {
  const track = makeTrack();
  const tracker = {
    tracks: new Map([["444", track]]),
    api: {
      roster: async () => [],
      lastStatus: 403,
    },
    occupantList: () => [],
  };

  const warnings = [];
  const manager = createRoomWatcherManager({
    tracker,
    log: { info() {}, warn: (...args) => warnings.push(args.join(" ")) },
    onOccupantJoin: () => {},
    intervalMs: 25,
    fetchSnapshot: async () => null,
  });

  manager.start("444", "444-1", { targetName: "Alvo" });
  await wait(100);
  assert.equal(
    warnings.some((line) =>
      line.includes("Roster da sala privada 444-1 bloqueado pelo IMVU")
    ),
    true
  );

  track.room = { roomId: "777-7", name: "Outra" };
  await wait(100);
  assert.equal(manager.stats().active, 0, "watcher deve parar ao trocar de sala");
  manager.stopAll();
});

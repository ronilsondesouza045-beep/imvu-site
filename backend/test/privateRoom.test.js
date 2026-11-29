import assert from "node:assert/strict";
import test from "node:test";
import { RadarTracker } from "../src/tracker.js";
import { ImvuApi } from "../src/imvu.js";

const silentLog = {
  info() {},
  warn() {},
  error() {},
};

function makeTracker() {
  const tracker = new RadarTracker({ username: "bot", password: "secret", log: silentLog });
  tracker.api.roster = async () => [];
  tracker.api.roomInfo = async (rid) => ({
    roomId: rid,
    name: "Sala privada de terceiro",
    privacy: "private",
    privacy_type: "private",
    restricted: true,
    owner: "outra_pessoa",
  });
  tracker.acquireRoom = () => {};
  tracker.releaseRoom = () => {};
  tracker.captureLookHistory = () => null;
  tracker.loadCatvuSnapshot = async () => {};
  tracker.startCatvuWatch = () => {};
  return tracker;
}

function makeTrack(tracker, cid = "140495487") {
  const track = tracker.createTrack({
    cid,
    username: "IR0NI",
    displayName: "Roni",
    portrait: "",
    avatar: "",
    online: true,
  });
  track.gen = 1;
  tracker.tracks.set(track.cid, track);
  return track;
}

test("catvu privado cria o card da sala de terceiro e inicia snapshot/watch", async () => {
  const tracker = makeTracker();
  const track = makeTrack(tracker);
  const watched = [];
  const snapshots = [];
  tracker.loadCatvuSnapshot = async (_track, rid) => {
    snapshots.push(rid);
  };
  tracker.startCatvuWatch = (_track, rid) => {
    watched.push(rid);
  };

  const applied = await tracker.applyCatvuResult(
    track,
    {
      rooms: [
        {
          roomId: "391509865-88",
          name: "Sala de outra pessoa",
          isPrivate: true,
          source: "find_locations",
        },
      ],
      hasOccupiedPrivateRoom: true,
    },
    1
  );

  assert.equal(applied, true);
  assert.ok(track.rooms.has("391509865-88"));
  assert.equal(track.room.roomId, "391509865-88");
  assert.equal(track.rooms.get("391509865-88").detectedBy, "catvu_private");
  assert.deepEqual(watched, ["391509865-88"]);
  assert.deepEqual(snapshots, ["391509865-88"]);
  assert.equal(track.currentRoom.source, "imq");
  tracker.destroy();
});

test("sala privada do catvu substitui My Room presa sem apagar a busca", async () => {
  const tracker = makeTracker();
  const track = makeTrack(tracker);
  const myRoom = {
    roomId: "140495487-1",
    name: "My Room",
    privacy: "private",
    privacyLabel: "Privada",
    type: "MY_ROOM",
    restricted: true,
    occupancy: 1,
  };
  track.room = myRoom;
  track.roomSetSeq = 1;
  track.rooms.set(myRoom.roomId, {
    room: myRoom,
    occupants: new Map(),
    type: myRoom.type,
    detectedBy: "user_relation",
    lastSeenAt: Date.now(),
    lastRefreshedAt: 0,
    missedCount: 0,
    catvuSnapshotAt: 0,
    catvuSnapshotLoading: false,
    seq: 1,
  });
  track.currentRoom = {
    id: myRoom.roomId,
    isPrivate: true,
    source: "imq",
    at: Date.now(),
  };

  const applied = await tracker.applyCatvuResult(
    track,
    {
      rooms: [
        {
          roomId: "391509865-99",
          name: "Sala privada real",
          isPrivate: true,
          source: "find_locations",
        },
      ],
      hasOccupiedPrivateRoom: true,
    },
    1,
    { allowOverride: true }
  );

  assert.equal(applied, true);
  assert.equal(track.room.roomId, "391509865-99");
  assert.equal(track.currentRoom.id, "391509865-99");
  assert.ok(track.rooms.has("391509865-99"));
  tracker.destroy();
});
test("busca por amigos do alvo acha sala publica", async () => {
  const tracker = makeTracker();
  const track = makeTrack(tracker, "131461588");
  track.nick = "Delete";
  track.profile.username = "Delete";
  tracker.api.friendCidsOf = async () => new Set(["140495487"]);
  tracker.api.currentRoom = async (cid) => (cid === "140495487" ? "391509865-77" : "");
  tracker.api.roomInfo = async (rid) => ({
    roomId: rid,
    name: "Sala publica do amigo",
    privacy: "public",
    privacy_type: "public",
    restricted: false,
  });
  tracker.api.roster = async () => [
    { cid: "131461588", username: "Delete", displayName: "Delete" },
    { cid: "140495487", username: "IR0NI", displayName: "IR0NI" },
  ];

  const found = await tracker.checkTargetFriendsRooms(track, 1);

  assert.equal(found, true);
  assert.ok(track.rooms.has("391509865-77"));
  assert.equal(track.rooms.get("391509865-77").detectedBy, "target_friends");
  tracker.destroy();
});

test("sem sala emite card de rastreamento passivo", () => {
  const tracker = makeTracker();
  const track = makeTrack(tracker, "131461588");
  track.nick = "Delete";
  const sent = [];
  track.watchers.add({ send: (message) => sent.push(message) });

  tracker.markLocationHidden(track, "teste");

  assert.equal(sent.some((message) => message.type === "passive_tracking"), true);
  assert.equal(track.state, "loading");
  assert.match(track.statusMsg, /passivo/i);
  tracker.destroy();
});
test("varredura completa acha o alvo na sala publica e para no hit", async () => {
  const tracker = makeTracker();
  const track = makeTrack(tracker, "131461588");
  track.nick = "Delete";
  track.profile.username = "Delete";
  tracker.api.allPublicRooms = async () => [
    { rid: "391509865-71", name: "The Bunny Room", occupancy: 80, privacy: "public" },
    { rid: "391509865-72", name: "Outra sala", occupancy: 70, privacy: "public" },
  ];
  tracker.api.roomInfo = async (rid) => ({
    roomId: rid,
    name: rid === "391509865-72" ? "Outra sala" : "The Bunny Room",
    privacy: "public",
    privacy_type: "public",
    restricted: false,
  });
  tracker.api.roster = async (rid) =>
    rid === "391509865-72"
      ? [
          { cid: "131461588", username: "Delete", displayName: "Delete" },
          { cid: "140495487", username: "IR0NI", displayName: "IR0NI" },
        ]
      : [];

  const found = await tracker.scanAllPublicRooms(track, 1);

  assert.equal(found, true);
  assert.ok(track.rooms.has("391509865-72"));
  assert.equal(track.rooms.get("391509865-72").detectedBy, "public_full");
  assert.equal(tracker.roomPayload(track.rooms.get("391509865-72")).is_public, true);
  tracker.destroy();
});

test("social graph acha alvo em sala privada de amigo e marca source", async () => {
  const tracker = makeTracker();
  const track = makeTrack(tracker, "555000");

  tracker.api.getJson = async () => ({
    denormalized: {
      "https://api.imvu.com/user/user-555000/friends": {
        data: { items: ["https://api.imvu.com/user/user-777"] },
      },
      "https://api.imvu.com/user/user-777": {
        data: { username: "amigo", display_name: "Amigo", online: true },
      },
    },
  });
  tracker.api.friendCidsOf = async () => new Set();
  tracker.api.presence = async () => false;
  tracker.api.currentRoom = async () => "999-2";
  tracker.api.roster = async () => [
    { cid: "555000", username: "alvo", displayName: "Alvo" },
    { cid: "777", username: "amigo", displayName: "Amigo" },
  ];
  tracker.api.roomInfo = async (rid) => ({
    roomId: rid,
    name: "Casa do Amigo",
    privacy: "private",
    privacy_type: "private",
    restricted: true,
    owner: "amigo",
    occupancy: 2,
  });
  tracker.api.usernameOf = async () => "amigo";

  const ok = await tracker.searchSocialGraph(track, track.gen);

  assert.equal(ok, true);
  assert.equal(track.room.roomId, "999-2");
  assert.equal(track.room.source, "social_graph");
  assert.equal(track.room.owner, "amigo");
  assert.equal(track.currentRoom.source, "imq");
  assert.equal(track.rooms.get("999-2").detectedBy, "social_graph");
  tracker.destroy();
});

test("allPublicRooms pagina a lista completa e cacheia por 2min", async () => {
  const api = new ImvuApi({ username: "bot", password: "secret", log: silentLog });
  api.cid = "391509865";
  let calls = 0;
  api.getJson = async (path) => {
    calls += 1;
    const start = Number(/start_index=(\d+)/.exec(String(path))?.[1] || 0);
    return { start };
  };
  api.roomEntriesFromResponse = (env) =>
    env?.start === 0
      ? [{ rid: "391509865-71", name: "The Bunny Room", privacy: "public", occupancy: 80 }]
      : [];

  const first = await api.allPublicRooms({ pageSize: 100, concurrency: 10 });
  const second = await api.allPublicRooms({ pageSize: 100, concurrency: 10 });

  assert.equal(calls, 10);
  assert.equal(first[0].name, "The Bunny Room");
  assert.equal(second[0].rid, "391509865-71");
});

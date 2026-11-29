import assert from "node:assert/strict";
import test from "node:test";
import { RadarTracker } from "../src/tracker.js";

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

test("dono da sala resolve My Room e liga o alvo na sala certa", async () => {
  const tracker = makeTracker();
  const track = makeTrack(tracker, "131461588");
  track.nick = "Delete";
  track.profile.username = "Delete";
  const watched = [];
  tracker.loadCatvuSnapshot = async () => {};
  tracker.startCatvuWatch = (_track, rid) => {
    watched.push(rid);
  };
  tracker.unwatch = () => {};
  tracker.api.roomInfo = async (rid) => ({
    roomId: rid,
    name: "Sala privada de terceiro",
    privacy: "private",
    privacy_type: "private",
    restricted: true,
    owner: "IR0NI",
  });

  tracker.watch = async (fake) => {
    const ownerTrack = {
      cid: "140495487",
      nick: "IR0NI",
      room: {
        roomId: "140495487-297",
        name: "",
        privacy: "public",
        occupancy: 2,
      },
    };
    fake.track = ownerTrack;
  };

  const applied = await tracker.startOwnerRoomHint(track, "IR0NI", 1);

  assert.equal(applied, true);
  assert.equal(track.room.roomId, "140495487-297");
  assert.equal(track.room.type, "MY_ROOM");
  assert.equal(track.room.owner, "IR0NI");
  assert.equal(track.rooms.get("140495487-297").detectedBy, "owner_hint");
  assert.deepEqual(watched, ["140495487-297"]);
  tracker.destroy();
});

test("ID de sala informado manualmente entra com catvu watch", async () => {
  const tracker = makeTracker();
  const track = makeTrack(tracker, "131461588");
  track.nick = "Delete";
  const watched = [];
  tracker.loadCatvuSnapshot = async () => {};
  tracker.startCatvuWatch = (_track, rid) => {
    watched.push(rid);
  };

  await tracker.startManualRoomHint(track, "140495487-297", 1);

  assert.equal(track.room.roomId, "140495487-297");
  assert.equal(track.rooms.get("140495487-297").detectedBy, "manual_room");
  assert.deepEqual(watched, ["140495487-297"]);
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

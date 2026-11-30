import test from "node:test";
import assert from "node:assert/strict";
import { guardianBot } from "../src/guardianBot.js";
import { clearGuardianRoom } from "../src/subscriptions.js";

const ROOM = "987654-1";
const OWNER = "ownerClient123456";
const OTHER = "otherClient654321";

function makeState(owner = "") {
  return guardianBot.createState(
    { id: ROOM, name: "Sala Isolada", room: { ownerUsername: "tester" } },
    owner
  );
}

function cleanup() {
  guardianBot.rooms.delete(ROOM);
  clearGuardianRoom(ROOM);
}

test("statusForRoom prende a sala ao primeiro clientId e esconde dos demais", () => {
  cleanup();
  guardianBot.rooms.set(ROOM, makeState());

  const first = guardianBot.statusForRoom(ROOM, OWNER);
  assert.ok(first);
  assert.equal(first.roomId, ROOM);
  assert.equal(guardianBot.rooms.get(ROOM).ownerClientId, OWNER);

  assert.equal(guardianBot.statusForRoom(ROOM, OTHER), null);
  assert.equal(guardianBot.statusForRoom(ROOM), null);

  cleanup();
});

test("statusForRoom nao expoe sala sem sessao valida", () => {
  cleanup();
  const state = makeState(OWNER);
  guardianBot.rooms.set(ROOM, state);

  assert.equal(guardianBot.statusForRoom(ROOM, "abc"), null);
  assert.equal(guardianBot.statusForRoom(ROOM, ""), null);
  assert.equal(state.ownerClientId, OWNER);

  cleanup();
});

test("leave exige a sessao dona da sala", async () => {
  cleanup();
  guardianBot.rooms.set(ROOM, makeState(OWNER));

  await assert.rejects(
    guardianBot.leave({ roomId: ROOM, clientId: OTHER }),
    (error) => error?.statusCode === 403
  );
  assert.equal(guardianBot.rooms.has(ROOM), true);

  cleanup();
});

test("isRoomOwner so confirma a sessao que ativou", () => {
  cleanup();
  guardianBot.rooms.set(ROOM, makeState(OWNER));

  assert.equal(guardianBot.isRoomOwner(ROOM, OWNER), true);
  assert.equal(guardianBot.isRoomOwner(ROOM, OTHER), false);
  assert.equal(guardianBot.isRoomOwner(ROOM, ""), false);

  cleanup();
});

import test from "node:test";
import assert from "node:assert/strict";
import { RadarTracker } from "../src/tracker.js";

test("broadcast envia apenas para os watchers daquele alvo", () => {
  const received = [];
  const a = { send: (message) => received.push({ who: "a", message }) };
  const b = { send: (message) => received.push({ who: "b", message }) };
  const other = { send: (message) => received.push({ who: "other", message }) };
  const track = { watchers: new Set([a, b]) };
  const otherTrack = { watchers: new Set([other]) };

  RadarTracker.prototype.broadcast.call({}, track, {
    type: "room",
    nick: "alvo-a",
  });
  RadarTracker.prototype.broadcast.call({}, otherTrack, {
    type: "room",
    nick: "alvo-b",
  });

  assert.deepEqual(
    received.map((item) => item.who).sort(),
    ["a", "b", "other"]
  );
  assert.equal(
    received.filter((item) => item.message.nick === "alvo-a").length,
    2
  );
  assert.equal(
    received.filter((item) => item.message.nick === "alvo-b").length,
    1
  );
});

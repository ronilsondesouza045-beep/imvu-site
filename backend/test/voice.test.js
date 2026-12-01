import test from "node:test";
import assert from "node:assert/strict";
import { buildAlertVoiceText } from "../src/voice.js";

test("texto de audio para sala privada", () => {
  const text = buildAlertVoiceText({
    nick: "Maria",
    roomName: "Sala X",
    privacy: "private",
    occupants: ["João"],
  });

  assert.match(text, /Cuidado/);
  assert.match(text, /Maria/);
  assert.match(text, /João/);
  assert.match(text, /privada/);
});

test("texto de audio para sala publica", () => {
  const text = buildAlertVoiceText({
    nick: "Maria",
    roomName: "13OBLOKO",
    privacy: "public",
    occupants: ["João", "Ana"],
  });

  assert.match(text, /Quem você está procurando/);
  assert.match(text, /sala pública/);
  assert.match(text, /13OBLOKO/);
  assert.match(text, /João/);
  assert.match(text, /clicar no botão/);
});

test("texto de audio para sala publica vazia", () => {
  const text = buildAlertVoiceText({
    nick: "Maria",
    roomName: "13OBLOKO",
    privacy: "public",
    occupants: [],
  });

  assert.match(text, /sala está vazia/);
});

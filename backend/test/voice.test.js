import test from "node:test";
import assert from "node:assert/strict";
import { buildAlertVoiceText } from "../src/voice.js";

test("texto de audio para sala privada", () => {
  const text = buildAlertVoiceText(
    {
      nick: "Maria",
      roomName: "Sala X",
      privacy: "private",
      occupants: ["João"],
    },
    () => 0
  );

  assert.match(text, /Cuidado/);
  assert.match(text, /Maria/);
  assert.match(text, /João/);
  assert.match(text, /privada/);
  assert.doesNotMatch(text, /[?!]/);
});

test("texto de audio para sala publica", () => {
  const text = buildAlertVoiceText(
    {
      nick: "Maria",
      roomName: "13OBLOKO",
      privacy: "public",
      occupants: ["João", "Ana"],
      total: 8,
    },
    () => 0
  );

  assert.match(text, /Entramos/);
  assert.match(text, /Maria/);
  assert.match(text, /13OBLOKO/);
  assert.match(text, /8 pessoas/);
  assert.doesNotMatch(text, /[?!]/);
});

test("texto de audio para sala publica vazia", () => {
  const text = buildAlertVoiceText(
    {
      nick: "Maria",
      roomName: "13OBLOKO",
      privacy: "public",
      occupants: [],
      total: 1,
    },
    () => 0
  );

  assert.match(text, /sala tá vazia/);
  assert.doesNotMatch(text, /[?!]/);
});

test("texto de audio quando o alvo sai da sala", () => {
  const text = buildAlertVoiceText(
    {
      nick: "Roni",
      roomName: "13OBLOKO",
      privacy: "public",
      kind: "leave",
    },
    () => 0
  );

  assert.match(text, /Roni/);
  assert.match(text, /saiu/);
  assert.match(text, /continuar vigiando/);
  assert.doesNotMatch(text, /[?!]/);
});

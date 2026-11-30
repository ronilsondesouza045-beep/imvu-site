import test from "node:test";
import assert from "node:assert/strict";
import { descreverSala, roomLink } from "../src/guardianCommands.js";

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

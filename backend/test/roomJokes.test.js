import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizarGenero,
  pickWelcomeJoke,
  pickFarewellJoke,
} from "../src/roomJokes.js";

test("normalizarGenero reconhece masculino, feminino e neutro", () => {
  assert.equal(normalizarGenero("male"), "m");
  assert.equal(normalizarGenero("M"), "m");
  assert.equal(normalizarGenero("homem"), "m");
  assert.equal(normalizarGenero("female"), "f");
  assert.equal(normalizarGenero("F"), "f");
  assert.equal(normalizarGenero("mulher"), "f");
  assert.equal(normalizarGenero(""), "n");
  assert.equal(normalizarGenero("outro"), "n");
});

test("boas-vindas usam o nome e o genero correto", () => {
  assert.match(
    pickWelcomeJoke("Arthur", "male", () => 0),
    /Bem-vindo, Arthur/
  );
  assert.match(
    pickWelcomeJoke("Fernanda", "female", () => 0),
    /Bem-vinda, Fernanda/
  );
  assert.match(
    pickWelcomeJoke("Alex", "", () => 0),
    /Bem-vindo\(a\), Alex/
  );
});

test("despedida usa o nome da pessoa", () => {
  assert.match(pickFarewellJoke("Arthur", "male", () => 0), /Arthur/);
  assert.match(pickFarewellJoke("Fernanda", "female", () => 0), /Fernanda/);
  assert.match(pickFarewellJoke("Alex", "", () => 0), /Alex/);
});

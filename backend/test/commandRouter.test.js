import test from "node:test";
import assert from "node:assert/strict";
import {
  parseCommand,
  extractNickFromQuestion,
  isRadarQuestion,
} from "../src/commandRouter.js";
import {
  buildSystemPrompt,
  detectarBuscaSocial,
  extrairInstagram,
  respostaDiretaDaSala,
} from "../src/aiEngine.js";

test("parseCommand reconhece os comandos", () => {
  assert.deepEqual(
    { name: parseCommand("!vigiar Maria")?.name, args: parseCommand("!vigiar Maria")?.args },
    { name: "vigiar", args: "Maria" }
  );
  assert.equal(parseCommand("!LOCALIZAR @ir0ni")?.name, "localizar");
  assert.equal(parseCommand("!localizar @ir0ni")?.args, "@ir0ni");
  assert.equal(parseCommand("!histórico lsaory")?.name, "historico");
  assert.equal(parseCommand("!parar Maria")?.name, "parar");
  assert.equal(parseCommand("!chamar @Maria")?.name, "chamar");
  assert.equal(parseCommand("!chamar @Maria")?.args, "@Maria");
  assert.equal(parseCommand("!msg Maria oi tudo bem")?.name, "msg");
  assert.equal(parseCommand("!msg Maria oi tudo bem")?.args, "Maria oi tudo bem");
});

test("parseCommand ignora mensagens normais", () => {
  assert.equal(parseCommand("oi guardião, tudo bem?"), null);
  assert.equal(parseCommand(""), null);
});

test("extractNickFromQuestion acha o alvo em perguntas comuns", () => {
  assert.equal(extractNickFromQuestion("quem é lsaory?"), "lsaory");
  assert.equal(extractNickFromQuestion("onde está a Maria?"), "Maria");
  assert.equal(extractNickFromQuestion("cadê o ir0ni agora"), "ir0ni");
  assert.equal(extractNickFromQuestion("você sabe onde está o João?"), "João");
  assert.equal(extractNickFromQuestion("quem tá com a Bruna"), "Bruna");
});

test("extractNickFromQuestion não dispara em perguntas sobre a sala", () => {
  assert.equal(extractNickFromQuestion("quem tá aqui?"), "");
  assert.equal(extractNickFromQuestion("onde está você?"), "");
  assert.equal(extractNickFromQuestion("quem é o guardião?"), "");
  assert.equal(extractNickFromQuestion("bom dia, tudo bem?"), "");
  assert.equal(isRadarQuestion("quem tá aqui?"), false);
  assert.equal(isRadarQuestion("onde está a Maria?"), true);
});

test("buildSystemPrompt inclui sala, ocupantes e radar", () => {
  const prompt = buildSystemPrompt(
    {
      roomId: "123-1",
      name: "Festa da Lua",
      owner: "Zyon99Error",
      occupants: ["Maria", "João"],
      count: 2,
      privacy: "private",
    },
    'RADAR: alvo "ir0ni" está em ID: 999-2 · Pública.'
  );

  assert.match(prompt, /Festa da Lua/);
  assert.match(prompt, /Zyon99Error/);
  assert.match(prompt, /Maria, João/);
  assert.match(prompt, /Total: 2/);
  assert.match(prompt, /ir0ni/);
  assert.match(prompt, /NÃO está na sala/);
});

test("buildSystemPrompt funciona sem contexto (conversa normal)", () => {
  const prompt = buildSystemPrompt();
  assert.match(prompt, /Guardião/);
  assert.doesNotMatch(prompt, /Contexto do radar/);
});

test("buildSystemPrompt inclui a data atual", () => {
  const prompt = buildSystemPrompt();
  assert.match(prompt, /Data e hora atuais:/);
  assert.match(prompt, /horário de Brasília/);
});

test("buildSystemPrompt inclui nome do falante e links exatos da sala", () => {
  const prompt = buildSystemPrompt(
    {
      roomId: "123-1",
      name: "The Penthouse",
      owner: "lSaory",
      occupants: ["lSaory", "Maria"],
      people: [
        {
          username: "lSaory",
          displayName: "lSaory",
          profileUrl: "https://www.imvu.com/next/u/lSaory/",
        },
        {
          username: "maria",
          displayName: "Maria",
          profileUrl: "https://www.imvu.com/next/u/maria/",
        },
      ],
      count: 2,
    },
    "",
    "",
    "Roni"
  );

  assert.match(prompt, /Quem está falando agora: Roni/);
  assert.match(prompt, /https:\/\/www\.imvu\.com\/next\/u\/lSaory\//);
  assert.match(prompt, /https:\/\/www\.imvu\.com\/next\/u\/maria\//);
  assert.match(
    prompt,
    /https:\/\/www\.imvu\.com\/next\/chat\/room-123-1\//
  );
});

test("respostaDiretaDaSala usa o dono e os ocupantes corretos", () => {
  const sala = {
    owner: "lSaory",
    occupants: ["lSaory", "Maria"],
    people: [
      {
        username: "lSaory",
        displayName: "lSaory",
        profileUrl: "https://www.imvu.com/next/u/lSaory/",
      },
      {
        username: "maria",
        displayName: "Maria",
        profileUrl: "https://www.imvu.com/next/u/maria/",
      },
    ],
  };

  assert.equal(
    respostaDiretaDaSala("quem é a dona dessa sala?", sala),
    "A dona desta sala é lSaory. Perfil no IMVU: https://www.imvu.com/next/u/lSaory/"
  );
  assert.equal(
    respostaDiretaDaSala("quem é a Maria?", sala),
    "Maria está nesta sala. Perfil no IMVU: https://www.imvu.com/next/u/maria/"
  );
});

test("detectarBuscaSocial extrai o alvo de pedidos de perfil", () => {
  assert.equal(detectarBuscaSocial("quem é lsaory?"), "lsaory");
  assert.equal(detectarBuscaSocial("acha o instagram da Maria"), "Maria");
  assert.equal(
    detectarBuscaSocial("me manda o link do imvu do Joao"),
    "Joao"
  );
  assert.equal(detectarBuscaSocial("localiza o perfil de ir0ni"), "ir0ni");
});

test("detectarBuscaSocial ignora conversa normal", () => {
  assert.equal(detectarBuscaSocial("quem tá aqui?"), "");
  assert.equal(detectarBuscaSocial("quem é o dono da sala?"), "");
  assert.equal(detectarBuscaSocial("quem é a pessoa que entrou?"), "");
  assert.equal(detectarBuscaSocial("bom dia, guardião!"), "");
});

test("extrairInstagram acha o handle na URL", () => {
  assert.deepEqual(
    extrairInstagram(
      "Resultado: https://www.instagram.com/maria_oficial/ e instagram.com/joao123"
    ),
    ["maria_oficial", "joao123"]
  );
  assert.deepEqual(extrairInstagram("sem instagram aqui"), []);
});

test("buildSystemPrompt inclui contexto social e link do IMVU", () => {
  const prompt = buildSystemPrompt(
    null,
    "",
    "Alvo: Maria\nLink oficial do perfil IMVU: https://www.imvu.com/next/u/Maria/\nInstagram: não encontrado."
  );
  assert.match(prompt, /perfil\/redes sociais/);
  assert.match(prompt, /https:\/\/www\.imvu\.com\/next\/u\//);
  assert.match(prompt, /Instagram/);
});

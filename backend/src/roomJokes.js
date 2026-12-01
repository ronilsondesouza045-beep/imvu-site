/**
 * Piadas curtas de entrada/saída da sala.
 * Personalizadas pelo nome e pelo gênero do perfil do IMVU.
 * Sem conteúdo sexual, sem ataque a aparência/raça/religião etc.
 */

const WELCOME = {
  m: [
    "👋 Bem-vindo, {name}! Chegou na hora certa, a resenha tá só começando.",
    "👋 Bem-vindo, {name}! A cadeira é de plástico, mas o assento é VIP.",
    "👋 Bem-vindo, {name}! Veio pra conversar ou só pra ver o movimento?",
    "👋 Bem-vindo, {name}! Se a sala pegar fogo, a saída é ali atrás.",
    "👋 Bem-vindo, {name}! Já pode ir aquecendo a voz, porque hoje tem resenha.",
    "👋 Bem-vindo, {name}! A sala tava animada, mas faltava alguém pra puxar assunto.",
    "👋 Bem-vindo, {name}! Entra, senta e finge que não viu a bagunça.",
    "👋 Bem-vindo, {name}! A energia da sala acabou de subir uns 10%.",
    "👋 Bem-vindo, {name}! Se for causar, causa com estilo.",
    "👋 Bem-vindo, {name}! Chegou atrasado, mas a melhor parte começa agora.",
  ],
  f: [
    "👋 Bem-vinda, {name}! Chegou e a sala já ficou mais bonita.",
    "👋 Bem-vinda, {name}! A resenha só começa quando você chega.",
    "👋 Bem-vinda, {name}! Se alguém reclamar, o problema é delas.",
    "👋 Bem-vinda, {name}! Veio pra conversar ou pra dominar a sala?",
    "👋 Bem-vinda, {name}! A sala tava normal até você chegar e melhorar.",
    "👋 Bem-vinda, {name}! Olha a {name} na área, a festa começou.",
    "👋 Bem-vinda, {name}! Escolhe o melhor lugar, porque hoje você manda.",
    "👋 Bem-vinda, {name}! Entra, senta e manda o assunto.",
    "👋 Bem-vinda, {name}! Já chegou chegando, do jeito que a sala gosta.",
    "👋 Bem-vinda, {name}! A sala tava precisando desse brilho.",
  ],
  n: [
    "👋 Bem-vindo(a), {name}! Chegou na hora certa, a resenha tá boa.",
    "👋 Bem-vindo(a), {name}! Entra, senta e fica à vontade.",
    "👋 Bem-vindo(a), {name}! A sala tava precisando de gente nova.",
    "👋 Bem-vindo(a), {name}! Puxa uma cadeira e entra no papo.",
    "👋 Bem-vindo(a), {name}! Chegou chegando, do jeito que a sala gosta.",
    "👋 Bem-vindo(a), {name}! A energia da sala acabou de subir.",
  ],
};

const FAREWELL = {
  m: [
    "👋 Eita, {name} saiu! A sala perdeu o pagode.",
    "👋 Já foi, {name}? A rodada tava só começando.",
    "👋 Falou, {name}! Volta quando a resenha estiver melhor.",
    "👋 {name} vazou! A cadeira já tá liberada.",
    "👋 Tchau, {name}! Deixa a porta aberta que a energia fica.",
    "👋 {name} saiu... alguém chama ele de volta?",
    "👋 Eita, {name} foi embora! A sala ficou mais silenciosa.",
    "👋 Falou, {name}! A próxima resenha é por sua conta.",
  ],
  f: [
    "👋 Eita, {name} saiu! A sala ficou sem o brilho.",
    "👋 Já vai, {name}? A resenha tava tão boa.",
    "👋 Falou, {name}! Volta quando quiser iluminar a sala de novo.",
    "👋 {name} vazou! A sala já sentiu a falta.",
    "👋 Tchau, {name}! Deixa a porta aberta que a saudade já bateu.",
    "👋 {name} saiu... a festa perdeu a melhor parte.",
    "👋 Eita, {name} foi embora! A sala ficou sem graça.",
    "👋 Falou, {name}! A cadeira VIP fica reservada.",
  ],
  n: [
    "👋 Eita, {name} saiu! A sala perdeu a graça.",
    "👋 Já foi, {name}? Volta quando quiser.",
    "👋 Falou, {name}! A cadeira fica reservada.",
    "👋 {name} saiu... a resenha deu uma esfriada.",
    "👋 Tchau, {name}! Foi bom enquanto durou.",
    "👋 Eita, {name} foi embora! A sala ficou mais quieta.",
  ],
};

export function normalizarGenero(value) {
  const gender = String(value ?? "").trim().toLowerCase();
  if (
    ["m", "male", "man", "homem", "masculino", "boy", "garoto", "cara"].includes(
      gender
    )
  ) {
    return "m";
  }
  if (
    ["f", "female", "woman", "mulher", "feminino", "girl", "garota", "mina"].includes(
      gender
    )
  ) {
    return "f";
  }
  return "n";
}

function pick(pool, name, gender, random) {
  const key = normalizarGenero(gender);
  const list = pool[key]?.length ? pool[key] : pool.n;
  const index = Math.min(
    list.length - 1,
    Math.max(0, Math.floor(random() * list.length))
  );
  return list[index].replaceAll("{name}", String(name || "pessoa"));
}

export function pickWelcomeJoke(name, gender, random = Math.random) {
  return pick(WELCOME, name, gender, random);
}

export function pickFarewellJoke(name, gender, random = Math.random) {
  return pick(FAREWELL, name, gender, random);
}

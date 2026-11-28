import { fetchRoomSnapshot } from "./catvu.js";

/**
 * Vigia de sala: enquanto o alvo esta em uma sala privada, compara o roster
 * a cada 10s e avisa quando uma pessoa nova entra.
 *
 * O IMVU esconde o roster de sala privada de terceiro em algumas rotas
 * (403). Por isso a leitura tenta, em ordem:
 *   1. tracker.api.roster (chat participants)
 *   2. participantes vivos do bot (ChatSession)
 *   3. cache de ocupantes do tracker (IMQ)
 *   4. request cru com o token do bot
 *   5. snapshot do catvu
 * Se nada devolver o alvo, o watcher loga o bloqueio e nao dispara alerta.
 */

const DEFAULT_INTERVAL_MS = 10_000;
const RETRY_FALLBACK_MS = 30_000;
const BLOCKED_LOG_MS = 5 * 60_000;
const OCCUPANT_ALERT_COOLDOWN_MS = 30_000;

const clean = (value) => String(value ?? "").trim();

function cidOf(value) {
  const raw = clean(value);
  if (/^\d+$/.test(raw)) return raw;
  const match = /(?:user|avatar)[-/](\d+)/i.exec(raw);
  return match ? match[1] : "";
}

function normalizePerson(person) {
  const cid = cidOf(person?.cid || person?.user_id || person?.userId || person?.id);
  if (!cid) return null;
  return {
    ...person,
    cid,
    username: clean(person?.username),
    displayName: clean(person?.displayName || person?.display_name || person?.username),
  };
}

function mergePeople(...sources) {
  const map = new Map();
  for (const source of sources) {
    for (const raw of Array.isArray(source) ? source : []) {
      const person = normalizePerson(raw);
      if (!person) continue;
      const current = map.get(person.cid) || {};
      map.set(person.cid, {
        ...current,
        ...person,
        username: person.username || current.username || "",
        displayName:
          person.displayName ||
          current.displayName ||
          person.username ||
          current.username ||
          "",
      });
    }
  }
  return [...map.values()];
}

/** Extrai participantes de um envelope REST cru do IMVU. */
function peopleFromEnvelope(env) {
  const den =
    env?.denormalized ||
    env?.data?.denormalized ||
    env?.result?.denormalized ||
    {};
  let items = [];
  for (const [key, node] of Object.entries(den)) {
    if (key.endsWith("/participants")) {
      items = Array.isArray(node?.data?.items) ? node.data.items : [];
      break;
    }
  }

  const people = [];
  for (const item of items) {
    const itemNode = den[item] || {};
    const ref = itemNode?.relations?.ref || item;
    const cid = cidOf(ref);
    if (!cid) continue;
    const data = den[ref]?.data || itemNode?.data || {};
    people.push(
      normalizePerson({
        cid,
        username: data.username,
        displayName: data.display_name || data.displayName,
      })
    );
  }
  return people.filter(Boolean);
}

function sameRoom(track, roomId) {
  return String(track?.room?.roomId || "") === String(roomId || "");
}

export function createRoomWatcherManager({
  tracker,
  guardianBot = null,
  log = console,
  onOccupantJoin = null,
  onOccupantLeave = null,
  onRoomChange = null,
  intervalMs = Number(process.env.DETECTIVE_ROOM_WATCH_MS) || DEFAULT_INTERVAL_MS,
  fetchSnapshot = fetchRoomSnapshot,
} = {}) {
  if (!tracker) throw new Error("roomWatcher requer tracker");

  const interval = Math.max(
    10,
    Math.min(60_000, Number(intervalMs) || DEFAULT_INTERVAL_MS)
  );
  const watchers = new Map(); // targetCid -> state
  let stopped = false;

  function botCid() {
    return clean(guardianBot?.botCid?.() || "");
  }

  async function readBotRoster(roomId) {
    const client = guardianBot?.client;
    if (!client?.authenticated) return [];

    const botRoom = guardianBot.bot?.rooms?.get(roomId);
    if (botRoom) return guardianBot.getRoomParticipants?.(roomId) || [];

    try {
      const env = await client.request(
        `https://api.imvu.com/chat/chat-${roomId}/participants`
      );
      return peopleFromEnvelope(env);
    } catch {
      return [];
    }
  }

  async function readRoster(state) {
    const { targetCid, roomId } = state;
    const track = tracker.tracks?.get?.(targetCid);
    let apiPeople = [];
    let status = 0;

    try {
      apiPeople = (await tracker.api?.roster?.(roomId, 0)) || [];
      status = Number(tracker.api?.lastStatus) || 0;
    } catch {
      apiPeople = [];
    }

    const sources = [apiPeople];
    const live = guardianBot?.getRoomParticipants?.(roomId) || [];
    if (live.length) sources.push(live);

    const entry = track?.rooms?.get?.(roomId);
    if (entry?.occupants?.values) {
      sources.push([...entry.occupants.values()]);
    }
    if (
      typeof tracker.occupantList === "function" &&
      sameRoom(track, roomId)
    ) {
      sources.push(tracker.occupantList(track) || []);
    }

    let people = mergePeople(...sources);
    let hasTarget = people.some((person) => person.cid === targetCid);

    if (!hasTarget && Date.now() >= state.botNextAt) {
      state.botNextAt = Date.now() + RETRY_FALLBACK_MS;
      const botPeople = await readBotRoster(roomId);
      if (botPeople.length) {
        sources.push(botPeople);
        people = mergePeople(...sources);
        hasTarget = people.some((person) => person.cid === targetCid);
      }
    }

    // Só cai no snapshot quando o alvo nem aparece no roster. Com o alvo
    // visível, o tick precisa semear rápido; o cache/IMQ cobre acompanhantes.
    if (!hasTarget && Date.now() >= state.snapshotNextAt) {
      state.snapshotNextAt = Date.now() + RETRY_FALLBACK_MS;
      try {
        const snapshot = await fetchSnapshot(
          roomId,
          state.targetName || track?.nick || "",
          { force: true, timeout: 15_000 }
        );
        const snapshotPeople = snapshot?.participants || [];
        if (snapshotPeople.length) {
          sources.push(snapshotPeople);
          people = mergePeople(...sources);
          hasTarget = people.some((person) => person.cid === targetCid);
        }
      } catch {
        /* bloqueado; segue para o aviso */
      }
    }

    if (!hasTarget) {
      const now = Date.now();
      if (!state.blockedLoggedAt || now - state.blockedLoggedAt > BLOCKED_LOG_MS) {
        state.blockedLoggedAt = now;
        log.warn(
          `[detective] Roster da sala privada ${roomId} bloqueado pelo IMVU`
        );
      }
      return { people, blocked: true, status };
    }

    state.blockedLoggedAt = 0;
    return { people, blocked: false, status };
  }

  function buildOccupantMap(people) {
    const map = new Map();
    for (const person of people || []) {
      const personCid = cidOf(person?.cid);
      if (!personCid || personCid === botCid()) continue;
      map.set(personCid, { ...person, cid: personCid });
    }
    return map;
  }

  function emitRoomChange(state) {
    if (!state.announceOnSeed || state.announced || !state.seeded) return;
    state.announced = true;
    const total = state.occupants.size;
    Promise.resolve(
      onRoomChange?.({
        targetCid: state.targetCid,
        targetName: state.targetName,
        previousRoomId: state.previousRoomId,
        roomId: state.roomId,
        roomName: state.roomName,
        total,
        people: [...state.occupants.values()],
      })
    ).catch((error) => {
      log.warn(
        `[detective] alerta de troca de sala falhou: ${error?.message || error}`
      );
    });
  }

  async function tick(state) {
    if (
      stopped ||
      watchers.get(state.targetCid) !== state ||
      state.ticking
    ) {
      return;
    }
    state.ticking = true;

    try {
      const track = tracker.tracks?.get?.(state.targetCid);
      if (!track || !sameRoom(track, state.roomId)) {
        stop(state.targetCid, "target_moved");
        return;
      }

      const { people } = await readRoster(state);
      if (stopped || watchers.get(state.targetCid) !== state) return;

      const current = buildOccupantMap(people);

      // Sem o alvo no roster nao da para afirmar que alguem entrou "na sala
      // do alvo"; espera uma leitura boa em vez de gerar falso positivo.
      if (!current.has(state.targetCid)) return;

      if (!state.seeded) {
        state.seeded = true;
        state.occupants = current;
        state.alone = current.size <= 1;
        log.info(
          `[detective] Room watcher semeado: ${state.targetCid} em ${state.roomId} (${current.size} ocupante(s))`
        );
        emitRoomChange(state);
        return;
      }

      const previous = state.occupants;
      const entraram = [...current.values()].filter(
        (person) =>
          person.cid !== state.targetCid && !previous.has(person.cid)
      );
      const sairam = [...previous.values()].filter(
        (person) =>
          person.cid !== state.targetCid && !current.has(person.cid)
      );

      // Atualiza a base SEMPRE, mesmo sem mudanca. O proximo ciclo compara
      // contra esta foto; sem isso o mesmo ocupante alertaria de novo.
      state.occupants = current;
      state.alone = current.size <= 1;
      const total = current.size;

      for (const person of entraram) {
        if (stopped || watchers.get(state.targetCid) !== state) return;
        const now = Date.now();
        if (
          now - (state.alertedAt.get(person.cid) || 0) <
          OCCUPANT_ALERT_COOLDOWN_MS
        ) {
          continue;
        }
        state.alertedAt.set(person.cid, now);
        try {
          await onOccupantJoin?.({
            targetCid: state.targetCid,
            targetName: state.targetName,
            roomId: state.roomId,
            roomName: state.roomName,
            person,
            total,
          });
        } catch (error) {
          log.warn(
            `[detective] alerta de entrada do ocupante falhou: ${error?.message || error}`
          );
        }
      }

      for (const person of sairam) {
        if (stopped || watchers.get(state.targetCid) !== state) return;
        const now = Date.now();
        if (
          now - (state.leftAt.get(person.cid) || 0) <
          OCCUPANT_ALERT_COOLDOWN_MS
        ) {
          continue;
        }
        state.leftAt.set(person.cid, now);
        try {
          await onOccupantLeave?.({
            targetCid: state.targetCid,
            targetName: state.targetName,
            roomId: state.roomId,
            roomName: state.roomName,
            person,
            total,
          });
        } catch (error) {
          log.warn(
            `[detective] alerta de saida do ocupante falhou: ${error?.message || error}`
          );
        }
      }
    } catch (error) {
      log.warn(
        `[detective] room watcher ${state.roomId} falhou: ${error?.message || error}`
      );
    } finally {
      state.ticking = false;
    }
  }

  function start(
    targetCid,
    roomId,
    {
      targetName = "",
      roomName = "",
      seed = null,
      announce = false,
    } = {}
  ) {
    if (stopped) return false;
    const cid = clean(targetCid);
    const room = clean(roomId);
    if (!/^\d+$/.test(cid) || !/^\d+-\d+$/.test(room)) return false;

    const current = watchers.get(cid);
    if (current?.roomId === room) return true;
    const previousRoomId = current?.roomId || "";
    if (current) stop(cid, "room_changed");

    const state = {
      targetCid: cid,
      roomId: room,
      targetName: clean(targetName),
      roomName: clean(roomName) || room,
      previousRoomId,
      occupants: new Map(),
      alertedAt: new Map(),
      leftAt: new Map(),
      seeded: false,
      announced: false,
      announceOnSeed: Boolean(announce),
      alone: false,
      ticking: false,
      blockedLoggedAt: 0,
      botNextAt: 0,
      snapshotNextAt: 0,
      timer: null,
    };
    watchers.set(cid, state);

    if (Array.isArray(seed) && seed.length) {
      state.occupants = buildOccupantMap(seed);
      if (state.occupants.has(cid)) {
        state.seeded = true;
        state.alone = state.occupants.size <= 1;
        log.info(
          `[detective] Room watcher semeado: ${cid} em ${room} (${state.occupants.size} ocupante(s), seed)`
        );
        emitRoomChange(state);
      }
    }

    state.timer = setInterval(() => {
      void tick(state);
    }, interval);
    state.timer.unref?.();
    void tick(state);
    log.info(
      `[detective] Room watcher iniciado: alvo ${cid} na sala ${room} (${interval}ms)`
    );
    return true;
  }

  function stop(targetCid, reason = "") {
    const cid = clean(targetCid);
    const state = watchers.get(cid);
    if (!state) return false;
    if (state.timer) clearInterval(state.timer);
    watchers.delete(cid);
    log.info(
      `[detective] Room watcher parado: alvo ${cid} sala ${state.roomId}${
        reason ? ` (${reason})` : ""
      }`
    );
    return true;
  }

  function stopForRoom(roomId, reason = "room_left") {
    let removed = 0;
    for (const [cid, state] of watchers) {
      if (String(state.roomId) !== String(roomId || "")) continue;
      if (stop(cid, reason)) removed += 1;
    }
    return removed;
  }

  function stopAll() {
    stopped = true;
    for (const state of watchers.values()) {
      if (state.timer) clearInterval(state.timer);
    }
    watchers.clear();
  }

  function stats() {
    return {
      active: watchers.size,
      rooms: [...watchers.values()].map((state) => ({
        targetCid: state.targetCid,
        roomId: state.roomId,
        seeded: state.seeded,
        alone: state.alone,
        occupants: state.occupants.size,
      })),
    };
  }

  return { start, stop, stopForRoom, stopAll, stats };
}

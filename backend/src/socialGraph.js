import { fetchRoomSnapshot } from "./catvu.js";

/**
 * Tier 4 (Plano C): busca o alvo no grafo social.
 *
 * 1. Lista os amigos do alvo (cache de 10 min).
 * 2. Filtra os primeiros 20 amigos online.
 * 3. Com no maximo 3 amigas/os simultaneos, le o current_room de cada um.
 * 4. Le o roster da sala (REST + snapshot do catvu quando o IMVU bloqueia).
 * 5. Se o cidAlvo estiver no roster, devolve sala, dono e ocupantes.
 *
 * Tudo com deadline rigido: se passar do tempo, retorna null em silencio.
 */

const FRIENDS_CACHE_TTL_MS = 10 * 60_000;
// Tier 4 agressivo: ate 50 amigos, 5 requisicoes simultaneas, 15s.
const MAX_ONLINE_FRIENDS = 50;
const MAX_FRIEND_CANDIDATES = 50;
const MAX_CONCURRENCY = 5;
const DEFAULT_DEADLINE_MS = 15_000;
const ROOM_INFO_RACE_MS = 1_500;

const friendsCache = new Map();

function cidFromUserUrl(value) {
  const match = /user-(\d+)\s*$/.exec(String(value || ""));
  return match ? match[1] : "";
}

function parseFriendsEnvelope(env, alvoCid) {
  const den = env?.denormalized || {};
  let items = [];
  for (const node of Object.values(den)) {
    if (Array.isArray(node?.data?.items)) {
      items = node.data.items;
      break;
    }
  }

  const map = new Map();
  const add = (cid, data = {}) => {
    if (!/^\d+$/.test(cid) || cid === alvoCid) return;
    const existing = map.get(cid) || {};
    const username = String(data.username || existing.username || "");
    const displayName = String(
      data.display_name ||
        data.displayName ||
        existing.displayName ||
        username ||
        ""
    );
    map.set(cid, {
      cid,
      username,
      displayName,
      online:
        typeof data.online === "boolean" ? data.online : existing.online,
    });
  };

  for (const item of items) {
    const cid = cidFromUserUrl(item);
    if (!cid) continue;
    const node =
      den[`https://api.imvu.com/user/user-${cid}`] || den[item] || {};
    add(cid, node?.data || {});
  }

  if (!map.size) {
    for (const [key, node] of Object.entries(den)) {
      if (!node?.relations?.viewer_friend && !node?.relations?.friend) continue;
      const cid = cidFromUserUrl(key);
      if (cid) add(cid, node?.data || {});
    }
  }

  return [...map.values()];
}

async function carregarAmigos(api, cidAlvo, log = console) {
  const cached = friendsCache.get(cidAlvo);
  if (cached && Date.now() - cached.at < FRIENDS_CACHE_TTL_MS) {
    return cached.friends;
  }

  const env = await api
    .getJson(`/user/user-${cidAlvo}/friends?limit=200`, {
      timeout: 10_000,
    })
    .catch(() => null);

  if (!env) {
    if (Number(api.lastStatus) === 403) {
      log.warn?.("Lista de amigos bloqueada por privacidade");
    } else {
      log.warn?.("Lista de amigos indisponivel; grafo social desativado");
    }
    friendsCache.set(cidAlvo, { at: Date.now(), friends: [] });
    return [];
  }

  const friends = parseFriendsEnvelope(env, cidAlvo);
  if (!friends.length) {
    log.warn?.("Lista de amigos vazia ou privada; grafo social desativado");
    friendsCache.set(cidAlvo, { at: Date.now(), friends: [] });
    return [];
  }

  friendsCache.set(cidAlvo, { at: Date.now(), friends });
  if (friendsCache.size > 200) {
    const oldest = friendsCache.keys().next().value;
    if (oldest) friendsCache.delete(oldest);
  }
  return friends;
}

function withDeadline(promise, ms) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function lerRoster(api, rid, friendNick) {
  let people = await api.roster(rid, 0).catch(() => []);
  if (Array.isArray(people) && people.length) return people;

  if (!friendNick) return Array.isArray(people) ? people : [];
  const snapshot = await fetchRoomSnapshot(rid, friendNick, {
    force: true,
    timeout: 5_000,
  }).catch(() => null);
  if (snapshot?.participants?.length) return snapshot.participants;
  return Array.isArray(people) ? people : [];
}

/**
 * @param {string} cidAlvo
 * @param {{ api: object, log?: Console, deadlineMs?: number }} deps
 * @returns {Promise<null | { room: object, occupants: object[], viaFriend: object }>}
 */
export async function buscarPorGrafoSocial(
  cidAlvo,
  { api, log = console, deadlineMs = DEFAULT_DEADLINE_MS } = {}
) {
  const alvo = String(cidAlvo || "");
  if (!/^\d+$/.test(alvo) || !api) return null;

  const budget = Math.max(
    1_000,
    Math.min(Number(deadlineMs) || DEFAULT_DEADLINE_MS, DEFAULT_DEADLINE_MS)
  );
  const deadline = Date.now() + budget;

  try {
    const friends = await carregarAmigos(api, alvo, log);
    if (!friends.length) return null;

    // Prioriza quem o IMVU ja marcou como online; depois completa com os
    // demais ate o limite de candidatos.
    const candidates = [...friends]
      .sort(
        (a, b) =>
          Number(b.online === true) - Number(a.online === true)
      )
      .slice(0, MAX_FRIEND_CANDIDATES);
    let index = 0;
    let onlineCount = 0;
    let found = null;
    const seenRooms = new Set();

    const worker = async () => {
      while (
        !found &&
        Date.now() < deadline &&
        onlineCount < MAX_ONLINE_FRIENDS
      ) {
        const friend = candidates[index++];
        if (!friend) return;

        let online = friend.online;
        if (typeof online !== "boolean") {
          online = await api.presence(friend.cid).catch(() => false);
        }
        if (!online || found || Date.now() >= deadline) continue;
        onlineCount += 1;

        let rid = await api.currentRoom(friend.cid, 0).catch(() => "");
        let viaMyRoom = false;
        if (!rid) {
          // Pulo do gato: current_room escondido. Tenta a My Room padrao
          // do amigo (<cid>-1), onde o alvo costuma estar.
          rid = `${friend.cid}-1`;
          viaMyRoom = true;
          log.info?.(
            `[social-graph] ${friend.username || friend.cid} sem current_room; tentando My Room ${rid}`
          );
        }
        if (!rid || found || Date.now() >= deadline) continue;
        if (rid === `${alvo}-1` || seenRooms.has(rid)) continue;
        seenRooms.add(rid);

        const people = await lerRoster(api, rid, friend.username);
        if (
          !Array.isArray(people) ||
          !people.some((person) => String(person?.cid || "") === alvo)
        ) {
          continue;
        }

        const ownerCid = rid.split("-")[0];
        const remaining = deadline - Date.now();
        const info =
          remaining > ROOM_INFO_RACE_MS
            ? await withDeadline(
                api.roomInfo(rid).catch(() => null),
                ROOM_INFO_RACE_MS
              )
            : null;
        const remainingForOwner = deadline - Date.now();
        const ownerName =
          remainingForOwner > 800
            ? await api.usernameOf(ownerCid).catch(() => "")
            : "";
        const owner = String(info?.owner || "") || ownerName || ownerCid;

        const privacy = String(info?.privacy || "").toLowerCase();
        const isMyRoom = rid.endsWith("-1");
        const room = {
          ...(info || {}),
          roomId: rid,
          name:
            info?.name ||
            (isMyRoom ? "My Room" : `Sala privada (ID: ${rid})`),
          privacy: privacy === "public" ? "public" : "private",
          privacyLabel:
            info?.privacyLabel ||
            (privacy === "public" ? "Pública" : isMyRoom ? "My Room" : "Privada"),
          owner: String(owner || ""),
          occupancy: Math.max(Number(info?.occupancy) || 0, people.length),
          source: "social_graph",
          detectedBy: "social_graph",
        };

        found = {
          room,
          occupants: people,
          viaFriend: {
            cid: friend.cid,
            username: friend.username || friend.displayName || "",
            viaMyRoom,
          },
        };
        return;
      }
    };

    const workerCount = Math.min(
      MAX_CONCURRENCY,
      candidates.length || 1
    );
    await Promise.all(
      Array.from({ length: workerCount }, () => worker())
    );
    return found;
  } catch (error) {
    log.warn?.(
      `[social-graph] ${alvo} abortado: ${error?.message || error}`
    );
    return null;
  }
}

export { FRIENDS_CACHE_TTL_MS, DEFAULT_DEADLINE_MS };

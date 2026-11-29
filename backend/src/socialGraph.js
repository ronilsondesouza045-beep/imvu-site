import { fetchRoomSnapshot } from "./catvu.js";

/**
 * Tier 4 (Plano C): busca o alvo no grafo social.
 *
 * Ordem:
 * 1. Amigos do alvo (cache 10 min). Ate 50 amigos, priorizando online.
 * 2. Se os amigos vierem vazios/403, cai para seguidores:
 *    `/profile/profile-user-<cid>/subscribers` (o IMVU nao tem /followers).
 *    Filtra somente online e usa no maximo 20.
 * 3. Para cada pessoa: current_room; se vazio, My Room (<cid>-1).
 * 4. Le o roster (REST + snapshot do catvu) e confere se o alvo esta la.
 *
 * Tudo com deadline de 15s, concorrencia 5 e cache de 10 min.
 */

const CACHE_TTL_MS = 10 * 60_000;
const MAX_FRIENDS = 50;
const MAX_FOLLOWERS = 20;
const MAX_FOLLOWING = 20;
const MAX_FRIEND_CANDIDATES = 50;
const MAX_CONCURRENCY = 5;
const DEFAULT_DEADLINE_MS = 15_000;
const ROOM_INFO_RACE_MS = 1_500;
const MIN_FOLLOWERS_WINDOW_MS = 4_000;
const MIN_FOLLOWING_WINDOW_MS = 4_000;

const friendsCache = new Map();
const followersCache = new Map();
const followingCache = new Map();

function cidFromUrl(value) {
  const match = /user-(\d+)\s*$/.exec(String(value || ""));
  return match ? match[1] : "";
}

function parsePeopleEnvelope(env, alvoCid) {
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
    const username = String(
      data.username ||
        data.avatar_name ||
        existing.username ||
        ""
    );
    const displayName = String(
      data.display_name ||
        data.displayName ||
        data.avatar_name ||
        existing.displayName ||
        username ||
        ""
    );
    const rawOnline =
      data.online ?? data.is_online ?? data.isOnline;
    const online =
      typeof rawOnline === "boolean"
        ? rawOnline
        : rawOnline === 1 || rawOnline === "1"
          ? true
          : rawOnline === 0 || rawOnline === "0"
            ? false
            : existing.online;
    map.set(cid, { cid, username, displayName, online });
  };

  for (const item of items) {
    const cid = cidFromUrl(item);
    if (!cid) continue;
    const node =
      den[`https://api.imvu.com/user/user-${cid}`] ||
      den[`https://api.imvu.com/profile/profile-user-${cid}`] ||
      den[item] ||
      {};
    add(cid, node?.data || {});
  }

  if (!map.size) {
    for (const [key, node] of Object.entries(den)) {
      if (!node?.relations?.viewer_friend && !node?.relations?.friend) continue;
      const cid = cidFromUrl(key);
      if (cid) add(cid, node?.data || {});
    }
  }

  return [...map.values()];
}

function remainingTimeout(deadline, max = 10_000) {
  const left = deadline - Date.now();
  return Math.max(2_000, Math.min(max, left || max));
}

async function carregarAmigos(api, cidAlvo, log, deadline) {
  const cached = friendsCache.get(cidAlvo);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.friends;
  }

  const env = await api
    .getJson(`/user/user-${cidAlvo}/friends?limit=200`, {
      timeout: remainingTimeout(deadline),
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

  const friends = parsePeopleEnvelope(env, cidAlvo);
  if (!friends.length) {
    log.warn?.("Lista de amigos vazia ou privada; tentando seguidores");
  }
  friendsCache.set(cidAlvo, { at: Date.now(), friends });
  if (friendsCache.size > 200) {
    const oldest = friendsCache.keys().next().value;
    if (oldest) friendsCache.delete(oldest);
  }
  return friends;
}

async function carregarSeguidores(api, cidAlvo, log, deadline) {
  const cached = followersCache.get(cidAlvo);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.followers;
  }

  const env = await api
    .getJson(
      `/profile/profile-user-${cidAlvo}/subscribers?limit=200`,
      { timeout: remainingTimeout(deadline) }
    )
    .catch(() => null);

  if (!env) {
    if (Number(api.lastStatus) === 403) {
      log.warn?.("Lista de seguidores bloqueada por privacidade");
    } else {
      log.warn?.("Lista de seguidores indisponivel; grafo social desativado");
    }
    followersCache.set(cidAlvo, { at: Date.now(), followers: [] });
    return [];
  }

  const people = parsePeopleEnvelope(env, cidAlvo);
  const online = people
    .filter((person) => person.online === true)
    .slice(0, MAX_FOLLOWERS);

  if (!online.length) {
    log.info?.(
      "Nenhum seguidor online na amostra; grafo social desativado"
    );
    // Nao cacheia vazio: na proxima tentativa um seguidor pode estar online.
    followersCache.delete(cidAlvo);
    return [];
  }

  followersCache.set(cidAlvo, { at: Date.now(), followers: online });
  if (followersCache.size > 200) {
    const oldest = followersCache.keys().next().value;
    if (oldest) followersCache.delete(oldest);
  }
  return online;
}

async function carregarSeguindo(api, cidAlvo, log, deadline) {
  const cached = followingCache.get(cidAlvo);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.followers;
  }

  const env = await api
    .getJson(
      `/profile/profile-user-${cidAlvo}/subscriptions?limit=200`,
      { timeout: remainingTimeout(deadline) }
    )
    .catch(() => null);

  if (!env) {
    if (Number(api.lastStatus) === 403) {
      log.warn?.("Lista de seguindo bloqueada por privacidade");
    } else {
      log.warn?.("Lista de seguindo indisponivel; grafo social desativado");
    }
    followingCache.set(cidAlvo, { at: Date.now(), followers: [] });
    return [];
  }

  const people = parsePeopleEnvelope(env, cidAlvo);
  const online = people
    .filter((person) => person.online === true)
    .slice(0, MAX_FOLLOWING);

  if (!online.length) {
    // Nao cacheia vazio: na proxima tentativa alguem pode estar online.
    followingCache.delete(cidAlvo);
    return [];
  }

  followingCache.set(cidAlvo, { at: Date.now(), followers: online });
  if (followingCache.size > 200) {
    const oldest = followingCache.keys().next().value;
    if (oldest) followingCache.delete(oldest);
  }
  return online;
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

async function lerRoster(api, rid, personNick) {
  let people = await api.roster(rid, 0).catch(() => []);
  if (Array.isArray(people) && people.length) return people;

  if (!personNick) return Array.isArray(people) ? people : [];
  const snapshot = await fetchRoomSnapshot(rid, personNick, {
    force: true,
    timeout: 5_000,
  }).catch(() => null);
  if (snapshot?.participants?.length) return snapshot.participants;
  return Array.isArray(people) ? people : [];
}

/**
 * Checa as salas de uma lista de pessoas. Usado tanto para amigos quanto
 * para seguidores.
 */
async function procurarNasSalas({
  api,
  log,
  alvo,
  people,
  source,
  maxOnline,
  deadline,
  seenRooms,
}) {
  const candidates = [...people]
    .sort(
      (a, b) =>
        Number(b.online === true) - Number(a.online === true)
    )
    .slice(0, Math.max(maxOnline, MAX_FRIEND_CANDIDATES));

  let index = 0;
  let onlineCount = 0;
  let found = null;

  const worker = async () => {
    while (
      !found &&
      Date.now() < deadline &&
      onlineCount < maxOnline
    ) {
      const person = candidates[index++];
      if (!person) return;

      let online = person.online;
      if (typeof online !== "boolean") {
        online = await api.presence(person.cid).catch(() => false);
      }
      if (!online || found || Date.now() >= deadline) continue;
      onlineCount += 1;

      let rid = await api.currentRoom(person.cid, 0).catch(() => "");
      let viaMyRoom = false;
      if (!rid) {
        // Pulo do gato: current_room escondido. Le a My Room padrao.
        rid = `${person.cid}-1`;
        viaMyRoom = true;
        log.info?.(
          `[social-graph] ${person.username || person.cid} sem current_room; tentando My Room ${rid}`
        );
      }
      if (!rid || found || Date.now() >= deadline) continue;
      if (rid === `${alvo}-1` || seenRooms.has(rid)) continue;
      seenRooms.add(rid);

      const occupants = await lerRoster(api, rid, person.username);
      if (
        !Array.isArray(occupants) ||
        !occupants.some((item) => String(item?.cid || "") === alvo)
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
        occupancy: Math.max(Number(info?.occupancy) || 0, occupants.length),
        source,
        detectedBy: source,
      };

      found = {
        room,
        occupants,
        source,
        viaFriend: {
          cid: person.cid,
          username: person.username || person.displayName || "",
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
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return found;
}

/**
 * @param {string} cidAlvo
 * @param {{ api: object, log?: Console, deadlineMs?: number }} deps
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
    const friends = await carregarAmigos(api, alvo, log, deadline);
    const seenRooms = new Set();

    if (friends.length) {
      const viaFriends = await procurarNasSalas({
        api,
        log,
        alvo,
        people: friends,
        source: "social_graph",
        maxOnline: MAX_FRIENDS,
        deadline,
        seenRooms,
      });
      if (viaFriends) return viaFriends;
    }

    // Fallback 1: seguidores online (subscribers).
    if (deadline - Date.now() >= MIN_FOLLOWERS_WINDOW_MS) {
      const followers = await carregarSeguidores(api, alvo, log, deadline);
      if (followers.length) {
        const viaFollowers = await procurarNasSalas({
          api,
          log,
          alvo,
          people: followers,
          source: "social_graph_followers",
          maxOnline: MAX_FOLLOWERS,
          deadline,
          seenRooms,
        });
        if (viaFollowers) return viaFollowers;
      }
    }

    // Fallback 2: quem o alvo segue (subscriptions/following).
    if (deadline - Date.now() >= MIN_FOLLOWING_WINDOW_MS) {
      log.info?.("Tentando grafo social via Following...");
      const following = await carregarSeguindo(api, alvo, log, deadline);
      log.info?.(
        `${following.length} pessoas online encontradas na lista de Following.`
      );
      if (following.length) {
        const viaFollowing = await procurarNasSalas({
          api,
          log,
          alvo,
          people: following,
          source: "social_graph_following",
          maxOnline: MAX_FOLLOWING,
          deadline,
          seenRooms,
        });
        if (viaFollowing) return viaFollowing;
      }
    }

    return null;
  } catch (error) {
    log.warn?.(
      `[social-graph] ${alvo} abortado: ${error?.message || error}`
    );
    return null;
  }
}

export {
  CACHE_TTL_MS as FRIENDS_CACHE_TTL_MS,
  DEFAULT_DEADLINE_MS,
  MAX_FOLLOWERS,
};

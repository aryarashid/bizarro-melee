const STORAGE_PREFIX = 'bizarro-melee:v1:';
const SAVE_INTERVAL_MS = 1600;
// A failed host save is retried with doubling waits (2s, 4s, 8s, 16s) and then dropped until the next
// snapshot. Without localStorage the host copy is the only one, so one dropped save loses progress.
const SAVE_RETRY_MS = 2000;
const SAVE_MAX_ATTEMPTS = 5;
const DIRTY_LEASE_MS = 10000;
// Boot awaits init and the save loads before the frame loop starts, so a host call that never settles
// must not hold the game hostage. Long enough that only a stalled host trips it.
const HOST_TIMEOUT_MS = 5000;
// While a timed-out save load holds a slot's cloud writes, the read is retried this many times, one
// host timeout apart, in case the first request was dropped.
const LATE_LOAD_RETRIES = 12;
const MAX_PACKET_BYTES = 512;
const SDK_EVENTS = [
  'FULLSCREEN_CHANGED', 'STATS_STORED', 'LOBBY_JOINED', 'LOBBY_USERS_UPDATED',
  'LOBBY_DATA_UPDATED', 'LOBBY_MESSAGE', 'LOBBY_KICKED', 'P2P_CONNECTION_ESTABLISHED',
  'P2P_CONNECTION_FAILED', 'P2P_PEER_RECONNECTING', 'P2P_PEER_RECONNECTED',
  'P2P_PEER_DISCONNECTED', 'P2P_PACKET_DROPPED',
];
const PEER_READY = new Set(['P2P_CONNECTION_ESTABLISHED', 'P2P_PEER_RECONNECTED']);
const PEER_LOST = new Set(['P2P_CONNECTION_FAILED', 'P2P_PEER_RECONNECTING', 'P2P_PEER_DISCONNECTED']);
const COUNTERS = { matches_won: 5, kos_scored: 100, wavedashes: 100, classic_clears: 2 };
const BOARDS = {
  'homerun-distance': 99999, 'classic-score': 9999999, 'ko-total': 999999,
  'targets-time': 600000, 'multiman-kos': 9999,
};
const VALID_SLOT = /^[A-Za-z0-9_-]{1,64}$/;
const emptyLobby = (statusText = 'Offline') => ({
  inLobby: false, lobbyId: null, isHost: false, inviteLink: null, peers: [], connected: false, statusText,
});

const int = (v, limit) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(limit, Math.round(v))) : 0;
const plainText = (value) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 80) : null;
const safeCall = async (object, key, args = [], fallback = null) => {
  try {
    return typeof object?.[key] === 'function' ? await object[key](...args) : fallback;
  } catch {
    return fallback;
  }
};

function parsed(value) {
  try {
    const data = typeof value === 'string' ? JSON.parse(value) : value;
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

function plainObj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function playerProfile(player) {
  if (!player || typeof player.id !== 'string') return null;
  return {
    id: player.id, name: plainText(player.name), avatarUrl: typeof player.avatarUrl === 'string' ? player.avatarUrl : null,
    language: plainText(player.language),
  };
}

function cleanUser(user) {
  if (!user || typeof user.userId !== 'string') return null;
  return { userId: user.userId, username: plainText(user.username), isHost: !!user.isHost };
}

function lobbyKey(data) {
  return typeof data === 'string' ? data : typeof data?.lobbyId === 'string' ? data.lobbyId : null;
}

export function createDpadBridge({
  hostTimeoutMs = HOST_TIMEOUT_MS, saveIntervalMs = SAVE_INTERVAL_MS, saveRetryMs = SAVE_RETRY_MS,
  dirtyLeaseMs = DIRTY_LEASE_MS,
} = {}) {
  const bridgeId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let dirtySeq = 0;
  const memory = new Map();
  const unpersisted = new Set();
  const saves = new Map();
  const recoveryTimers = new Map();
  const heldSlots = new Map();
  const saveCounts = new Map();
  const heldBases = new Map();
  const readyPeers = new Set();
  const users = new Map();
  let sdk = null;
  let player = null;
  let version = null;
  let statsReady = false;
  let listener = null;
  let initializing = null;
  let resultQueue = Promise.resolve();
  let busy = false;
  let online = emptyLobby();
  let hostId = null;
  let saveTimer = null;
  let saveInFlight = false;
  let lastSend = -Infinity;
  let hostStalled = false;

  // Waits for a host promise for at most hostTimeoutMs, sharing one budget across calls: once a call
  // times out, later waits return the fallback at once until any stalled call finally settles.
  function hostWait(promise, fallback) {
    const settled = Promise.resolve(promise).finally(() => { hostStalled = false; });
    settled.catch(() => {});
    if (hostStalled) return Promise.resolve({ timedOut: true, value: fallback });
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        hostStalled = true;
        resolve({ timedOut: true, value: fallback });
      }, hostTimeoutMs);
    });
    return Promise.race([
      settled.then((value) => ({ timedOut: false, value }), () => ({ timedOut: false, value: fallback })),
      timeout,
    ]).finally(() => clearTimeout(timer));
  }

  function readLocal(key) {
    if (!unpersisted.has(key)) {
      try {
        const storage = globalThis.window?.localStorage;
        if (storage) {
          const val = storage.getItem(STORAGE_PREFIX + key);
          if (val == null) memory.delete(key);
          else memory.set(key, val);
          return val ?? null;
        }
      } catch {
        // Fall back to the in-memory copy when storage is denied.
      }
    }
    return memory.has(key) ? memory.get(key) : null;
  }

  function writeLocal(key, value) {
    memory.set(key, value);
    try {
      const storage = globalThis.window?.localStorage;
      if (!storage) {
        unpersisted.add(key);
        return false;
      }
      storage.setItem(STORAGE_PREFIX + key, value);
      unpersisted.delete(key);
      return true;
    } catch {
      unpersisted.add(key);
      return false;
    }
  }

  function removeLocal(key) {
    memory.delete(key);
    unpersisted.delete(key);
    try {
      globalThis.window?.localStorage?.removeItem(STORAGE_PREFIX + key);
    } catch {
      // The in-memory copy is still cleared.
    }
  }

  function emit(event) {
    if (typeof listener !== 'function') return;
    try {
      Promise.resolve(listener(event)).catch(() => {});
    } catch {
      // The game UI callback must not interrupt the SDK state update.
    }
  }

  function refreshPeers() {
    online.peers = [...users.values()].filter((u) => u.userId !== player?.id).map((u) => ({
      ...u, isHost: hostId == null ? u.isHost : u.userId === hostId, connected: readyPeers.has(u.userId),
    }));
    online.connected = readyPeers.size > 0;
    if (online.connected) online.statusText = 'Opponent connected';
  }

  function clearLobby(statusText) {
    users.clear();
    readyPeers.clear();
    hostId = null;
    online = emptyLobby(statusText);
  }

  function applyLobby(id, isHost, statusText) {
    if (online.lobbyId !== id) {
      clearLobby(statusText);
      online.inLobby = true;
      online.lobbyId = id;
    }
    if (isHost != null) online.isHost = isHost;
  }

  function lobbyApi() {
    return sdk?.lobbies ?? sdk;
  }

  async function loadInvite(id) {
    if (online.lobbyId !== id) return null;
    const link = await safeCall(lobbyApi(), 'getLobbyInviteLink');
    if (online.lobbyId === id && typeof link === 'string') online.inviteLink = link;
    return online.lobbyId === id ? online.inviteLink : null;
  }

  function handleEvent(type, data) {
    if (type === 'LOBBY_JOINED' && lobbyKey(data)) {
      const id = lobbyKey(data);
      applyLobby(id, null, 'Waiting for opponent');
      hostId = data.hostId ?? null;
      users.clear();
      for (const raw of Array.isArray(data.users) ? data.users : []) {
        const u = cleanUser(raw);
        if (u) users.set(u.userId, u);
      }
      if (player && hostId != null) online.isHost = player.id === hostId;
      refreshPeers();
      // Public lobby creation and invite-link joins can emit this before their promises resolve.
    } else if (type === 'LOBBY_USERS_UPDATED' && online.inLobby && (!data?.lobbyId || data.lobbyId === online.lobbyId)) {
      const user = cleanUser(data);
      if (user && (data.changeType === 'LEFT' || data.changeType === 'KICKED')) {
        users.delete(user.userId);
        readyPeers.delete(user.userId);
        online.statusText = 'Waiting for opponent';
      } else if (user) {
        users.set(user.userId, user);
        online.statusText = 'Connecting to opponent';
      }
      if (data?.hostId != null) {
        hostId = data.hostId;
        if (player) online.isHost = hostId === player.id;
      }
      refreshPeers();
    } else if (type === 'LOBBY_KICKED' && (!data?.lobbyId || data.lobbyId === online.lobbyId)) {
      clearLobby('Lobby closed');
    } else if (online.inLobby && typeof data?.userId === 'string' && PEER_READY.has(type)) {
      readyPeers.add(data.userId);
      if (!users.has(data.userId)) users.set(data.userId, cleanUser(data));
      refreshPeers();
    } else if (online.inLobby && typeof data?.userId === 'string' && PEER_LOST.has(type)) {
      readyPeers.delete(data.userId);
      online.statusText = type === 'P2P_CONNECTION_FAILED' ? 'Could not connect to opponent' :
        type === 'P2P_PEER_RECONNECTING' ? 'Reconnecting to opponent' : 'Opponent disconnected';
      refreshPeers();
    }
    const category = type.startsWith('LOBBY_') || (type.startsWith('P2P_') && type !== 'P2P_PACKET_DROPPED') ? 'lobby' : 'sdk';
    emit({ type: category, name: type, data });
  }

  async function initialize() {
    try {
      sdk = globalThis.window?.dpad ?? globalThis.window?.Z2H ?? null;
      if (!sdk) return { available: false, version: null, player: null };
      const hasInit = typeof sdk.init === 'function';
      if (typeof sdk.on === 'function') {
        for (const type of SDK_EVENTS) {
          try { sdk.on(sdk.Events?.[type] ?? type, (data) => handleEvent(type, data)); } catch { /* legacy */ }
        }
      }
      const result = await safeCall(sdk, 'init', [{ p2p: { messageSize: MAX_PACKET_BYTES } }]);
      version = result?.version ?? (hasInit && result ? sdk.version : null) ?? 1;
      void safeCall(sdk, 'loadProgress', [1]);
      void safeCall(sdk, 'loadComplete');
      const [freshPlayer, statStatus] = await Promise.all([
        version >= 2 ? safeCall(sdk.player, 'get', [], result?.player ?? null) : result?.player ?? null,
        safeCall(sdk, 'requestStats'),
      ]);
      player = playerProfile(freshPlayer);
      if (online.inLobby) {
        if (hostId != null && player) online.isHost = player.id === hostId;
        refreshPeers();
        if (online.isHost) void loadInvite(online.lobbyId);
      } else online.statusText = version >= 2 ? 'Not in a lobby' : 'Online play unavailable';
      statsReady = statStatus === true || statStatus?.success === true;
      void flushSaves();
      return { available: true, version, player };
    } catch {
      return { available: false, version: null, player: null };
    }
  }

  async function init(onEvent) {
    if (typeof onEvent === 'function') listener = onEvent;
    initializing ??= initialize();
    // The real init keeps running after a timeout and fills in player/online state when it lands.
    const { value } = await hostWait(initializing, { available: true, version: null, player: null });
    return value;
  }

  function getPlayer() {
    return player ? { ...player } : null;
  }

  function parseDirtyMarker(raw) {
    if (raw == null) return null;
    if (raw === '1') return { owner: null, token: null, expiresAt: 0, legacy: true };
    const data = parsed(raw);
    if (!data || typeof data.token !== 'string' || !data.token) {
      return { owner: null, token: null, expiresAt: 0, legacy: true };
    }
    const expiresAt = typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt) ? data.expiresAt : 0;
    return {
      owner: typeof data.owner === 'string' ? data.owner : null,
      token: data.token,
      expiresAt,
      legacy: false,
    };
  }

  function readDirtyMarker(slot) {
    return parseDirtyMarker(readLocal('dirty:save:' + slot));
  }

  function writeDirtyMarker(slot, token, leaseMs = dirtyLeaseMs) {
    return writeLocal('dirty:save:' + slot, JSON.stringify({
      owner: bridgeId,
      token,
      expiresAt: leaseMs > 0 ? Date.now() + leaseMs : 0,
    }));
  }

  function clearRecoveryTimer(slot) {
    const t = recoveryTimers.get(slot);
    if (t) {
      clearTimeout(t);
      recoveryTimers.delete(slot);
    }
  }

  function isForeignActiveLease(marker, now = Date.now()) {
    return Boolean(marker && !marker.legacy && marker.owner && marker.owner !== bridgeId && marker.expiresAt > now);
  }

  function releaseDirtyLeases() {
    for (const [slot, entry] of saves) {
      if (!entry.dirty || !entry.dirtyToken) continue;
      const marker = readDirtyMarker(slot);
      if (marker && marker.token === entry.dirtyToken) {
        writeDirtyMarker(slot, entry.dirtyToken, 0);
      }
    }
  }

  if (typeof globalThis.window?.addEventListener === 'function') {
    globalThis.window.addEventListener('pagehide', releaseDirtyLeases);
  }

  function scheduleDirtyRecovery(slot, waitMs) {
    clearRecoveryTimer(slot);
    const delay = Math.max(5, Math.min(dirtyLeaseMs + 50, Math.ceil(waitMs) + 5));
    const t = setTimeout(() => {
      recoveryTimers.delete(slot);
      if (saves.get(slot)?.dirty) return;
      // Built without the cloud copy: the next load of this slot merges it before anything is uploaded.
      if (readLocal('unmerged:save:' + slot) != null) return;
      const marker = readDirtyMarker(slot);
      if (!marker) return;
      if (isForeignActiveLease(marker)) {
        scheduleDirtyRecovery(slot, marker.expiresAt - Date.now());
        return;
      }
      const latest = parsed(readLocal('save:' + slot));
      if (!latest) {
        removeLocal('dirty:save:' + slot);
        return;
      }
      claimAndQueueDirty(slot, JSON.stringify(latest));
    }, delay);
    if (typeof t?.unref === 'function') t.unref();
    recoveryTimers.set(slot, t);
  }

  function claimAndQueueDirty(slot, raw) {
    if (saves.get(slot)?.dirty) return;
    clearRecoveryTimer(slot);
    const token = `${bridgeId}:${++dirtySeq}`;
    const marked = writeDirtyMarker(slot, token);
    saves.set(slot, {
      raw, dirty: true, queued: true, receipts: [], failures: 0, retryAt: 0,
      dirtyToken: marked ? token : null,
    });
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    void flushSaves();
  }

  function handleDirtyOnLoad(slot, localObj) {
    const marker = readDirtyMarker(slot);
    if (!marker) return;
    if (isForeignActiveLease(marker)) {
      // Another live tab owns this flush; defer recovery until its lease expires instead of racing writes.
      scheduleDirtyRecovery(slot, marker.expiresAt - Date.now());
      return;
    }
    claimAndQueueDirty(slot, JSON.stringify(localObj));
  }

  // A boot load that times out has not seen the cloud copy, so a save made from the local fallback
  // (or from defaults on a new device) must not overwrite it. Cloud writes for the slot wait until a
  // cloud read answers and onLate has merged it; local writes and the dirty marker still happen.
  // The `unmerged:` marker keeps the snapshot the session built on, so a reload or another tab merges
  // instead of uploading the unmerged local copy.
  // Like safeCall, but a failed read rejects instead of looking like an empty slot.
  function loadRaw(slot) {
    try {
      return Promise.resolve(typeof sdk?.saves?.load === 'function' ? sdk.saves.load(slot) : null);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function holdUntilLateLoad(slot, request, onLate, loadedRaw) {
    const token = (heldSlots.get(slot) ?? 0) + 1;
    heldSlots.set(slot, token);
    heldBases.set(slot, loadedRaw);
    let done = false;
    let retries = 0;
    let retryTimer = null;
    const settle = async (late) => {
      if (done) return;
      done = true;
      clearTimeout(retryTimer);
      // Run after the caller's code that follows `await loadSave()`, so onLate sees its post-load state.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (heldSlots.get(slot) !== token) return;
      const remote = parsed(late);
      if (remote && typeof onLate === 'function') {
        // The marker's base is what the unmerged local copy was built on. If another tab already merged
        // it (marker gone), this tab's own loaded copy is the base instead.
        const marker = parsed(readLocal('unmerged:save:' + slot));
        const base = marker ? parsed(marker.base) : parsed(loadedRaw);
        const before = saveCounts.get(slot) ?? 0;
        try {
          onLate(remote, { base });
        } catch {
          // A failed merge falls through to adopting the cloud copy below.
        }
        if ((saveCounts.get(slot) ?? 0) === before) {
          // onLate kept the cloud copy as is: drop held writes built without it.
          const entry = saves.get(slot);
          if (entry?.dirty) {
            for (const resolve of entry.receipts) resolve({ saved: true, durable: false });
            saves.delete(slot);
          }
          removeLocal('dirty:save:' + slot);
          writeLocal('save:' + slot, JSON.stringify(remote));
        }
      } else if (remote && !saves.get(slot)?.dirty && !readDirtyMarker(slot)) {
        writeLocal('save:' + slot, JSON.stringify(remote));
      }
      removeLocal('unmerged:save:' + slot);
      heldSlots.delete(slot);
      heldBases.delete(slot);
      // An unmerged snapshot from an earlier session with no cloud copy to merge goes out as it is.
      const localObj = saves.get(slot)?.dirty ? null : parsed(readLocal('save:' + slot));
      if (localObj) handleDirtyOnLoad(slot, localObj);
      void flushSaves();
    };
    // A failed read is not an empty slot: keep holding and let the next retry ask again. Only when the
    // last retry fails too is the slot treated as empty, since a host may reject reads of a never-saved slot.
    const watch = (p) => Promise.resolve(p).then(settle, () => {
      if (retries >= LATE_LOAD_RETRIES) void settle(null);
    });
    // The first read may never answer even once the host recovers, so ask again while the hold lasts.
    const retry = () => {
      if (done || heldSlots.get(slot) !== token) return;
      void watch(loadRaw(slot));
      if (++retries < LATE_LOAD_RETRIES) {
        retryTimer = setTimeout(retry, hostTimeoutMs);
        if (typeof retryTimer?.unref === 'function') retryTimer.unref();
      }
    };
    void watch(request);
    retryTimer = setTimeout(retry, hostTimeoutMs);
    if (typeof retryTimer?.unref === 'function') retryTimer.unref();
  }

  async function loadSave(slot = 'default', { onLate } = {}) {
    if (typeof slot !== 'string' || !VALID_SLOT.test(slot)) return null;
    const key = 'save:' + slot;
    const local = () => parsed(readLocal(key));
    const hasCloud = typeof sdk?.saves?.save === 'function';
    // An earlier session saved this slot without ever seeing the cloud copy: read and merge it first.
    if (hasCloud && readLocal('unmerged:' + key) != null) {
      const loadedRaw = readLocal(key);
      holdUntilLateLoad(slot, loadRaw(slot), onLate, loadedRaw);
      return parsed(loadedRaw);
    }
    const pending = saves.get(slot);
    if (pending?.dirty) return local();
    if (readDirtyMarker(slot)) {
      const localObj = local();
      if (localObj) {
        handleDirtyOnLoad(slot, localObj);
        return localObj;
      }
      // Orphaned dirty marker with missing/corrupted local payload: clear it so cloud recovery can run.
      removeLocal('dirty:' + key);
    }
    const raw = loadRaw(slot);
    const request = raw.catch(() => null);
    const { value: loaded, timedOut } = await hostWait(request, null);
    if (timedOut && hasCloud) holdUntilLateLoad(slot, raw, onLate, readLocal(key));
    else heldSlots.delete(slot);
    const remote = parsed(loaded);
    // A save queued during the network read is newer than its response.
    if (saves.get(slot)?.dirty || readDirtyMarker(slot)) {
      const localObj = local();
      if (localObj) {
        if (!saves.get(slot)?.dirty) handleDirtyOnLoad(slot, localObj);
        return localObj;
      }
    }
    if (remote) {
      writeLocal(key, JSON.stringify(remote));
      return remote;
    }
    return local();
  }

  async function flushSaves() {
    if (saveInFlight || saveTimer || !sdk?.saves?.save) return;
    const queued = [...saves].filter(([slot, entry]) => entry.dirty && entry.queued && !heldSlots.has(slot));
    if (!queued.length) return;
    const now = Date.now();
    const next = queued.find(([, entry]) => entry.retryAt <= now);
    const backoff = next ? 0 : Math.min(...queued.map(([, entry]) => entry.retryAt)) - now;
    const wait = Math.max(saveIntervalMs - (now - lastSend), backoff);
    if (wait > 0) {
      saveTimer = setTimeout(() => {
        saveTimer = null;
        void flushSaves();
      }, wait);
      if (typeof saveTimer?.unref === 'function') saveTimer.unref();
      return;
    }
    const [slot, entry] = next;
    entry.queued = false;
    // Before sending, verify another tab has not already synced or superseded this local snapshot.
    if (entry.dirtyToken) {
      const marker = readDirtyMarker(slot);
      if (!marker || marker.token !== entry.dirtyToken) {
        const receipts = entry.receipts;
        entry.receipts = [];
        entry.dirty = false;
        entry.failures = 0;
        entry.dirtyToken = null;
        for (const resolve of receipts) resolve({ saved: true, durable: true });
        void flushSaves();
        return;
      }
      writeDirtyMarker(slot, entry.dirtyToken);
    }
    saveInFlight = true;
    lastSend = Date.now();
    const sent = entry.raw;
    const sentToken = entry.dirtyToken;
    const receipts = entry.receipts;
    entry.receipts = [];
    const result = await safeCall(sdk.saves, 'save', [sent, slot], false);
    saveInFlight = false;
    const durable = result === true || result?.success === true || result?.ok === true;
    for (const resolve of receipts) resolve({ saved: true, durable });
    if (entry.raw === sent && entry.dirtyToken === sentToken && durable) {
      for (const resolve of entry.receipts) resolve({ saved: true, durable });
      entry.receipts = [];
      entry.dirty = false;
      entry.queued = false;
      entry.failures = 0;
      entry.dirtyToken = null;
      if (sentToken) {
        const marker = readDirtyMarker(slot);
        if (marker && (marker.token === sentToken || marker.legacy)) {
          removeLocal('dirty:save:' + slot);
        } else if (!marker) {
          // Another tab saved and synced a newer snapshot while our older write was in flight;
          // re-queue the newest local snapshot so the cloud cannot stay overwritten with stale data.
          const latestDisk = readLocal('save:' + slot);
          if (latestDisk && latestDisk !== sent && parsed(latestDisk)) {
            claimAndQueueDirty(slot, latestDisk);
          }
        }
      }
    } else if (entry.raw === sent && entry.dirtyToken === sentToken && !entry.queued) {
      const marker = sentToken ? readDirtyMarker(slot) : null;
      if (sentToken && (!marker || marker.token !== sentToken)) {
        entry.dirty = false;
        entry.failures = 0;
        entry.dirtyToken = null;
      } else if (++entry.failures < SAVE_MAX_ATTEMPTS) {
        const retryDelay = saveRetryMs * 2 ** (entry.failures - 1);
        entry.queued = true;
        entry.retryAt = Date.now() + retryDelay;
        if (sentToken && marker && marker.token === sentToken) {
          writeDirtyMarker(slot, sentToken, Math.max(dirtyLeaseMs, retryDelay + dirtyLeaseMs));
        }
      }
    }
    if (entry.queued) {
      saves.delete(slot);
      saves.set(slot, entry);
    }
    void flushSaves();
  }

  async function saveData(obj, slot = 'default') {
    try {
      if (!obj || typeof obj !== 'object' || typeof slot !== 'string' || !VALID_SLOT.test(slot)) return { saved: false, durable: false };
      const raw = JSON.stringify(obj);
      if (typeof raw !== 'string') return { saved: false, durable: false };
      clearRecoveryTimer(slot);
      saveCounts.set(slot, (saveCounts.get(slot) ?? 0) + 1);
      if (heldSlots.has(slot) && readLocal('unmerged:save:' + slot) == null) {
        // Saved before the cloud copy was seen: record what this snapshot was built on.
        writeLocal('unmerged:save:' + slot, JSON.stringify({ base: heldBases.get(slot) ?? null }));
      }
      const local = writeLocal('save:' + slot, raw);
      const token = local ? `${bridgeId}:${++dirtySeq}` : null;
      const marked = token ? writeDirtyMarker(slot, token) : false;
      let entry = saves.get(slot);
      if (!entry) {
        entry = { raw, dirty: true, queued: true, receipts: [], failures: 0, retryAt: 0, dirtyToken: null };
        saves.set(slot, entry);
      }
      if (entry.raw !== raw) {
        // A newer snapshot replaced this queued payload before it reached the host.
        for (const resolve of entry.receipts) resolve({ saved: true, durable: false });
        entry.receipts = [];
      }
      entry.raw = raw;
      entry.dirty = true;
      entry.queued = true;
      entry.failures = 0;
      entry.retryAt = 0;
      entry.dirtyToken = marked ? token : null;
      // A pending retry backoff must not hold back a fresh snapshot.
      if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      const receipt = !local && typeof sdk?.saves?.save === 'function'
        ? new Promise((resolve) => entry.receipts.push(resolve))
        : { saved: true, durable: local };
      void flushSaves();
      return receipt;
    } catch {
      return { saved: false, durable: false };
    }
  }

  function updateMatchStats(result) {
    const additions = {
      matches_won: result.won ? 1 : 0, kos_scored: int(result.kos, 999999),
      wavedashes: int(result.wavedashes, 999999), classic_clears: result.classicCleared ? 1 : 0,
    };
    const distance = int(result.homerunFeet, BOARDS['homerun-distance']);
    const arcade = int(result.classicScore, BOARDS['classic-score']);
    const targetsTime = int(result.targetsTimeMs, BOARDS['targets-time']);
    const multiman = int(result.multimanKos, BOARDS['multiman-kos']);
    const rawSaved = parsed(readLocal('records')) ?? {};
    const prevStats = plainObj(rawSaved.stats);
    const prevBoards = plainObj(rawSaved.boards);
    const prevAch = plainObj(rawSaved.achievements);
    const saved = { stats: {}, boards: {}, achievements: {} };
    for (const [k, v] of Object.entries(prevAch)) if (v === true) saved.achievements[k] = true;
    for (const key of Object.keys(additions)) {
      saved.stats[key] = int(int(prevStats[key], 999999) + additions[key], 999999);
    }
    saved.stats.homerun_best = Math.max(int(prevStats.homerun_best, BOARDS['homerun-distance']), distance);
    saved.boards['homerun-distance'] = saved.stats.homerun_best;
    saved.boards['classic-score'] = Math.max(int(prevBoards['classic-score'], BOARDS['classic-score']), arcade);
    saved.boards['ko-total'] = saved.stats.kos_scored;
    const prevTargets = int(prevBoards['targets-time'], BOARDS['targets-time']);
    if (targetsTime > 0) saved.boards['targets-time'] = prevTargets > 0 ? Math.min(prevTargets, targetsTime) : targetsTime;
    else if (prevTargets > 0) saved.boards['targets-time'] = prevTargets;
    const prevMultiman = int(prevBoards['multiman-kos'], BOARDS['multiman-kos']);
    if (multiman > 0) saved.boards['multiman-kos'] = Math.max(prevMultiman, multiman);
    else if (prevMultiman > 0) saved.boards['multiman-kos'] = prevMultiman;
    const unlocks = {
      sweetspot_king: !!result.sweetspotKo, mitt_slayer: !!result.classicCleared, homerun_hero: distance >= 1000,
    };
    for (const [key, unlocked] of Object.entries({
      ...unlocks, first_ko: saved.stats.kos_scored >= 1, wavedash_pro: saved.stats.wavedashes >= 10,
    })) if (unlocked) saved.achievements[key] = true;
    writeLocal('records', JSON.stringify(saved));
    return { additions, distance, arcade, unlocks, targetsTime, multiman };
  }

  async function publishResult({ additions, distance, arcade, unlocks, targetsTime, multiman }) {
    if (!sdk) return;
    let onlineKos = null;
    if (statsReady) {
      for (const [key, maxDelta] of Object.entries(COUNTERS)) {
        let remaining = int(additions[key], 999999);
        if (!remaining) continue;
        let current = int(await safeCall(sdk, 'getStat', [key]), 999999);
        while (remaining > 0) {
          const step = Math.min(maxDelta, remaining);
          const next = int(current + step, 999999);
          if (await safeCall(sdk, 'setStat', [key, next], false) === false) break;
          current = next;
          remaining -= step;
          if (key === 'kos_scored') onlineKos = current;
          if (remaining > 0) await safeCall(sdk, 'storeStats');
        }
      }
      if (distance > int(await safeCall(sdk, 'getStat', ['homerun_best']), 99999)) {
        await safeCall(sdk, 'setStat', ['homerun_best', distance]);
      }
      // dpad grants first_ko and wavedash_pro through their linked stats.
      for (const [id, unlocked] of Object.entries(unlocks)) if (unlocked) await safeCall(sdk, 'setAchievement', [id]);
      await safeCall(sdk, 'storeStats');
    }
    await Promise.all([
      distance > 0 && safeCall(sdk, 'uploadLeaderboardScore', ['homerun-distance', distance, true]),
      arcade > 0 && safeCall(sdk, 'uploadLeaderboardScore', ['classic-score', arcade, true]),
      onlineKos > 0 && safeCall(sdk, 'uploadLeaderboardScore', ['ko-total', onlineKos, true]),
      targetsTime > 0 && safeCall(sdk, 'uploadLeaderboardScore', ['targets-time', targetsTime, true]),
      multiman > 0 && safeCall(sdk, 'uploadLeaderboardScore', ['multiman-kos', multiman, true]),
    ]);
  }

  function recordMatchResult(result = {}) {
    try {
      const record = updateMatchStats(result);
      resultQueue = resultQueue.then(() => publishResult(record)).catch(() => {});
      return resultQueue;
    } catch {
      return Promise.resolve();
    }
  }

  async function getLeaderboard(id, limit = 10) {
    const size = int(limit, 100);
    if (!size || !Object.hasOwn(BOARDS, id)) return [];
    const rows = await safeCall(sdk, 'listLeaderboardEntries', [id, 0, size]);
    if (Array.isArray(rows)) {
      return rows.filter((entry) => entry && Number.isFinite(entry.score)).slice(0, size).map((entry, i) => {
        const name = plainText(entry.username ?? entry.name) || 'Player';
        const rank = entry.globalRank ?? entry.rank ?? i + 1;
        return { ...entry, username: name, globalRank: rank, name, rank };
      });
    }
    const score = int(plainObj(parsed(readLocal('records'))?.boards)[id], BOARDS[id]);
    return score > 0 ? [{
      userId: player?.id ?? 'local', username: player?.name || 'You (local)', score, globalRank: 1, timestamp: 0,
      name: player?.name || 'You (local)', rank: 1,
    }] : [];
  }

  async function lobbyOperation(working, failure, action) {
    if (busy || online.inLobby) return null;
    const api = lobbyApi();
    if (!api) {
      online.statusText = 'Online play unavailable';
      return null;
    }
    busy = true;
    online.statusText = working;
    try {
      const response = await action(api);
      if (!response && !online.inLobby) online.statusText = failure;
      return response;
    } catch {
      if (!online.inLobby) online.statusText = failure;
      return null;
    } finally {
      busy = false;
    }
  }

  function createOnlineLobby(isPrivate = false) {
    return lobbyOperation('Creating lobby', 'Could not create lobby', async (api) => {
      const visibility = isPrivate ? api.LobbyVisibility?.PRIVATE ?? 2 : api.LobbyVisibility?.PUBLIC ?? 0;
      const created = await safeCall(api, 'createLobby', [visibility, 2]);
      const id = lobbyKey(created);
      if (!id) return null;
      applyLobby(id, true, 'Waiting for opponent');
      await loadInvite(id);
      return getOnlineState();
    });
  }

  function findPublicLobby() {
    return lobbyOperation('Searching for a lobby', 'No public lobby available', async (api) => {
      const response = await safeCall(api, 'listAvailableLobbies');
      const open = Array.isArray(response) ? response : response?.lobbies;
      if (!Array.isArray(open)) return null;
      for (const lobby of open) {
        const id = lobbyKey(lobby);
        if (!id || lobby.playerCount >= (lobby.maxPlayers ?? 2)) continue;
        const joined = await safeCall(api, 'joinLobby', [id]);
        if (!joined) continue;
        applyLobby(lobbyKey(joined) ?? id, null, 'Connecting to opponent');
        return getOnlineState();
      }
      const created = await safeCall(api, 'createLobby', [api.LobbyVisibility?.PUBLIC ?? 0, 2]);
      const id = lobbyKey(created);
      if (!id) return null;
      applyLobby(id, true, 'Waiting for opponent');
      await loadInvite(id);
      return getOnlineState();
    });
  }

  async function leaveOnlineLobby() {
    if (busy || !online.lobbyId) return false;
    busy = true;
    try {
      const left = await safeCall(lobbyApi(), 'leaveLobby', [online.lobbyId], false);
      if (left === false || left == null) {
        if (!online.inLobby) return true;
        online.statusText = 'Could not leave lobby';
        return false;
      }
      clearLobby('Not in a lobby');
      return true;
    } finally {
      busy = false;
    }
  }

  function getOnlineState() {
    return { ...online, peers: online.peers.map((p) => ({ ...p })) };
  }

  function sendP2P(channel, payload, reliable = false) {
    try {
      if (!online.connected || !Number.isInteger(channel) || channel < 0 || channel > 7) return false;
      const p2p = sdk?.p2p;
      const bytes = payload instanceof Uint8Array ? payload : payload instanceof ArrayBuffer
        ? new Uint8Array(payload) : new TextEncoder().encode(typeof payload === 'string' ? payload : JSON.stringify(payload));
      const max = p2p?.getP2PMaxPayloadSize?.() ?? MAX_PACKET_BYTES;
      return bytes.length > 0 && bytes.length <= Math.min(MAX_PACKET_BYTES, max) &&
        p2p?.broadcastP2PMessage?.(channel, !!reliable, bytes) === true;
    } catch {
      return false;
    }
  }

  function drainP2P(channel) {
    try {
      if (!online.inLobby || !Number.isInteger(channel) || channel < 0 || channel > 7) return [];
      const packets = sdk?.p2p?.drainP2PChannel?.(channel) ?? [];
      const decoder = new TextDecoder();
      return packets.filter((p) => p?.payload instanceof Uint8Array && p.payload.length <= MAX_PACKET_BYTES && readyPeers.has(p.fromUserId)).map((p) => {
        try {
          return { ...p, data: JSON.parse(decoder.decode(p.payload)) };
        } catch {
          return { ...p, data: decoder.decode(p.payload) };
        }
      });
    } catch {
      return [];
    }
  }

  function pollP2P(channels = [0, 1]) {
    for (const channel of channels) {
      for (const p of drainP2P(channel)) emit({ type: 'p2p', name: 'P2P_MESSAGE', ...p });
    }
  }

  return {
    init, getPlayer, loadSave, saveData, recordMatchResult, getLeaderboard,
    createOnlineLobby, findPublicLobby, leaveOnlineLobby, sendP2P, drainP2P, pollP2P, getOnlineState,
  };
}

// ============================================================================
// DETERMINISTIC ONLINE LOCKSTEP PROTOCOL (HANDSHAKE, 3F DELAY, REDUNDANCY, CHECKSUM)
// ============================================================================
const WIRE_AXES = ['moveX', 'moveY', 'rawMoveX', 'rawMoveY', 'cStickX', 'cStickY', 'shieldAnalog'];
const WIRE_FLAGS = [
  'jump', 'jumpPressed', 'tapJumpPressed', 'attack', 'attackPressed',
  'special', 'specialPressed', 'shield', 'shieldPressed', 'grab', 'grabPressed',
  'lightShield', 'shortHopPressed', 'tiltMod', 'cStickTilt', 'tauntPressed', 'pausePressed',
];
const NEUTRAL_WIRE = [0, 0, 0, 0, 0, 0, 0, 0];

function neutralInputFrame() {
  return {
    moveX: 0, moveY: 0, rawMoveX: 0, rawMoveY: 0,
    jump: false, jumpPressed: false, tapJumpPressed: false,
    attack: false, attackPressed: false,
    special: false, specialPressed: false,
    shield: false, shieldPressed: false,
    grab: false, grabPressed: false,
    shieldAnalog: 0, lightShield: false, shortHopPressed: false,
    tiltMod: false, cStickTilt: false, tauntPressed: false,
    cStickX: 0, cStickY: 0, pausePressed: false,
  };
}

export function packOnlineInput(inp) {
  const src = inp || neutralInputFrame();
  const a = WIRE_AXES.map((k) => {
    const v = Number(src[k]);
    return Number.isFinite(v) ? Math.round(Math.max(-1, Math.min(1, v)) * 1000) : 0;
  });
  let b = 0;
  for (let i = 0; i < WIRE_FLAGS.length; i++) {
    if (src[WIRE_FLAGS[i]]) b |= (1 << i);
  }
  return { a, b };
}

function packCompactTuple(inp) {
  const { a, b } = packOnlineInput(inp);
  return [...a, b];
}

export function unpackOnlineInput(entry) {
  const out = neutralInputFrame();
  if (Array.isArray(entry) && entry.length >= WIRE_AXES.length + 1) {
    for (let i = 0; i < WIRE_AXES.length; i++) {
      const v = Number(entry[i]);
      out[WIRE_AXES[i]] = Number.isFinite(v) ? Math.max(-1, Math.min(1, v / 1000)) : 0;
    }
    const b = Number(entry[WIRE_AXES.length]) | 0;
    for (let i = 0; i < WIRE_FLAGS.length; i++) {
      out[WIRE_FLAGS[i]] = Boolean(b & (1 << i));
    }
    return out;
  }
  if (entry && Array.isArray(entry.a)) {
    for (let i = 0; i < WIRE_AXES.length; i++) {
      const v = Number(entry.a[i]);
      out[WIRE_AXES[i]] = Number.isFinite(v) ? Math.max(-1, Math.min(1, v / 1000)) : 0;
    }
    const b = Number(entry.b) | 0;
    for (let i = 0; i < WIRE_FLAGS.length; i++) {
      out[WIRE_FLAGS[i]] = Boolean(b & (1 << i));
    }
    return out;
  }
  return out;
}

export function computeMatchChecksum(match) {
  let h = 2166136261 >>> 0;
  const mix = (n) => {
    const v = Number.isFinite(n) ? (Math.round(n) | 0) : 0;
    h ^= v & 0xff; h = Math.imul(h, 16777619) >>> 0;
    h ^= (v >>> 8) & 0xff; h = Math.imul(h, 16777619) >>> 0;
    h ^= (v >>> 16) & 0xff; h = Math.imul(h, 16777619) >>> 0;
    h ^= (v >>> 24) & 0xff; h = Math.imul(h, 16777619) >>> 0;
  };
  mix(match?.frame || 0);
  mix(match?.rng || 0);
  mix(match?.timeLeftFrames || 0);
  mix(match?.winnerPort ?? -1);
  mix(match?.projectiles?.length || 0);
  for (const f of match?.fighters || []) {
    mix(f.port);
    mix(f.x * 100);
    mix(f.y * 100);
    mix(f.vx * 100);
    mix(f.vy * 100);
    mix(f.kbVx * 100);
    mix(f.kbVy * 100);
    mix(f.percent * 10);
    mix(f.stocks);
    mix(f.facing);
    mix(f.stateFrame);
    mix(f.shieldHp * 10);
    mix(f.moveFrame);
  }
  return h >>> 0;
}

export function createOnlineSession({
  isHost = false,
  delayFrames = 'auto',
  validFighterIds = null,
  validStageIds = null,
  send = () => false,
  onConfigReady = null,
  onPeerPick = null,
  onPeerLeave = null,
  onDesync = null,
} = {}) {
  const fixedDelay = typeof delayFrames === 'number' && Number.isFinite(delayFrames)
    ? Math.max(1, Math.min(12, Math.round(delayFrames)))
    : null;
  const fighterWhitelist = validFighterIds ? new Set(validFighterIds) : null;
  const stageWhitelist = validStageIds ? new Set(validStageIds) : null;
  const sanitizeFighter = (id, fallback) => {
    const s = String(id || fallback);
    if (!fighterWhitelist || fighterWhitelist.has(s)) return s;
    return fighterWhitelist.has(fallback) ? fallback : [...fighterWhitelist][0];
  };
  const sanitizeStage = (id, fallback = 'arguefield') => {
    const s = String(id || fallback);
    if (!stageWhitelist || stageWhitelist.has(s)) return s;
    return stageWhitelist.has(fallback) ? fallback : [...stageWhitelist][0];
  };
  const parseTimeSeconds = (val) => {
    if (val === undefined || val === null || val === '') return 300;
    const n = Number(val);
    return Number.isFinite(n) ? Math.max(0, Math.min(999, Math.round(n))) : 300;
  };

  const localInputs = new Map();
  const remoteInputs = new Map();
  const localChecksums = new Map();
  const remoteChecksums = new Map();

  let active = false;
  let config = null;
  let pendingConfig = null;
  let synPhase = false;
  let synSeq = 0;
  let handshakeSeq = 0;
  let synSentTick = 0;
  let synSentMs = 0;
  let measuredRttTicks = 0;
  let handshakeTick = 0;
  let simFrame = 0;
  let stallFrames = 0;
  let totalStallFrames = 0;
  let packetsSent = 0;
  let packetsReceived = 0;
  let checksumsMatched = 0;
  let checksumMismatches = 0;
  let syncState = 'idle';
  let guestPick = null;
  let pendingQueue = [];

  function hasActionEdge(inp) {
    if (!inp) return false;
    for (const k of WIRE_FLAGS) {
      if (k.endsWith('Pressed') && inp[k]) return true;
    }
    return Math.abs(Number(inp.cStickX) || 0) >= 0.25 || Math.abs(Number(inp.cStickY) || 0) >= 0.25;
  }

  function tupleHasCStick(tuple) {
    if (!Array.isArray(tuple) || tuple.length < WIRE_AXES.length + 1) return false;
    return Math.abs(Number(tuple[4]) || 0) >= 250 || Math.abs(Number(tuple[5]) || 0) >= 250;
  }

  function tupleHasActionEdge(tuple) {
    if (!Array.isArray(tuple) || tuple.length < WIRE_AXES.length + 1) return false;
    const b = Number(tuple[WIRE_AXES.length]) | 0;
    for (let i = 0; i < WIRE_FLAGS.length; i++) {
      if (WIRE_FLAGS[i].endsWith('Pressed') && (b & (1 << i))) return true;
    }
    return tupleHasCStick(tuple);
  }

  function tupleEquals(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  function isCStickRearmAt(idx, prevSent, incoming) {
    if (tupleHasCStick(pendingQueue[idx])) return false;
    const before = idx > 0 ? pendingQueue[idx - 1] : prevSent;
    const after = idx + 1 < pendingQueue.length ? pendingQueue[idx + 1] : incoming;
    return Boolean(before && after && tupleHasCStick(before) && tupleHasCStick(after));
  }

  function enqueueStalledInput(inp, prevSent = null) {
    const packed = packCompactTuple(inp);
    const hasEdge = hasActionEdge(inp);
    const refPrev = pendingQueue.length ? pendingQueue[pendingQueue.length - 1] : prevSent;
    // Preserve every distinct press, C-stick flick, neutral re-arm release, and direction change in exact FIFO order without queueing duplicate idle frames.
    if (!hasEdge && tupleEquals(packed, NEUTRAL_WIRE) && (!refPrev || tupleEquals(refPrev, NEUTRAL_WIRE))) {
      return;
    }
    if (!hasEdge && refPrev && tupleEquals(refPrev, packed)) {
      return;
    }
    if (pendingQueue.length < 32) {
      pendingQueue.push(packed);
    } else {
      const safeNonEdgeIdx = pendingQueue.findIndex((t, idx) => !tupleHasActionEdge(t) && !isCStickRearmAt(idx, prevSent, packed));
      if (safeNonEdgeIdx >= 0) {
        pendingQueue.splice(safeNonEdgeIdx, 1);
        pendingQueue.push(packed);
      } else if (hasEdge) {
        const nonEdgeIdx = pendingQueue.findIndex((t) => !tupleHasActionEdge(t));
        if (nonEdgeIdx >= 0) {
          pendingQueue.splice(nonEdgeIdx, 1);
        } else {
          pendingQueue.shift();
        }
        pendingQueue.push(packed);
      }
    }
  }

  function activate(agreed) {
    const delay = Math.max(1, Math.min(12, Math.round(agreed.delayFrames || fixedDelay || 3)));
    config = { ...agreed, delayFrames: delay };
    pendingConfig = null;
    synPhase = false;
    pendingQueue = [];
    localInputs.clear();
    remoteInputs.clear();
    localChecksums.clear();
    remoteChecksums.clear();
    simFrame = 0;
    stallFrames = 0;
    totalStallFrames = 0;
    checksumsMatched = 0;
    checksumMismatches = 0;
    syncState = 'synced';
    for (let f = 0; f < config.delayFrames; f++) {
      localInputs.set(f, [...NEUTRAL_WIRE]);
      remoteInputs.set(f, [...NEUTRAL_WIRE]);
    }
    active = true;
    onConfigReady?.(config);
  }

  function startHandshake(matchCfg = {}) {
    if (!isHost) return false;
    active = false;
    pendingQueue = [];
    localInputs.clear();
    remoteInputs.clear();
    localChecksums.clear();
    remoteChecksums.clear();
    let seed = (Number(matchCfg.seed) >>> 0) || (((Date.now() ^ 0x9e3779b9) + Math.imul(++handshakeSeq, 2654435761)) >>> 0);
    if (matchCfg.seed == null && config && seed === (config.seed >>> 0)) {
      seed = ((seed + 1) >>> 0) || 1;
    }
    pendingConfig = {
      seed,
      stageId: sanitizeStage(matchCfg.stageId, 'arguefield'),
      stocks: Math.max(1, Math.min(9, Number(matchCfg.stocks) || 4)),
      timeSeconds: parseTimeSeconds(matchCfg.timeSeconds),
      itemFrequency: ['off', 'low', 'medium', 'high'].includes(matchCfg.itemFrequency) ? matchCfg.itemFrequency : 'medium',
      hostFighter: sanitizeFighter(matchCfg.hostFighter, 'faux'),
      hostPalette: Math.max(0, Math.min(3, Number(matchCfg.hostPalette) || 0)),
      guestFighter: sanitizeFighter(guestPick?.fighterId || matchCfg.guestFighter, 'captain-pigeon'),
      guestPalette: Math.max(0, Math.min(3, Number(guestPick?.paletteIndex ?? matchCfg.guestPalette) || 0)),
      delayFrames: fixedDelay ?? 3,
    };
    handshakeTick = 0;
    syncState = 'handshaking';
    if (fixedDelay == null) {
      synPhase = true;
      synSeq++;
      synSentTick = 0;
      synSentMs = Date.now();
      packetsSent++;
      return send(0, { t: 'syn', seq: synSeq, t0: synSentMs }, true);
    }
    synPhase = false;
    packetsSent++;
    return send(0, { t: 'cfg', ...pendingConfig }, true);
  }

  function sendGuestPick(fighterId, paletteIndex = 0) {
    if (isHost) return false;
    packetsSent++;
    return send(0, {
      t: 'pick',
      fighterId: sanitizeFighter(fighterId, 'captain-pigeon'),
      paletteIndex: Math.max(0, Math.min(3, Number(paletteIndex) || 0)),
    }, true);
  }

  function sendLeave() {
    packetsSent++;
    return send(0, { t: 'leave' }, true);
  }

  function tickHandshake() {
    if (!isHost || !pendingConfig || active) return;
    handshakeTick++;
    if (synPhase) {
      if (handshakeTick - synSentTick >= 45 && handshakeTick % 45 === 0) {
        synSeq++;
        synSentTick = handshakeTick;
        synSentMs = Date.now();
        packetsSent++;
        send(0, { t: 'syn', seq: synSeq, t0: synSentMs }, true);
      }
      return;
    }
    if (handshakeTick % 25 === 0) {
      packetsSent++;
      send(0, { t: 'cfg', ...pendingConfig }, true);
    }
  }

  function sendWindow(topFrame, count = null) {
    const win = count ?? Math.max(4, Math.min(8, (config?.delayFrames || fixedDelay || 3) + 1));
    const r = [];
    for (let i = 0; i < win; i++) {
      const f = topFrame - i;
      if (f < 0 || !localInputs.has(f)) break;
      r.push(localInputs.get(f));
    }
    if (!r.length) return false;
    packetsSent++;
    return send(1, { t: 'in', m: config?.seed ?? 0, f: topFrame, r }, false);
  }

  function checkFrameHash(frame) {
    if (!localChecksums.has(frame) || !remoteChecksums.has(frame)) return;
    const lh = localChecksums.get(frame);
    const rh = remoteChecksums.get(frame);
    localChecksums.delete(frame);
    remoteChecksums.delete(frame);
    if (lh === rh) {
      checksumsMatched++;
      if (syncState !== 'desync') syncState = 'synced';
    } else {
      checksumMismatches++;
      syncState = 'desync';
      onDesync?.({ frame, localHash: lh, remoteHash: rh });
    }
  }

  function recordLocalChecksum(frame, hash) {
    if (!active) return;
    const f = frame | 0;
    const h = hash >>> 0;
    localChecksums.set(f, h);
    packetsSent++;
    send(0, { t: 'chk', m: config?.seed ?? 0, f, h }, true);
    checkFrameHash(f);
  }

  function handlePacket(data) {
    if (!data || typeof data !== 'object') return;
    packetsReceived++;
    if (data.t === 'leave') {
      active = false;
      pendingConfig = null;
      synPhase = false;
      pendingQueue = [];
      syncState = 'left';
      onPeerLeave?.();
      return;
    }
    if (data.t === 'syn' && !isHost) {
      packetsSent++;
      send(0, { t: 'synack', seq: Number(data.seq) || 0, t0: Number(data.t0) || 0 }, true);
      return;
    }
    if (data.t === 'synack' && isHost && pendingConfig && synPhase && (Number(data.seq) || 0) === synSeq) {
      synPhase = false;
      const tickRtt = Math.max(0, handshakeTick - synSentTick);
      const msRtt = Math.max(0, Date.now() - (Number(data.t0) || synSentMs));
      const msTicks = Math.round(msRtt / (1000 / 60));
      measuredRttTicks = Math.max(tickRtt, msTicks);
      const oneWayTicks = Math.ceil(measuredRttTicks / 2);
      pendingConfig.delayFrames = Math.max(3, Math.min(12, oneWayTicks + 1));
      if (guestPick) {
        pendingConfig.guestFighter = sanitizeFighter(guestPick.fighterId, pendingConfig.guestFighter);
        pendingConfig.guestPalette = guestPick.paletteIndex;
      }
      packetsSent++;
      send(0, { t: 'cfg', ...pendingConfig }, true);
      return;
    }
    if (data.t === 'pick' && isHost && typeof data.fighterId === 'string') {
      guestPick = {
        fighterId: sanitizeFighter(data.fighterId, 'captain-pigeon'),
        paletteIndex: Math.max(0, Math.min(3, Number(data.paletteIndex) || 0)),
      };
      onPeerPick?.(guestPick);
      return;
    }
    if (data.t === 'cfg' && !isHost && typeof data.stageId === 'string') {
      const seed = Number(data.seed) >>> 0;
      packetsSent++;
      send(0, { t: 'ack', seed }, true);
      if (!active || config?.seed !== seed) {
        activate({
          seed,
          stageId: sanitizeStage(data.stageId, 'arguefield'),
          stocks: Math.max(1, Math.min(9, Number(data.stocks) || 4)),
          timeSeconds: parseTimeSeconds(data.timeSeconds),
          itemFrequency: ['off', 'low', 'medium', 'high'].includes(data.itemFrequency) ? data.itemFrequency : 'medium',
          hostFighter: sanitizeFighter(data.hostFighter, 'faux'),
          hostPalette: Math.max(0, Math.min(3, Number(data.hostPalette) || 0)),
          guestFighter: sanitizeFighter(data.guestFighter, 'captain-pigeon'),
          guestPalette: Math.max(0, Math.min(3, Number(data.guestPalette) || 0)),
          delayFrames: Math.max(1, Math.min(12, Number(data.delayFrames) || fixedDelay || 3)),
        });
      }
      return;
    }
    if (data.t === 'ack' && isHost && pendingConfig && (Number(data.seed) >>> 0) === pendingConfig.seed) {
      activate(pendingConfig);
      return;
    }
    if (data.t === 'in' && active && Number.isInteger(data.f) && Array.isArray(data.r)) {
      // Ignore stale input windows from an earlier match/rematch round.
      if (data.m != null && (Number(data.m) >>> 0) !== (config?.seed >>> 0)) return;
      const maxLen = Math.min(10, data.r.length);
      for (let i = 0; i < maxLen; i++) {
        const f = data.f - i;
        if (f >= simFrame && f <= simFrame + 64 && !remoteInputs.has(f)) {
          const raw = data.r[i];
          if (Array.isArray(raw) && raw.length >= WIRE_AXES.length + 1) {
            remoteInputs.set(f, raw);
          }
        }
      }
      return;
    }
    if (data.t === 'req' && active && Number.isInteger(data.f) && data.f >= 0) {
      if (data.m != null && (Number(data.m) >>> 0) !== (config?.seed >>> 0)) return;
      const maxAhead = Math.min(7, Math.max(4, (config?.delayFrames || 3) + 2));
      let top = -1;
      for (let f = data.f + maxAhead; f >= data.f; f--) {
        if (localInputs.has(f)) { top = f; break; }
      }
      if (top >= data.f) sendWindow(top, top - data.f + 1);
      return;
    }
    if (data.t === 'chk' && active && Number.isInteger(data.f) && data.f >= 0 && Number.isFinite(Number(data.h))) {
      if (data.m != null && (Number(data.m) >>> 0) !== (config?.seed >>> 0)) return;
      if (data.f < simFrame - 300) return;
      remoteChecksums.set(data.f | 0, Number(data.h) >>> 0);
      checkFrameHash(data.f | 0);
    }
  }

  function step(localRawInput) {
    if (!active) return { ready: false, stallFrames: 0, simFrame };
    const delay = config?.delayFrames || fixedDelay || 3;
    const targetFrame = simFrame + delay;
    if (!localInputs.has(targetFrame)) {
      let packed;
      if (pendingQueue.length > 0) {
        packed = pendingQueue.shift();
        const tail = pendingQueue.length ? pendingQueue[pendingQueue.length - 1] : packed;
        const freshPacked = packCompactTuple(localRawInput);
        if (hasActionEdge(localRawInput) || !tupleEquals(freshPacked, tail)) {
          enqueueStalledInput(localRawInput, packed);
        }
      } else {
        packed = packCompactTuple(localRawInput);
      }
      localInputs.set(targetFrame, packed);
      sendWindow(targetFrame);
    } else {
      // Preserve every distinct press, release, and direction vector sampled while stalled in FIFO order.
      enqueueStalledInput(localRawInput, localInputs.get(targetFrame));
    }
    if (!remoteInputs.has(simFrame)) {
      stallFrames++;
      totalStallFrames++;
      if (stallFrames % 2 === 1) {
        packetsSent++;
        send(1, { t: 'req', m: config?.seed ?? 0, f: simFrame }, false);
      } else if (stallFrames % 6 === 2) {
        sendWindow(targetFrame);
      }
      return { ready: false, stallFrames, simFrame };
    }
    const localInp = unpackOnlineInput(localInputs.get(simFrame));
    const remoteInp = unpackOnlineInput(remoteInputs.get(simFrame));
    const inputs = isHost ? [localInp, remoteInp] : [remoteInp, localInp];
    const steppedFrame = simFrame;
    simFrame++;
    stallFrames = 0;
    const pruneBefore = simFrame - 90;
    if (pruneBefore > 0 && simFrame % 30 === 0) {
      for (const k of localInputs.keys()) if (k < pruneBefore) localInputs.delete(k);
      for (const k of remoteInputs.keys()) if (k < pruneBefore) remoteInputs.delete(k);
      const chkPrune = simFrame - 300;
      if (chkPrune > 0) {
        for (const k of localChecksums.keys()) if (k < chkPrune) localChecksums.delete(k);
        for (const k of remoteChecksums.keys()) if (k < chkPrune) remoteChecksums.delete(k);
      }
    }
    return { ready: true, inputs, simFrame: steppedFrame };
  }

  function stop() {
    active = false;
    pendingConfig = null;
    synPhase = false;
    pendingQueue = [];
    localInputs.clear();
    remoteInputs.clear();
    localChecksums.clear();
    remoteChecksums.clear();
    syncState = 'idle';
  }

  function getStats() {
    return {
      isHost,
      localPort: isHost ? 0 : 1,
      remotePort: isHost ? 1 : 0,
      active,
      handshaking: Boolean(pendingConfig && !active),
      delayFrames: config?.delayFrames || pendingConfig?.delayFrames || fixedDelay || 3,
      measuredRttTicks,
      simFrame,
      stallFrames,
      totalStallFrames,
      packetsSent,
      packetsReceived,
      checksumsMatched,
      checksumMismatches,
      syncState,
      config: config ? { ...config } : null,
    };
  }

  return {
    startHandshake,
    sendGuestPick,
    sendLeave,
    tickHandshake,
    handlePacket,
    step,
    recordLocalChecksum,
    stop,
    getStats,
  };
}

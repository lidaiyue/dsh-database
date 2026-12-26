export const CONNECT_MS = 15000;
export const QUERY_MS = 30000;

// How long a *handle* (the pool wrapper) is kept after its last use.
//
// Not a socket lifetime, and deliberately longer than one: each engine's pool
// evicts its own idle TCP connections on its shorter `idleTimeoutMillis`
// (60 s for pg), and reopens transparently on the next query. So a handle that
// outlives its sockets costs one small JS object, not a parked connection —
// and keeping it avoids tearing down and rebuilding the pool (and, for Oracle,
// re-running the Thick-mode init and ALTER SESSION) between two queries a user
// makes a minute apart.
const IDLE_TTL_MS = 5 * 60 * 1000;
const IDLE_SWEEP_MS = 60 * 1000;

const live = new Map();
const liveUsage = new Map();
const liveActive = new Map();
const dropVersions = new Map();
const prefixDropVersions = new Map();
const dropHooks = new Set();
let closeAllVersion = 0;

export function onLiveDrop(hook) {
  if (typeof hook !== "function") return () => {};
  dropHooks.add(hook);
  return () => { dropHooks.delete(hook); };
}

function notifyLiveDrop(event) {
  for (const hook of dropHooks) {
    try { hook(event); } catch {}
  }
}

function prefixVersionFor(connId) {
  const id = String(connId || "");
  let sum = 0;
  for (const [prefix, ver] of prefixDropVersions) {
    if (id.startsWith(prefix)) sum += ver;
  }
  return sum;
}

export function liveEpoch(connId) {
  return {
    all: closeAllVersion,
    conn: dropVersions.get(connId) || 0,
    prefix: prefixVersionFor(connId),
  };
}

function epochStale(key, epoch) {
  if (!epoch) return false;
  if (epoch.all !== closeAllVersion) return true;
  const sep = key.indexOf("::");
  const connId = sep >= 0 ? key.slice(0, sep) : key;
  if ((dropVersions.get(connId) || 0) !== epoch.conn) return true;
  return prefixVersionFor(connId) !== (epoch.prefix || 0);
}

export function touchLive(key) {
  liveUsage.set(key, Date.now());
}

export function markLive(key, handle) {
  for (const method of ["query", "queryCell", "queryRaw", "exec", "transact"]) {
    const original = handle[method];
    if (typeof original !== "function") continue;
    handle[method] = async function (...args) {
      touchLive(key);
      liveActive.set(key, (liveActive.get(key) || 0) + 1);
      try {
        return await original.apply(handle, args);
      } finally {
        const nextCount = (liveActive.get(key) || 1) - 1;
        if (nextCount <= 0) liveActive.delete(key);
        else liveActive.set(key, nextCount);
        if (live.has(key)) touchLive(key);
      }
    };
  }
  touchLive(key);
  return handle;
}

export function liveKey(conn, extra) {
  return (conn.liveId || conn.id) + "::" + conn.type + "::" + String(extra || "");
}

export function peekLive(key) {
  return live.get(key);
}

// Evict a handle that the driver reported as dead. Identity-checked so a late
// 'end' from an old client cannot remove a newer handle registered under the
// same key.
export function forgetLive(key, handle) {
  if (live.get(key) !== handle) return false;
  live.delete(key);
  liveUsage.delete(key);
  liveActive.delete(key);
  notifyLiveDrop({ kind: "key", key });
  return true;
}

// Register a freshly built handle under `key`. Two concurrent first connects
// can both miss the `peekLive` in their engine's `handle()` — the pool build is
// async — and would otherwise silently park two pools behind one key, the loser
// never closed. The loser is closed here and the winner (whoever registered
// first) is handed to both callers, the same resolution Oracle applies locally
// after its connect-time schema round trip.
export async function rememberLive(key, handle, wrap = true, epoch) {
  if (epochStale(key, epoch)) {
    try { await handle.close(); } catch {}
    throw new Error("connection-reset");
  }
  const existing = live.get(key);
  if (existing) {
    try { await handle.close(); } catch {}
    touchLive(key);
    return existing;
  }
  if (wrap) {
    live.set(key, markLive(key, handle));
    return live.get(key);
  }
  touchLive(key);
  live.set(key, handle);
  return handle;
}

async function reapIdleLive() {
  const now = Date.now();
  let closed = 0;
  for (const [key, handle] of [...live]) {
    if ((liveActive.get(key) || 0) > 0) continue;
    const last = liveUsage.get(key);
    if (typeof last !== "number") {
      liveUsage.set(key, now);
      continue;
    }
    if (now - last < IDLE_TTL_MS) continue;
    live.delete(key);
    liveUsage.delete(key);
    liveActive.delete(key);
    notifyLiveDrop({ kind: "key", key });
    closed += 1;
    try { await handle.close(); } catch {}
  }
  return closed;
}

export function startIdleReaper() {
  const timer = setInterval(() => { reapIdleLive().catch(() => {}); }, IDLE_SWEEP_MS);
  timer.unref?.();
  return timer;
}

export async function dropLive(connId) {
  const base = String(connId || "");
  dropVersions.set(base, (dropVersions.get(base) || 0) + 1);
  notifyLiveDrop({ kind: "conn", connId: base });
  for (const [key, handle] of [...live]) {
    if (!key.startsWith(base + "::")) continue;
    live.delete(key);
    liveUsage.delete(key);
    liveActive.delete(key);
    try { await handle.close(); } catch {}
  }
}

/** Close every pooled handle belonging to one workspace namespace. */
export async function dropLivePrefix(prefix) {
  const base = String(prefix || "");
  if (base === "") return;
  prefixDropVersions.set(base, (prefixDropVersions.get(base) || 0) + 1);
  notifyLiveDrop({ kind: "prefix", prefix: base });
  for (const [key, handle] of [...live]) {
    if (!key.startsWith(base)) continue;
    const sep = key.indexOf("::");
    const liveId = sep >= 0 ? key.slice(0, sep) : key;
    dropVersions.set(liveId, (dropVersions.get(liveId) || 0) + 1);
    live.delete(key);
    liveUsage.delete(key);
    liveActive.delete(key);
    try { await handle.close(); } catch {}
  }
}

export async function closeAllLive() {
  closeAllVersion += 1;
  notifyLiveDrop({ kind: "all" });
  for (const key of [...live.keys()]) {
    const handle = live.get(key);
    live.delete(key);
    liveUsage.delete(key);
    liveActive.delete(key);
    try { Promise.resolve(handle.close()).catch(() => {}); } catch {}
  }
  liveUsage.clear();
  liveActive.clear();
  dropVersions.clear();
  prefixDropVersions.clear();
}

// Driver errors carry the connection string more often than not: pg prints the
// DSN on a refused connection, Oracle prints the descriptor, and every driver
// echoes `password=` in an auth failure. All three land in the browser as-is, so
// the userinfo of any URL and any `password: value` pair is stripped here.
const USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi;
const SECRET_PAIR_RE = /\b([A-Za-z0-9_.-]*(?:password|passwd|pwd|auth\s*token|token|secret|api[_-]?key))\s*[=:]\s*\S+/gi;

export function safeMessage(error) {
  const text = error && error.message ? String(error.message) : String(error);
  return text
    .replace(USERINFO_RE, "$1[redacted]@")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(SECRET_PAIR_RE, "$1=[redacted]")
    .slice(0, 300);
}

// TLS options for a connection whose "SSL" box is ticked.
//
// Verification is ON by default: the certificate chain is checked against the
// system trust store, so an active attacker on the network path cannot present
// its own certificate and read or alter production traffic. The plugin used to
// pass `rejectUnauthorized: false` unconditionally, which kept the bytes
// encrypted but accepted *any* certificate — including an expired, mismatched or
// attacker-issued one — while the UI called that "SSL".
//
// A self-signed certificate is a legitimate setup for an internal server, so it
// is still reachable, but only through an explicit per-connection opt-in that
// the connection dialog names for what it is.
export function tlsOptions(conn) {
  return conn && conn.sslAllowUntrusted === true
    ? { rejectUnauthorized: false }
    : { rejectUnauthorized: true };
}

export async function loadModule(spec, label) {
  try {
    const mod = await import(spec);
    return mod.default || mod;
  } catch (error) {
    throw new Error("缺少 " + label + " 驱动（" + spec + "）：" + safeMessage(error));
  }
}

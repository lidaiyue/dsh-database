import { MAX_KEYS, resultOf } from "../sql.js";
import { CONNECT_MS, QUERY_MS, forgetLive, liveEpoch, loadModule, liveKey, peekLive, rememberLive, tlsOptions, touchLive } from "../live.js";

export const type = "redis";

// The console is a query tool. Scripting reaches every database and can run
// arbitrary code; admin/session-mutating verbs rewrite, pause, or poison the
// shared cached client. Matched on the first whitespace token.
const BLOCKED_COMMANDS = new Set([
  "EVAL", "EVAL_RO", "EVALSHA", "EVALSHA_RO",
  "SCRIPT", "FUNCTION", "FCALL", "FCALL_RO",
  "DEBUG", "SHUTDOWN",
  "MODULE", "CONFIG", "ACL",
  "FLUSHALL", "FLUSHDB", "SWAPDB",
  "SLAVEOF", "REPLICAOF", "CLUSTER", "FAILOVER",
  "SAVE", "BGSAVE", "BGREWRITEAOF",
  "RESTORE", "RESTORE-ASKING", "MIGRATE", "SYNC", "PSYNC",
  "CLIENT", "MONITOR",
  "SELECT", "AUTH", "QUIT", "RESET", "HELLO",
  "MULTI", "EXEC", "DISCARD", "WATCH", "UNWATCH",
  "READONLY", "READWRITE", "ASKING",
  "SUBSCRIBE", "PSUBSCRIBE", "SSUBSCRIBE",
  "BLPOP", "BRPOP", "BRPOPLPUSH", "BLMOVE", "BLMPOP", "BZPOPMIN", "BZPOPMAX", "BZMPOP",
  "WAIT", "WAITAOF", "XREAD", "XREADGROUP",
  "KEYS", "MOVE", "COPY",
]);

export function commandBlocked(command) {
  const verb = String(command || "").trim().split(/\s+/)[0] || "";
  return verb !== "" && BLOCKED_COMMANDS.has(verb.toUpperCase());
}

// Attach end/error to the handle that was actually registered. A lost race
// closes `client` while `rememberLive` returns the winner; listening on the
// loser and forgetting the winner drops the live connection and leaks it.
export function bindRedisLifetime(key, client, handle) {
  const evict = (fromEnd) => {
    if (!forgetLive(key, handle)) return;
    if (fromEnd) return;
    try { client.disconnect(); } catch { /* already closing */ }
  };
  client.once("end", () => evict(true));
  client.on("error", () => evict(false));
}

export async function runPipeline(client, enqueue, touch) {
  touch?.();
  const pipe = client.pipeline();
  enqueue(pipe);
  const replies = await pipe.exec();
  touch?.();
  if (!Array.isArray(replies)) throw new Error("redis-pipeline-failed");
  const out = new Array(replies.length);
  for (let i = 0; i < replies.length; i++) {
    const entry = replies[i];
    if (Array.isArray(entry) && entry[0]) throw entry[0];
    if (entry instanceof Error) throw entry;
    out[i] = Array.isArray(entry) ? entry[1] : entry;
  }
  return out;
}

export async function scanKeys(client, limit, touch) {
  const keys = [];
  const seen = new Set();
  let cursor = "0";
  do {
    touch?.();
    const reply = await client.scan(cursor, "COUNT", 200);
    touch?.();
    cursor = String(reply[0]);
    for (const key of reply[1] || []) {
      const name = String(key);
      if (seen.has(name)) continue;
      seen.add(name);
      keys.push(name);
      if (keys.length >= limit) break;
    }
  } while (cursor !== "0" && keys.length < limit);
  return keys;
}

export function redisClientOptions(conn, dbIndex = 0) {
  const index = Number.isInteger(dbIndex) && dbIndex >= 0 ? dbIndex : 0;
  return {
    host: conn.host || "127.0.0.1",
    port: Number(conn.port) || 6379,
    password: conn.password || undefined,
    db: index,
    ...(conn.ssl === true ? { tls: tlsOptions(conn) } : {}),
    connectTimeout: CONNECT_MS,
    maxRetriesPerRequest: 1,
    // A blocking command (`BLPOP`, `WAIT`) or a huge `KEYS *` on a busy server
    // otherwise never settles, and this handle is shared by every later request
    // on the same db index. `maxRetriesPerRequest` bounds retries, not the
    // command itself, so an explicit cap is needed.
    commandTimeout: QUERY_MS,
    lazyConnect: true,
    enableOfflineQueue: false,
    // Retrying is the driver's default, and here it is harmful: a connection
    // that cannot be reached would otherwise be retried in the background for as
    // long as the host runs, one client per failed attempt, none of them
    // reachable by `closeAllLive` (they were never registered). The caller sees
    // the failure immediately and can retry deliberately.
    retryStrategy: () => null,
  };
}

export async function handle(conn, dbIndex) {
  const rawIndex = dbIndex === undefined || dbIndex === null || dbIndex === "" ? 0 : Number(dbIndex);
  const index = Number.isInteger(rawIndex) && rawIndex >= 0 ? rawIndex : 0;
  const key = liveKey(conn, String(index));
  const existing = peekLive(key);
  if (existing) {
    touchLive(key);
    return existing;
  }
  const epoch = liveEpoch(conn.liveId || conn.id);
  const Redis = await loadModule("ioredis", "Redis");
  const client = new Redis(redisClientOptions(conn, index));
  // Prevent unhandled 'error' events during connect() / rememberLive().
  const swallowBootError = () => {};
  client.on("error", swallowBootError);
  try {
    await client.connect();
  } catch (error) {
    // `rememberLive` is never reached on a failed connect, so this client is not
    // in the registry — nothing else will ever close it. Without this the driver
    // keeps it (and its retry timer) alive for the life of the process.
    try { client.disconnect(); } catch {}
    throw error;
  }
  const next = {
    type: "redis",
    client,
    db: index,
    touch() {
      touchLive(key);
    },
    async close() {
      client.disconnect();
    },
  };
  const registered = await rememberLive(key, next, false, epoch);
  if (registered !== next) {
    // Loser is already disconnecting. Keep boot error handler so a late error
    // cannot surface as unhandled, without touching the winner's registry entry.
    return registered;
  }
  client.off("error", swallowBootError);
  if (client.status === "end" || client.status === "close") {
    forgetLive(key, next);
    try { client.disconnect(); } catch {}
    throw new Error("redis-disconnected");
  }
  // retryStrategy is disabled, so any disconnect is terminal. Evict this
  // handle on end/error instead of relying on the idle reaper: touchLive()
  // on each peek would keep refreshing its TTL forever.
  bindRedisLifetime(key, client, next);
  return registered;
}

export async function schemas() {
  return { items: [] };
}

export async function children(conn, path) {
  const kind = path && path.kind ? path.kind : "root";
  if (kind === "root") {
    // A configured default database (e.g. `"database": "5"` in the workspace
    // connection file) narrows the tree to that single database.
    const configured = String(conn.database == null ? "" : conn.database).trim();
    if (/^\d+$/.test(configured)) {
      const only = Number(configured);
      const db = await handle(conn, only);
      let keys = 0;
      try {
        let info = "";
    try {
      info = await db.client.info("keyspace");
    } catch {}
        const match = new RegExp("^db" + only + ":keys=(\\d+)", "m").exec(String(info || ""));
        if (match) keys = Number(match[1]) || 0;
      } catch {}
      return [{ kind: "redis-db", name: "db" + only, index: only, keys }];
    }
    const db = await handle(conn, 0);
    let count = 16;
    try {
      const cfg = await db.client.config("GET", "databases");
      if (Array.isArray(cfg) && cfg[1]) count = Math.max(1, Number(cfg[1]) || 16);
    } catch {}
    count = Math.min(count, 64);
    let info = "";
    try {
      info = await db.client.info("keyspace");
    } catch {}
    const used = {};
    String(info || "").split("\n").forEach((line) => {
      const match = /^db(\d+):keys=(\d+)/.exec(line.trim());
      if (match) used[Number(match[1])] = Number(match[2]);
    });
    const items = [];
    for (let i = 0; i < count; i++) {
      items.push({ kind: "redis-db", name: "db" + i, index: i, keys: used[i] || 0 });
    }
    return items;
  }
  if (kind === "redis-db") {
    const db = await handle(conn, path.index);
    const keys = await scanKeys(db.client, MAX_KEYS, db.touch);
    keys.sort();
    return keys.map((keyName) => ({
      kind: "key",
      name: keyName,
      database: String(path.index),
      truncated: keys.length >= MAX_KEYS,
    }));
  }
  return [];
}

// Longest string value shown in the key preview.
//
// Deliberately below `CELL_CHARS_MAX` (8000): `resultOf` runs every value
// through `cell()`, which cuts at that limit, so a cap at or above it would lose
// the trailing "… (N bytes total)" note — exactly the part that tells the user
// the value is bigger than what they can see. Redis allows a 512 MB value, so
// the point is that the server sends a bounded slice rather than all of it.
const MAX_STRING_BYTES = 6 * 1024;
// Fields / members / entries shown for the collection types.
const MAX_ENTRIES = 200;

export async function inspect(conn, path) {
  const db = await handle(conn, path.database);
  const key = String(path.key || "");
  // type + ttl in one round trip; the value read is one more pipeline below.
  const [typeRaw, ttl] = await runPipeline(db.client, (pipe) => {
    pipe.type(key);
    pipe.ttl(key);
  }, db.touch);
  const keyType = typeRaw === null || typeRaw === undefined ? "none" : String(typeRaw);
  let value = "";
  // Every branch bounds the read at the SERVER. `get`, `hgetall` and `smembers`
  // were fetched whole and only then truncated: a 512 MB string, or a set with
  // millions of members, was pulled into the host process and reduced to 200
  // lines. `lrange`/`zrange` already took a range; these now do the same.
  if (keyType === "string") {
    const [bytesRaw, rangeRaw] = await runPipeline(db.client, (pipe) => {
      pipe.strlen(key);
      pipe.getrange(key, 0, MAX_STRING_BYTES - 1);
    }, db.touch);
    const bytes = Number(bytesRaw) || 0;
    const raw = rangeRaw === null || rangeRaw === undefined ? "" : String(rangeRaw);
    value = raw + (bytes > MAX_STRING_BYTES ? "\n… (" + bytes + " bytes total)" : "");
  } else if (keyType === "hash") {
    // HSCAN rather than HGETALL: loop until MAX_ENTRIES fields are gathered
    // or the cursor finishes (a single HSCAN step may legally return 0 pairs).
    const fields = Object.create(null);
    let count = 0;
    let cursor = "0";
    let more = false;
    for (let step = 0; step < 8; step += 1) {
      const [scanRaw] = await runPipeline(db.client, (pipe) => {
        pipe.hscan(key, cursor, "COUNT", MAX_ENTRIES * 2);
      }, db.touch);
      const reply = Array.isArray(scanRaw) ? scanRaw : ["0", []];
      cursor = String(reply[0] ?? "0");
      const flat = Array.isArray(reply[1]) ? reply[1] : [];
      for (let i = 0; i + 1 < flat.length; i += 2) {
        const k = String(flat[i]);
        if (!(k in fields)) {
          if (count >= MAX_ENTRIES) { more = true; break; }
          count += 1;
        }
        fields[k] = flat[i + 1];
      }
      if (more || cursor === "0") break;
    }
    value = JSON.stringify(fields, null, 2);
    if (more || cursor !== "0") value += "\n… (more fields not shown)";
  } else if (keyType === "list") {
    const [members] = await runPipeline(db.client, (pipe) => {
      pipe.lrange(key, 0, MAX_ENTRIES - 1);
    }, db.touch);
    value = (Array.isArray(members) ? members : []).join("\n");
  } else if (keyType === "set") {
    // SSCAN instead of SMEMBERS, looping past empty cursor steps up to MAX_ENTRIES.
    const seen = new Set();
    const out = [];
    let cursor = "0";
    let more = false;
    for (let step = 0; step < 8; step += 1) {
      const [scanRaw] = await runPipeline(db.client, (pipe) => {
        pipe.sscan(key, cursor, "COUNT", MAX_ENTRIES * 2);
      }, db.touch);
      const reply = Array.isArray(scanRaw) ? scanRaw : ["0", []];
      cursor = String(reply[0] ?? "0");
      const members = Array.isArray(reply[1]) ? reply[1] : [];
      for (const m of members) {
        const s = String(m);
        if (seen.has(s)) continue;
        if (out.length >= MAX_ENTRIES) { more = true; break; }
        seen.add(s);
        out.push(s);
      }
      if (more || cursor === "0") break;
    }
    value = out.join("\n");
    if (more || cursor !== "0") value += "\n… (more members not shown)";
  } else if (keyType === "zset") {
    const [z] = await runPipeline(db.client, (pipe) => {
      pipe.zrange(key, 0, MAX_ENTRIES - 1, "WITHSCORES");
    }, db.touch);
    const list = Array.isArray(z) ? z : [];
    const lines = [];
    for (let i = 0; i < list.length; i += 2) lines.push(list[i] + "\t" + list[i + 1]);
    value = lines.join("\n");
  } else value = "(" + keyType + ")";
  return resultOf(["key", "type", "ttl", "value"], [[key, keyType, ttl, value]], false);
}

// DEL one key by name. The console's command path splits on whitespace, so a
// key such as "a b" cannot go through it — the name has to arrive as one field.
// A missing name is refused: DEL "" is a real command and must not be the
// result of a request that forgot the field.
export async function removeKey(conn, path) {
  const key = path && path.key != null ? String(path.key) : "";
  if (key === "") throw new Error("empty-key");
  const rawDb = path && path.database;
  if (rawDb === undefined || rawDb === null || String(rawDb).trim() === "") throw new Error("bad-db");
  const index = Number(rawDb);
  if (!Number.isInteger(index) || index < 0) throw new Error("bad-db");
  const db = await handle(conn, index);
  db.touch?.();
  const deleted = await db.client.del(key);
  db.touch?.();
  return { ok: true, deleted: Number(deleted) || 0 };
}

export async function test(conn) {
  const Redis = await loadModule("ioredis", "Redis");
  const client = new Redis(redisClientOptions(conn, 0));
  client.on("error", () => {});
  try {
    await client.connect();
    const pong = await client.ping();
    return { ok: true, message: String(pong || "PONG") };
  } finally {
    try { client.disconnect(); } catch {}
  }
}

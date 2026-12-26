import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { schemaNamesOf } from "./sql.js";

export const DB_DIR = "db";
export const CONFIG_REL = "db/connection.json";
export const CONFIG_RELS = ["db/connection.json", "db/connections.json", "DB/connection.json", "DB/connections.json"];
export const CONFIG_VERSION = 1;
export const TYPES = new Set(["postgres", "mysql", "oracle", "redis"]);

const DEFAULT_PORTS = { postgres: 5432, mysql: 3306, oracle: 1521, redis: 6379 };
const MAX_TEXT = 4096;

function textOf(value, max = MAX_TEXT) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function inside(root, target) {
  const back = relative(root, target);
  return back === "" || (!back.startsWith(".." + sep) && back !== ".." && !isAbsolute(back));
}

/** Deterministic live-cache namespace prefix for one workspace. */
export function workspaceTag(cwd) {
  const raw = String(cwd || "");
  return createHash("sha1").update(raw).digest("hex").slice(0, 12);
}

/**
 * Normalize one connection object from disk or from a request draft.
 * Unknown fields are dropped; no environment lookups happen here.
 * `previous` supplies the password when the request left the field blank and
 * the destination (type/host/port) did not change.
 */
export function sanitizeConnection(raw, previous) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("bad-connection");
  const type = textOf(raw.type, 32).toLowerCase();
  if (!TYPES.has(type)) throw new Error("unsupported-type");
  const name = textOf(raw.name, 100);
  if (name === "") throw new Error("name-required");
  if (/[\r\n\t]/.test(String(raw.name || "").trim())) throw new Error("bad-name");
  const redis = type === "redis";
  const rawHost = textOf(raw.host, 255) || "127.0.0.1";
  // Oracle's Host field is often filled by pasting a SQL*Plus connect
  // identifier (user/pass@host or just @host); keep only the host part.
  const host = type === "oracle" && rawHost.includes("@")
    ? rawHost.slice(rawHost.lastIndexOf("@") + 1).trim() || "127.0.0.1"
    : rawHost;
  const portRaw = Math.trunc(Number(raw.port));
  const port = Number.isFinite(portRaw) && portRaw > 0 && portRaw <= 65535 ? portRaw : DEFAULT_PORTS[type];
  const ssl = raw.ssl === true;
  const sslAllowUntrusted = ssl && raw.sslAllowUntrusted === true;
  const sameDestination = Boolean(previous)
    && previous.type === type
    && String(previous.host || "").trim() === host
    && (Number(previous.port) || DEFAULT_PORTS[type]) === port
    && !(previous.ssl === true && !ssl)
    && !(previous.ssl === true && previous.sslAllowUntrusted !== true && sslAllowUntrusted);
  const providedPassword = typeof raw.password === "string" ? raw.password : null;
  const keepOld = !providedPassword && sameDestination && typeof previous.password === "string";
  const rawDb = textOf(raw.database, 200);
  const redisDb = redis && /^\d+$/.test(rawDb) ? String(Number(rawDb)) : "";
  const out = {
    name,
    type,
    host,
    port,
    user: redis ? "" : textOf(raw.user, 200),
    password: keepOld ? previous.password : (providedPassword || ""),
    database: redis ? redisDb : rawDb,
    ssl,
    sslAllowUntrusted,
    schemas: redis ? [] : schemaNamesOf({ schemas: raw.schemas }),
    hideBuiltinDatabases: type === "postgres" ? raw.hideBuiltinDatabases !== false : false,
  };
  if (type === "oracle") {
    const instantClientEnv = textOf(raw.instantClientEnv, 200);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(instantClientEnv)) out.instantClientEnv = instantClientEnv;
  }
  return out;
}

/** Sanitize a whole list, rejecting duplicate names (case-insensitive). */
export function sanitizeConnections(list) {
  if (!Array.isArray(list)) throw new Error("bad-config");
  if (list.length > 64) throw new Error("too-many-connections");
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const row = sanitizeConnection(raw);
    const key = row.name.toLowerCase();
    if (seen.has(key)) throw new Error("duplicate-connection");
    seen.add(key);
    out.push(row);
  }
  return out;
}

function parseDotEnv(text) {
  const map = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const noExport = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = noExport.indexOf("=");
    if (eq <= 0) continue;
    const key = noExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = noExport.slice(eq + 1).trim();
    const quote = value.charAt(0);
    if ((quote === '"' || quote === "'") && value.endsWith(quote) && value.length >= 2) {
      value = value.slice(1, -1);
    } else {
      const hash = value.indexOf(" #");
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    if (!map.has(key)) map.set(key, value);
  }
  return map;
}

/** Resolve an env-var reference from process.env, then workspace .env files. */
const DOT_ENV_FILES = [".env.local", ".env", ".env.development", ".env.production", ".env.test"];
const ENV_REF_CACHE_MAX = 64;
const ENV_REF_MISS_TTL_MS = 2000;
const envFileCache = new Map();
const envRefCache = new Map();

async function readDotEnvFile(cwd, rel) {
  const abs = join(cwd, rel);
  let realRoot;
  let realFile;
  try {
    realRoot = await realWorkspace(cwd);
    realFile = await realpath(abs);
  } catch {
    return null;
  }
  if (!inside(realRoot, realFile)) return null;
  let info;
  try {
    info = await stat(realFile);
  } catch (error) {
    if (error && error.code === "ENOENT") return null;
    return null;
  }
  if (!info.isFile()) return null;
  const hit = envFileCache.get(realFile);
  if (hit && hit.mtimeMs === info.mtimeMs && hit.ctimeMs === info.ctimeMs && hit.size === info.size) {
    return hit;
  }
  try {
    const map = parseDotEnv(await readFile(realFile, "utf8"));
    const entry = { map, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size };
    if (envFileCache.size >= ENV_REF_CACHE_MAX) envFileCache.clear();
    envFileCache.set(realFile, entry);
    return entry;
  } catch {
    return null;
  }
}

export async function resolveEnvRef(cwd, key) {
  if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return "";
  const fromProc = process.env[key];
  if (typeof fromProc === "string" && fromProc !== "") return fromProc;
  if (typeof cwd !== "string" || cwd === "") return "";
  const cacheKey = resolve(cwd) + "\0" + key;
  const hit = envRefCache.get(cacheKey);
  if (hit) {
    if (hit.value === null) {
      if (Date.now() - hit.at < ENV_REF_MISS_TTL_MS) return "";
    } else {
      const info = await stat(hit.path).catch(() => null);
      if (info && info.isFile() && info.mtimeMs === hit.mtimeMs && info.ctimeMs === hit.ctimeMs && info.size === hit.size) {
        return hit.value;
      }
    }
    envRefCache.delete(cacheKey);
  }
  for (const file of DOT_ENV_FILES) {
    const entry = await readDotEnvFile(cwd, file);
    if (entry === null) continue;
    const value = entry.map.get(key);
    if (typeof value === "string" && value !== "") {
      if (envRefCache.size >= ENV_REF_CACHE_MAX) envRefCache.clear();
      envRefCache.set(cacheKey, {
        value,
        path: join(cwd, file),
        mtimeMs: entry.mtimeMs,
        ctimeMs: entry.ctimeMs,
        size: entry.size,
        at: Date.now(),
      });
      return value;
    }
  }
  if (envRefCache.size >= ENV_REF_CACHE_MAX) envRefCache.clear();
  envRefCache.set(cacheKey, { value: null, path: "", mtimeMs: 0, ctimeMs: 0, size: 0, at: Date.now() });
  return "";
}

// ── machine-local user settings & Oracle Instant Client resolution ─────────

const USER_SETTINGS_FILE = "dsh-database.json";
const STANDARD_ORACLE_ENV_KEYS = ["ORACLE_INSTANT_CLIENT", "OCI_LIB_DIR", "ORACLE_HOME"];

export function userSettingsPath() {
  const base = process.env.DSH_HOME && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : join(homedir(), ".dsh");
  return join(base, USER_SETTINGS_FILE);
}

function normalizeInstantClientPath(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (trimmed === "") return "";
  if (trimmed.length > 1024 || /[\0\r\n]/.test(trimmed)) throw new Error("bad-path");
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export async function readUserSettings() {
  const file = userSettingsPath();
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return { oracleInstantClient: "" };
    return { oracleInstantClient: "" };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { oracleInstantClient: "" };
    }
    let oracleInstantClient = "";
    try {
      oracleInstantClient = normalizeInstantClientPath(parsed.oracleInstantClient);
    } catch {
      oracleInstantClient = "";
    }
    return { oracleInstantClient };
  } catch {
    return { oracleInstantClient: "" };
  }
}

export async function saveUserSettings(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new Error("bad-config");
  }
  const current = await readUserSettings();
  const next = {
    oracleInstantClient: Object.prototype.hasOwnProperty.call(patch, "oracleInstantClient")
      ? normalizeInstantClientPath(patch.oracleInstantClient)
      : current.oracleInstantClient,
  };
  const file = userSettingsPath();
  await serializeWrite(file, async () => {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writePrivate(file, JSON.stringify(next, null, 2) + "\n");
  });
  return next;
}

async function findOracleClientLib(dir, platform = process.platform) {
  if (typeof dir !== "string" || dir.trim() === "") return "";
  let info;
  try {
    info = await stat(dir);
  } catch {
    return "";
  }
  if (!info.isDirectory()) return "";
  if (platform === "darwin") {
    try {
      const lib = join(dir, "libclntsh.dylib");
      const libInfo = await stat(lib);
      return libInfo.isFile() ? "libclntsh.dylib" : "";
    } catch {
      return "";
    }
  }
  if (platform === "win32") {
    try {
      const lib = join(dir, "oci.dll");
      const libInfo = await stat(lib);
      return libInfo.isFile() ? "oci.dll" : "";
    } catch {
      return "";
    }
  }
  try {
    const names = await readdir(dir);
    const exact = names.find((name) => name === "libclntsh.so");
    if (exact) return exact;
    const versioned = names
      .filter((name) => /^libclntsh\.so\./.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))[0];
    return versioned || "";
  } catch {
    return "";
  }
}

export async function inspectOracleClientDir(dir, platform = process.platform) {
  const normalized = (() => {
    try { return normalizeInstantClientPath(dir); } catch { return ""; }
  })();
  if (normalized === "") return { dir: "", exists: false, hasLib: false, libName: "" };
  let exists = false;
  try {
    const info = await stat(normalized);
    exists = info.isDirectory();
  } catch {
    exists = false;
  }
  if (!exists) return { dir: normalized, exists: false, hasLib: false, libName: "" };
  const libName = await findOracleClientLib(normalized, platform);
  return { dir: normalized, exists: true, hasLib: libName !== "", libName };
}

function defaultOracleSearchRoots(platform = process.platform) {
  const home = homedir();
  // Avoid TCC-protected macOS directories (~/Documents, ~/Desktop, ~/Downloads)
  // so launchd background checks never stall or trigger permission prompts.
  if (platform === "darwin") {
    return {
      direct: ["/opt/homebrew/lib", "/usr/local/lib"],
      scan: ["/opt/oracle", "/Applications/Oracle", join(home, "oracle"), home],
      nested: [],
    };
  }
  if (platform === "win32") {
    return {
      direct: [],
      scan: ["C:\\oracle", "C:\\"],
      nested: [],
    };
  }
  return {
    direct: ["/usr/local/lib"],
    scan: ["/opt/oracle", join(home, "oracle"), home],
    nested: ["/usr/lib/oracle"],
  };
}

export async function detectOracleInstantClientDir(options = {}) {
  const platform = options.platform || process.platform;
  const roots = options.roots || defaultOracleSearchRoots(platform);
  const candidates = [];

  for (const parent of roots.scan || []) {
    let entries;
    try {
      entries = await readdir(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    const matched = entries
      .filter((entry) => entry.isDirectory() && /^instantclient/i.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const name of matched) candidates.push(join(parent, name));
  }

  for (const parent of roots.nested || []) {
    let entries;
    try {
      entries = await readdir(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    const versions = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const ver of versions) {
      candidates.push(join(parent, ver, "client64", "lib"));
      candidates.push(join(parent, ver, "client", "lib"));
    }
  }

  for (const direct of roots.direct || []) {
    candidates.push(direct);
  }

  for (const dir of candidates) {
    const libName = await findOracleClientLib(dir, platform);
    if (libName !== "") return dir;
  }
  return "";
}

/**
 * Resolve Oracle Instant Client directory for one connection:
 *   1. connection.instantClientEnv (process.env only — workspace .env* is never
 *      consulted so an untrusted repository cannot trigger native dlopen)
 *   2. machine-local user settings (~/.dsh/dsh-database.json)
 *   3. standard env vars (ORACLE_INSTANT_CLIENT, OCI_LIB_DIR, ORACLE_HOME)
 *   4. common local install directories containing the native client library
 */
export async function resolveOracleInstantClient(cwd, row, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  if (row && typeof row.instantClientEnv === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(row.instantClientEnv)) {
    const raw = typeof env[row.instantClientEnv] === "string" ? env[row.instantClientEnv].trim() : "";
    if (raw) {
      let normalized = "";
      try { normalized = normalizeInstantClientPath(raw); } catch { normalized = ""; }
      if (normalized) return { dir: normalized, source: "env-ref" };
    }
  }
  const settings = options.settings || await readUserSettings();
  if (settings && settings.oracleInstantClient) {
    return { dir: settings.oracleInstantClient, source: "user-settings" };
  }
  for (const key of STANDARD_ORACLE_ENV_KEYS) {
    const val = typeof env[key] === "string" ? env[key].trim() : "";
    if (!val) continue;
    let normalized = val;
    try { normalized = normalizeInstantClientPath(val); } catch { continue; }
    if (key === "ORACLE_HOME") {
      if (await findOracleClientLib(normalized, platform)) {
        return { dir: normalized, source: "process-env" };
      }
      const subLib = join(normalized, "lib");
      if (await findOracleClientLib(subLib, platform)) {
        return { dir: subLib, source: "process-env" };
      }
      continue;
    }
    return { dir: normalized, source: "process-env" };
  }
  if (!options.skipAutoDetect) {
    const detected = await detectOracleInstantClientDir(options);
    if (detected) return { dir: detected, source: "auto-detect" };
  }
  return { dir: "", source: "" };
}

/** The public shape of one connection for the browser (no plaintext password). */
export function publicConnection(row) {
  return {
    name: row.name,
    // `id` stays the connection name so existing tree/result code can use it.
    id: row.name,
    type: row.type,
    host: row.host || "",
    port: row.port || DEFAULT_PORTS[row.type] || 0,
    user: row.type === "redis" ? "" : (row.user || ""),
    database: row.database || "",
    ssl: row.ssl === true,
    sslAllowUntrusted: row.ssl === true && row.sslAllowUntrusted === true,
    schemas: row.type === "redis" ? [] : schemaNamesOf(row),
    hideBuiltinDatabases: row.type === "postgres" && row.hideBuiltinDatabases !== false,
    hasPassword: typeof row.password === "string" && row.password !== "",
    ...(row.instantClientEnv ? { instantClientEnv: row.instantClientEnv } : {}),
  };
}

async function realWorkspace(cwd) {
  if (typeof cwd !== "string" || cwd === "") throw new Error("cwd-required");
  try {
    return await realpath(cwd);
  } catch {
    throw new Error("cwd-required");
  }
}

export function configPath(cwd) {
  return join(cwd, DB_DIR, "connection.json");
}

const CONFIG_CACHE_MAX = 64;
const configCache = new Map();

function configCacheKey(cwd, rel) {
  return resolve(String(cwd)) + "\0" + rel;
}

function rememberConfig(cwd, rel, info, value) {
  if (configCache.size >= CONFIG_CACHE_MAX) configCache.clear();
  configCache.set(configCacheKey(cwd, rel), {
    mtimeMs: info.mtimeMs,
    ctimeMs: info.ctimeMs,
    size: info.size,
    value,
  });
  return value;
}

/** Read and parse the workspace config (db/connection.json + legacy names). */
export async function readConfigRaw(cwd) {
  let realRoot;
  try {
    realRoot = await realWorkspace(cwd);
  } catch {
    return { exists: false, configPath: CONFIG_REL, connections: [], error: "" };
  }
  for (const rel of CONFIG_RELS) {
    const file = join(cwd, rel);
    let realFile;
    try {
      realFile = await realpath(file);
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw error;
    }
    if (!inside(realRoot, realFile)) continue;
    let info;
    try {
      info = await stat(realFile);
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw error;
    }
    const key = configCacheKey(cwd, rel);
    const hit = configCache.get(key);
    if (hit && hit.mtimeMs === info.mtimeMs && hit.ctimeMs === info.ctimeMs && hit.size === info.size) {
      return hit.value;
    }
    let raw;
    try {
      raw = await readFile(realFile, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("invalid-config");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid-config");
    const list = Array.isArray(parsed.connections) ? parsed.connections : null;
    if (list === null) throw new Error("invalid-config");
    const connections = list.map((item) => sanitizeConnection(item));
    const seen = new Set();
    for (const row of connections) {
      const keyName = row.name.toLowerCase();
      if (seen.has(keyName)) throw new Error("duplicate-connection");
      seen.add(keyName);
    }
    return rememberConfig(cwd, rel, info, {
      exists: true,
      rel,
      version: Number(parsed.version) || CONFIG_VERSION,
      connections,
    });
  }
  return { exists: false, rel: CONFIG_REL, connections: [] };
}

function envParsedRows(rows) {
  return rows.map((row) => {
    const { instantClientEnv, ...rest } = row;
    return {
      ...rest,
      ...(instantClientEnv ? { instantClientEnv } : {}),
    };
  });
}

/** Attach resolved secrets and runtime ids; every engine sees this shape. */
export async function resolveConnections(cwd, rows) {
  const real = await realWorkspace(cwd);
  const tag = workspaceTag(real);
  return Promise.all(rows.map(async (row) => {
    const instantClient = row.type === "oracle"
      ? (await resolveOracleInstantClient(cwd, row)).dir
      : "";
    return {
      ...row,
      password: row.password || "",
      ...(instantClient ? { instantClient } : {}),
      id: row.name,
      liveId: tag + ":" + row.name,
    };
  }));
}

export async function loadWorkspaceConnections(cwd) {
  const parsed = await readConfigRaw(cwd);
  return { exists: parsed.exists, connections: parsed.exists ? await resolveConnections(cwd, parsed.connections) : [] };
}

export async function findWorkspaceConnection(cwd, name) {
  const key = String(name || "");
  if (key === "") return undefined;
  const parsed = await readConfigRaw(cwd);
  if (!parsed.exists) return undefined;
  const row = parsed.connections.find((item) => item.name === key);
  if (!row) return undefined;
  const [resolved] = await resolveConnections(cwd, [row]);
  return resolved;
}

/**
 * Merge a browser-submitted connection list with the previous file contents:
 * a blank/missing password keeps the stored password only when the destination
 * (type/host/port/TLS) is unchanged, so a rewrite cannot move a secret.
 */
export function mergeConnections(previous, incoming) {
  if (!Array.isArray(incoming)) throw new Error("bad-config");
  if (incoming.length > 64) throw new Error("too-many-connections");
  const byName = new Map((previous || []).map((row) => [row.name.toLowerCase(), row]));
  const seen = new Set();
  const out = [];
  for (const raw of incoming) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("bad-connection");
    const name = textOf(raw.name, 100);
    if (name === "") throw new Error("name-required");
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error("duplicate-connection");
    seen.add(key);
    out.push(sanitizeConnection(raw, byName.get(key)));
  }
  return out;
}

const writeChains = new Map();

function serializeWrite(path, work) {
  const previous = writeChains.get(path) || Promise.resolve();
  const next = previous.then(work, work);
  const tail = next.then(() => undefined, () => undefined);
  writeChains.set(path, tail);
  tail.finally(() => {
    if (writeChains.get(path) === tail) writeChains.delete(path);
  });
  return next;
}

async function ensureDbDir(cwd) {
  const root = await realWorkspace(cwd);
  const dbDir = resolve(root, DB_DIR);
  if (!inside(root, dbDir) || dbDir === root) throw new Error("outside");
  let info = null;
  try { info = await stat(dbDir); } catch (error) { if (!error || error.code !== "ENOENT") throw error; }
  if (info === null) {
    await mkdir(dbDir, { recursive: true, mode: 0o700 });
  } else if (!info.isDirectory()) {
    throw new Error("not-a-directory");
  }
  const realDir = await realpath(dbDir);
  if (!inside(root, realDir)) throw new Error("outside");
  return { root, dbDir: realDir };
}

async function writePrivate(filePath, text) {
  const tmp = filePath + ".tmp-" + randomBytes(6).toString("hex");
  try {
    await writeFile(tmp, text, { encoding: "utf8", mode: 0o600 });
    try { await chmod(tmp, 0o600); } catch {}
    await rename(tmp, filePath);
    try { await chmod(filePath, 0o600); } catch {}
  } catch (error) {
    try { await rm(tmp, { force: true }); } catch {}
    throw error;
  }
}

/** Validate and write db/connection.json (0600, atomic replace). */
export async function saveWorkspaceConfig(cwd, incoming, previousRows) {
  const { root, dbDir } = await ensureDbDir(cwd);
  const file = join(dbDir, "connection.json");
  return serializeWrite(file, async () => {
    let baseRows = previousRows;
    let nextIncoming = incoming;
    if (typeof incoming === "function" || baseRows === undefined) {
      configCache.delete(configCacheKey(cwd, CONFIG_REL));
      configCache.delete(configCacheKey(root, CONFIG_REL));
      try {
        baseRows = (await readConfigRaw(cwd)).connections;
      } catch (error) {
        if (!error || error.code !== "ENOENT") throw error;
        baseRows = [];
      }
      if (typeof incoming === "function") {
        nextIncoming = incoming(baseRows);
      }
    }
    const rows = mergeConnections(baseRows || [], nextIncoming);
    const doc = { version: CONFIG_VERSION, connections: envParsedRows(rows) };
    await writePrivate(file, JSON.stringify(doc, null, 2) + "\n");
    configCache.delete(configCacheKey(cwd, CONFIG_REL));
    configCache.delete(configCacheKey(root, CONFIG_REL));
    return rows;
  });
}

// ── db/*.sql file access ──────────────────────────────────────────────────

export const SQL_FILES_MAX = 500;
export const SQL_TEXT_MAX = 1024 * 1024;

function sqlRelOk(rel) {
  if (typeof rel !== "string" || rel === "" || rel.length > 1024) return false;
  if (rel.startsWith("/") || rel.startsWith("\\") || /^[A-Za-z]:/.test(rel)) return false;
  if (/[\0\r\n]/.test(rel)) return false;
  const parts = rel.split(/[\\/]/);
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  if (parts[0] !== DB_DIR) return false;
  return /\.sql$/i.test(rel);
}

function toPosix(path) {
  return path.split(sep).join("/");
}

export async function listSqlFiles(cwd) {
  const root = await realWorkspace(cwd);
  const dbDir = join(root, DB_DIR);
  let realDir;
  try { realDir = await realpath(dbDir); } catch { return []; }
  if (!inside(root, realDir)) return [];
  let info;
  try { info = await stat(realDir); } catch { return []; }
  if (!info.isDirectory()) return [];
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > 6 || out.length >= SQL_FILES_MAX) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= SQL_FILES_MAX) return;
      if (entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) { await walk(abs, depth + 1); continue; }
      if (!entry.isFile() || !/\.sql$/i.test(entry.name)) continue;
      // Logical path always starts with lowercase `db`, even if an existing
      // case-insensitive filesystem still spells the on-disk folder `DB`.
      const rel = DB_DIR + "/" + toPosix(relative(realDir, abs));
      if (!sqlRelOk(rel)) continue;
      let st;
      try { st = await stat(abs); } catch { continue; }
      out.push({ rel, name: entry.name, size: st.size, mtime: st.mtimeMs });
    }
  };
  await walk(realDir, 0);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

async function resolveSqlTarget(cwd, rel, mustExist) {
  if (!sqlRelOk(rel)) throw new Error("bad-path");
  const root = await realWorkspace(cwd);
  const dbDir = join(root, DB_DIR);
  let realDir;
  try {
    realDir = await realpath(dbDir);
  } catch {
    if (mustExist) throw new Error("not-found");
    throw new Error("not-found");
  }
  if (!inside(root, realDir)) throw new Error("outside");
  // Build under the canonical directory path so a case-insensitive filesystem
  // that stores the folder as `DB` still compares paths with the same casing.
  const target = resolve(realDir, rel.split(/[\\/]/).slice(1).join(sep));
  if (!inside(realDir, target) || target === realDir) throw new Error("outside");
  if (mustExist) {
    let realTarget;
    try { realTarget = await realpath(target); } catch { throw new Error("not-found"); }
    if (!inside(realDir, realTarget)) throw new Error("outside");
    const info = await stat(realTarget);
    if (!info.isFile()) throw new Error("not-a-file");
    return { root, dbDir: realDir, target: realTarget };
  }
  // For writes: the deepest existing ancestor must resolve inside db/.
  let probe = target;
  while (true) {
    try {
      const realProbe = await realpath(probe);
      if (!inside(realDir, realProbe)) throw new Error("outside");
      break;
    } catch (error) {
      if (error && error.message === "outside") throw error;
      const parent = dirname(probe);
      if (parent === probe) throw new Error("outside");
      probe = parent;
    }
  }
  return { root, dbDir: realDir, target };
}

export async function readSqlFileText(cwd, rel) {
  const { target } = await resolveSqlTarget(cwd, rel, true);
  const info = await stat(target);
  if (info.size > SQL_TEXT_MAX) throw new Error("too-large");
  return readFile(target, "utf8");
}

export async function writeSqlFileText(cwd, rel, text, create) {
  if (typeof text !== "string") throw new Error("bad-text");
  if (Buffer.byteLength(text, "utf8") > SQL_TEXT_MAX) throw new Error("too-large");
  await ensureDbDir(cwd);
  const { target } = await resolveSqlTarget(cwd, rel, false);
  let exists = false;
  try { const info = await stat(target); exists = true; if (!info.isFile()) throw new Error("not-a-file"); } catch (error) {
    if (error && error.message === "not-a-file") throw error;
  }
  if (!exists && create === false) throw new Error("not-found");
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const realParent = await realpath(dirname(target));
  if (!inside(await realpath(join(await realWorkspace(cwd), DB_DIR)), realParent)) throw new Error("outside");
  await serializeWrite(target, () => writePrivate(target, text));
  return { rel };
}

export async function renameSqlFile(cwd, rel, nextRel) {
  if (!sqlRelOk(rel) || !sqlRelOk(nextRel)) throw new Error("bad-path");
  const from = await resolveSqlTarget(cwd, rel, true);
  await ensureDbDir(cwd);
  const to = await resolveSqlTarget(cwd, nextRel, false);
  let exists = false;
  try { await stat(to.target); exists = true; } catch {}
  if (exists) throw new Error("exists");
  await mkdir(dirname(to.target), { recursive: true, mode: 0o700 });
  await rename(from.target, to.target);
  return { rel: nextRel };
}

export async function deleteSqlFile(cwd, rel) {
  const { target } = await resolveSqlTarget(cwd, rel, true);
  await rm(target, { force: true });
  return { ok: true };
}

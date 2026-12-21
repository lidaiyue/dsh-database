import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

// Project connection detection. Read-only heuristics over config files across
// the workspace; results are candidates shown for confirmation and are never
// used to connect until the user saves db/connection.json.

const MAX_CANDIDATES = 30;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_WALK_DEPTH = 6;
const MAX_WALK_ENTRIES = 6000;
const MAX_GENERIC_FILES = 300;

const SKIP_DIRS = new Set([
  "node_modules", ".git", "target", "build", "dist", "out", "coverage",
  ".next", ".nuxt", ".cache", ".turbo", ".idea", ".vscode", ".gradle", ".mvn",
  "vendor", "logs", "log", "upload", "uploads", "static", "assets",
  "docs", "doc", "test", "tests", "__tests__", "fixtures", "migrations",
]);

const DEFAULT_PORTS = { postgres: 5432, mysql: 3306, oracle: 1521, redis: 6379 };

async function readText(cwd, rel) {
  try {
    const abs = join(cwd, rel);
    const info = await stat(abs);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    const text = await readFile(abs, "utf8");
    return text.length > MAX_FILE_BYTES ? text.slice(0, MAX_FILE_BYTES) : text;
  } catch {
    return null;
  }
}

function unquote(value) {
  let v = String(value == null ? "" : value).trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    v = v.slice(1, -1);
  }
  return v;
}

function truthy(value) {
  return /^(?:true|1|yes|y|on)$/i.test(String(value == null ? "" : value).trim());
}

/** Resolve `${VAR}`, `${VAR:default}`, `${VAR:-default}` placeholders against the env map. */
function interpolate(value, env) {
  const text = String(value == null ? "" : value);
  if (!text.includes("${")) return text;
  return text.replace(/\$\{\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*(?::-?([^}]*))?\}/g, (_, key, fallback) => {
    const hit = env && (env.get(key) || env.get(key.toUpperCase()) || env.get(key.toLowerCase()));
    if (hit !== undefined && hit !== "") return hit;
    return fallback !== undefined ? fallback : "";
  });
}

function safeDecodeUri(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return String(value == null ? "" : value);
  }
}

const DETECT_PROCESS_ENV_RE = /^(?:PG[A-Z0-9_]*|POSTGRES(?:QL)?_[A-Z0-9_]*|MYSQL_[A-Z0-9_]*|MARIADB_[A-Z0-9_]*|ORACLE_[A-Z0-9_]*|REDIS_[A-Z0-9_]*|DB_[A-Z0-9_]*|DATABASE_[A-Z0-9_]*|JDBC_[A-Z0-9_]*|SPRING_DATASOURCE_[A-Z0-9_]*|SPRING_DATA_REDIS_[A-Z0-9_]*)$/i;

function parseEnvText(text) {
  const map = new Map();
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const body = trimmed.startsWith("export ") ? trimmed.slice(7).trim() : trimmed;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = body.slice(eq + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1);
    } else {
      const hash = value.search(/\s+#/);
      if (hash >= 0) value = value.slice(0, hash).trim();
    }
    if (!map.has(key)) map.set(key, value);
  }
  return map;
}

// ── URL / JDBC parsing ───────────────────────────────────────────────────

function parseDbUrl(raw, source) {
  const value = String(raw || "").trim();
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  const scheme = url.protocol.replace(/:$/, "").toLowerCase();
  const type = scheme === "postgres" || scheme === "postgresql" ? "postgres"
    : scheme === "mysql" || scheme === "mysql2" || scheme === "mariadb" ? "mysql"
      : scheme === "redis" || scheme === "rediss" ? "redis"
        : scheme === "oracle" ? "oracle" : "";
  if (!type) return null;
  const pathDb = safeDecodeUri((url.pathname || "").replace(/^\/+/, ""));
  const database = type === "redis" ? (/^\d+$/.test(pathDb) ? pathDb : "") : pathDb;
  const user = type === "redis" ? "" : safeDecodeUri(url.username || "");
  const password = safeDecodeUri(url.password || "");
  const host = url.hostname || "127.0.0.1";
  const port = Number(url.port) || 0;
  const ssl = scheme === "rediss" || (type === "postgres" && /(?:^|[?&])sslmode=(require|verify-ca|verify-full)/i.test(url.search));
  return {
    name: type + (database ? "-" + database : ""),
    type, host, port, user, password, database,
    ssl: type === "redis" ? false : ssl,
    sslAllowUntrusted: false,
    schemas: [],
    hideBuiltinDatabases: type === "postgres",
    source,
  };
}

function parseJdbcUrl(raw, source) {
  const text = String(raw || "").trim();
  if (!/^jdbc:/i.test(text)) return parseDbUrl(text, source);
  const m = /^jdbc:(postgresql|mysql|mariadb|oracle|sqlserver)(?::[a-z]+)?:\s*(?:@?\/\/)?(.+)$/i.exec(text);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  const type = kind === "postgresql" ? "postgres" : kind === "oracle" ? "oracle" : kind === "sqlserver" ? "" : "mysql";
  if (!type) return null;
  const rest = m[2].split(/[?;]/)[0];
  if (type === "oracle") {
    const om = /^([^:/]+)(?::(\d+))?(?:[/:](.+))?$/.exec(rest.replace(/^\/+/, ""));
    if (!om) return null;
    return {
      name: "oracle", type: "oracle",
      host: om[1] || "127.0.0.1",
      port: Number(om[2]) || 1521,
      user: "", password: "",
      database: om[3] ? om[3].replace(/[/:]$/, "") : "",
      ssl: false, sslAllowUntrusted: false, schemas: [], hideBuiltinDatabases: false,
      source,
    };
  }
  const slash = rest.indexOf("/");
  const hostPort = slash >= 0 ? rest.slice(0, slash) : rest;
  const database = slash >= 0 ? safeDecodeUri(rest.slice(slash + 1)) : "";
  const hm = /^([^:]+)(?::(\d+))?/.exec(hostPort);
  return {
    name: type + (database ? "-" + database : ""),
    type,
    host: (hm && hm[1]) || "127.0.0.1",
    port: Number(hm && hm[2]) || 0,
    user: "", password: "", database,
    ssl: false, sslAllowUntrusted: false, schemas: [],
    hideBuiltinDatabases: type === "postgres",
    source,
  };
}

function typeFromPort(port) {
  if (port === 5432) return "postgres";
  if (port === 3306) return "mysql";
  if (port === 6379) return "redis";
  if (port === 1521) return "oracle";
  return "";
}

function typeFromHint(hint) {
  const h = String(hint || "").toLowerCase();
  if (/postgres|pgsql/.test(h)) return "postgres";
  if (/mysql|mariadb/.test(h)) return "mysql";
  if (/redis|valkey/.test(h)) return "redis";
  if (/oracle|ora/.test(h)) return "oracle";
  return "";
}

// ── .env style variables ─────────────────────────────────────────────────

const KINDS = ["POSTGRESQL", "POSTGRES", "MARIADB", "MYSQL", "ORACLE", "REDIS", "DATASOURCE", "DATABASE", "JDBC", "DB", "PG", "ORA"];
const FIELDS = [
  "SSL_ENABLED", "JDBC_URL", "URL", "URI", "DSN", "HOSTNAME", "HOST", "PORT",
  "USERNAME", "USER", "PASSWORD", "PASSWD", "PASS", "PWD", "NAME", "DATABASE", "DB", "SCHEMA", "SSL",
];

const KIND_TYPE = {
  POSTGRES: "postgres", POSTGRESQL: "postgres", PG: "postgres",
  MYSQL: "mysql", MARIADB: "mysql",
  ORACLE: "oracle", ORA: "oracle",
  REDIS: "redis",
};

const SUFFIX_RULES = new Map();
{
  let order = 0;
  for (const kind of KINDS) {
    for (const field of FIELDS) {
      const suffix = kind + "_" + field;
      if (!SUFFIX_RULES.has(suffix)) SUFFIX_RULES.set(suffix, { kind, field, order });
      order += 1;
    }
  }
}

async function mapLimit(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  if (list.length === 0) return results;
  let cursor = 0;
  const run = async () => {
    while (cursor < list.length) {
      const index = cursor++;
      results[index] = await worker(list[index], index);
    }
  };
  const workers = [];
  for (let i = 0; i < Math.min(limit, list.length); i += 1) workers.push(run());
  await Promise.all(workers);
  return results;
}

function envGroups(env) {
  const groups = new Map();
  for (const [rawKey, rawValue] of env) {
    const upper = rawKey.toUpperCase();
    const tokens = upper.split("_");
    let matched = null;
    // Match the same `[prefix_]KIND_FIELD` suffix as the old nested loop, by
    // token rather than checking every KIND x FIELD pair for every env key.
    // A tokenised key can match at most a couple of suffix lengths; the rule
    // order keeps the exact priority the KIND-major loop had.
    for (let fieldLen = 2; fieldLen >= 1; fieldLen -= 1) {
      if (tokens.length < fieldLen + 1) continue;
      const field = tokens.slice(tokens.length - fieldLen).join("_");
      const kind = tokens[tokens.length - fieldLen - 1];
      const rule = SUFFIX_RULES.get(kind + "_" + field);
      if (!rule) continue;
      const candidate = {
        kind: rule.kind,
        field: rule.field,
        order: rule.order,
        prefix: tokens.slice(0, tokens.length - fieldLen - 1).join("_"),
      };
      if (!matched || candidate.order < matched.order) matched = candidate;
    }
    if (!matched) continue;
    const gk = matched.kind + "\0" + matched.prefix;
    if (!groups.has(gk)) groups.set(gk, { kind: matched.kind, prefix: matched.prefix, values: {}, keys: {} });
    const group = groups.get(gk);
    group.values[matched.field] = rawValue;
    group.keys[matched.field] = rawKey;
  }
  for (const group of groups.values()) {
    for (const field of Object.keys(group.values)) {
      group.values[field] = interpolate(group.values[field], env);
    }
  }
  return [...groups.values()];
}

function candidateFromGroup(group, env, source) {
  const v = group.values;
  const urlRaw = v.URL || v.URI || v.DSN || v.JDBC_URL || "";
  const urlKey = group.keys.URL || group.keys.URI || group.keys.DSN || group.keys.JDBC_URL || "";
  const dbField = v.NAME || v.DATABASE || v.DB || "";
  if (urlRaw) {
    const cand = /^jdbc:/i.test(urlRaw) ? parseJdbcUrl(urlRaw, source) : parseDbUrl(urlRaw, source);
    if (cand) {
      cand.user = cand.user || v.USERNAME || v.USER || "";
      cand.password = cand.password || v.PASSWORD || v.PASSWD || v.PASS || v.PWD || "";
      if (!cand.database && dbField) cand.database = dbField;
      if (!cand.host && (v.HOSTNAME || v.HOST)) cand.host = v.HOSTNAME || v.HOST;
      if (!cand.port && v.PORT) cand.port = Number(v.PORT) || 0;
      if (truthy(v.SSL_ENABLED) || (v.SSL !== undefined && truthy(v.SSL))) cand.ssl = cand.type !== "redis";
      cand.source = source + " · " + urlKey;
      return cand;
    }
  }
  let type = KIND_TYPE[group.kind] || "";
  const port = Number(v.PORT) || 0;
  const host = v.HOSTNAME || v.HOST || "";
  if (!type) {
    const prefix = group.prefix ? group.prefix + "_" : "";
    const hint = env.get(prefix + group.kind + "_TYPE")
      || env.get(prefix + "DB_TYPE")
      || env.get(prefix + "DB_CONNECTION")
      || env.get("DB_CONNECTION")
      || env.get("DATABASE_TYPE")
      || env.get("DATABASE_DRIVER")
      || "";
    type = typeFromHint(hint) || typeFromPort(port);
    if (!type) type = "postgres";
  }
  if (!host && !dbField && !v.PORT && !v.USERNAME && !v.PASSWORD) return null;
  const hostKey = group.keys.HOST || group.keys.HOSTNAME || group.keys.PORT || group.keys.NAME || "";
  return {
    name: type + (type !== "redis" && dbField ? "-" + dbField : ""),
    type,
    host: host || "127.0.0.1",
    port: port || DEFAULT_PORTS[type] || 0,
    user: type === "redis" ? "" : (v.USERNAME || v.USER || ""),
    password: v.PASSWORD || v.PASSWD || v.PASS || v.PWD || "",
    database: dbField,
    ssl: type === "redis" ? false : truthy(v.SSL_ENABLED) || truthy(v.SSL || ""),
    sslAllowUntrusted: false,
    hideBuiltinDatabases: type === "postgres",
    source: source + (hostKey ? " · " + hostKey : ""),
  };
}

function fromEnvMap(env, source) {
  const out = [];
  const usedKeys = new Set();
  for (const group of envGroups(env)) {
    for (const key of Object.values(group.keys || {})) usedKeys.add(String(key).toUpperCase());
    const cand = candidateFromGroup(group, env, source);
    if (cand) out.push(cand);
  }
  for (const [key, raw] of env) {
    if (usedKeys.has(String(key).toUpperCase())) continue;
    if (!/(?:^|_)(?:URL|URI|DSN)$/i.test(key)) continue;
    const value = interpolate(raw, env);
    if (!/^(?:jdbc:|[a-z][a-z0-9+.-]*:\/\/)/i.test(value)) continue;
    const parsed = /^jdbc:/i.test(value) ? parseJdbcUrl(value, source + " · " + key) : parseDbUrl(value, source + " · " + key);
    if (parsed) out.push(parsed);
  }
  const pgHost = env.get("PGHOST") || "";
  if (pgHost) {
    const user = env.get("PGUSER") || "postgres";
    out.push({
      name: "postgres-" + (env.get("PGDATABASE") || user),
      type: "postgres", host: pgHost,
      port: Number(env.get("PGPORT")) || 5432,
      user, password: env.get("PGPASSWORD") || "",
      database: env.get("PGDATABASE") || user,
      ssl: /^require|verify/i.test(env.get("PGSSLMODE") || ""),
      sslAllowUntrusted: false, schemas: [], hideBuiltinDatabases: true,
      source: source + " · PGHOST",
    });
  }
  return out;
}

// ── YAML / properties subset ─────────────────────────────────────────────

function stripYamlComment(line) {
  let out = "";
  let quote = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (ch === quote && line[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) break;
    out += ch;
  }
  return out.replace(/\s+$/, "");
}

/** Flatten a YAML subset into dotted paths (nested maps and `---` docs). */
function parseYamlFlat(text) {
  const out = new Map();
  let stack = [];
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    if (/^\s*---/.test(rawLine)) { stack = []; continue; }
    const line = stripYamlComment(rawLine);
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (trimmed.startsWith("-")) continue;
    const m = /^([^:]+?)\s*:\s*(.*)$/.exec(trimmed);
    if (!m) continue;
    let key = m[1].trim();
    if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) key = key.slice(1, -1);
    const value = m[2].trim();
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const path = (stack.length ? stack.map((item) => item.key).join(".") + "." : "") + key;
    if (value === "") stack.push({ indent, key });
    else out.set(path, unquote(value));
  }
  return out;
}

function parseProperties(text) {
  const map = new Map();
  let pendingKey = "";
  let pendingValue = "";
  const flush = () => {
    if (pendingKey) map.set(pendingKey, pendingValue.trim());
    pendingKey = "";
    pendingValue = "";
  };
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("!")) { flush(); continue; }
    if (pendingKey && /\\$/.test(pendingValue)) {
      pendingValue = pendingValue.slice(0, -1) + line;
      continue;
    }
    flush();
    const sep = line.search(/[=:]/);
    if (sep <= 0) continue;
    pendingKey = line.slice(0, sep).trim();
    pendingValue = line.slice(sep + 1).trim();
  }
  flush();
  return map;
}

// ── Spring datasource / redis ────────────────────────────────────────────

function detectFromSpringMap(map, env, source) {
  const out = [];
  const keys = [...map.keys()];
  const get = (pattern) => {
    const key = keys.find((item) => pattern.test(item));
    if (!key) return "";
    return interpolate(String(map.get(key) == null ? "" : map.get(key)), env);
  };
  const dsUrl = get(/(?:^|\.)datasource\.(?:url|jdbc-url)$/i);
  if (dsUrl) {
    const parsed = /^jdbc:/i.test(dsUrl) ? parseJdbcUrl(dsUrl, source) : parseDbUrl(dsUrl, source);
    if (parsed) {
      parsed.user = parsed.user || get(/(?:^|\.)datasource\.(?:username|user)$/i);
      parsed.password = parsed.password || get(/(?:^|\.)datasource\.password$/i);
      parsed.name = parsed.type + (parsed.database ? "-" + parsed.database : "");
      out.push(parsed);
    }
  }
  const redisUrl = get(/^spring\.(?:data\.)?redis\.url$/i);
  if (redisUrl) {
    const parsed = parseDbUrl(redisUrl, source);
    if (parsed && parsed.type === "redis") {
      if (!parsed.password) parsed.password = get(/^spring\.(?:data\.)?redis\.password$/i);
      out.push(parsed);
    }
  } else {
    const host = get(/^spring\.(?:data\.)?redis\.host$/i);
    if (host) {
      const port = Number(get(/^spring\.(?:data\.)?redis\.port$/i)) || 6379;
      out.push({
        name: "redis", type: "redis", host, port, user: "",
        password: get(/^spring\.(?:data\.)?redis\.password$/i),
        database: get(/^spring\.(?:data\.)?redis\.database$/i),
        ssl: false, sslAllowUntrusted: false,
        schemas: [], hideBuiltinDatabases: false, source,
      });
    }
  }
  return out;
}

// ── Docker Compose ───────────────────────────────────────────────────────

function parseCompose(text, source, env) {
  const out = [];
  const lines = String(text || "").split(/\r?\n/);
  let inServices = false;
  let servicesIndent = 0;
  let service = null;
  let serviceIndent = 0;
  let block = "";
  let blockIndent = 0;
  const flush = () => {
    if (!service) return;
    const image = String(service.image || "").toLowerCase();
    const type = /postgres|postgresql|timescale/.test(image) ? "postgres"
      : /mysql|mariadb/.test(image) ? "mysql"
        : /redis|valkey/.test(image) ? "redis"
          : /oracle/.test(image) ? "oracle" : "";
    if (!type) { service = null; return; }
    const envMap = service.env || {};
    const ports = service.ports || [];
    let hostPort = 0;
    for (const p of ports) {
      const m = /(?:^|:)(\d{2,5})(?::\d{2,5})?(?:\/(?:tcp|udp))?$/.exec(String(p).trim());
      if (m) { hostPort = Number(m[1]); break; }
    }
    const first = (...keys) => {
      for (const key of keys) {
        const value = envMap[key];
        if (value !== undefined && value !== "") return interpolate(value, env);
      }
      return "";
    };
    if (type === "postgres") {
      const user = first("POSTGRES_USER") || "postgres";
      out.push({
        name: service.name, type, host: "127.0.0.1", port: hostPort || 5432,
        user, password: first("POSTGRES_PASSWORD"),
        database: first("POSTGRES_DB") || user,
        ssl: false, sslAllowUntrusted: false, schemas: [], hideBuiltinDatabases: true, source,
      });
    } else if (type === "mysql") {
      out.push({
        name: service.name, type, host: "127.0.0.1", port: hostPort || 3306,
        user: first("MYSQL_USER", "MARIADB_USER") || "root",
        password: first("MYSQL_PASSWORD", "MARIADB_PASSWORD", "MYSQL_ROOT_PASSWORD"),
        database: first("MYSQL_DATABASE", "MARIADB_DATABASE"),
        ssl: false, sslAllowUntrusted: false, schemas: [], hideBuiltinDatabases: false, source,
      });
    } else if (type === "redis") {
      out.push({
        name: service.name, type, host: "127.0.0.1", port: hostPort || 6379,
        user: "", password: first("REDIS_PASSWORD"), database: first("REDIS_DATABASE", "REDIS_DB"),
        ssl: false, sslAllowUntrusted: false, schemas: [], hideBuiltinDatabases: false, source,
      });
    } else if (type === "oracle") {
      out.push({
        name: service.name, type, host: "127.0.0.1", port: hostPort || 1521,
        user: first("APP_USER", "ORACLE_USER") || "system",
        password: first("APP_USER_PASSWORD", "ORACLE_PASSWORD", "ORACLE_PWD"),
        database: first("ORACLE_PDB", "ORACLE_DATABASE") || "ORCL",
        ssl: false, sslAllowUntrusted: false, schemas: [], hideBuiltinDatabases: false, source,
      });
    }
    service = null;
  };
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (!inServices) {
      if (/^services\s*:\s*$/.test(trimmed)) { inServices = true; servicesIndent = indent; }
      continue;
    }
    if (indent <= servicesIndent) {
      flush();
      inServices = false;
      if (/^services\s*:\s*$/.test(trimmed)) { inServices = true; servicesIndent = indent; }
      continue;
    }
    if (service && indent <= serviceIndent) flush();
    if (service === null) {
      const m = /^([A-Za-z0-9_.-]+)\s*:\s*$/.exec(trimmed);
      if (m && indent > servicesIndent) {
        service = { name: m[1], image: "", env: {}, ports: [] };
        serviceIndent = indent;
      }
      continue;
    }
    if (block && indent <= blockIndent) block = "";
    if (block) {
      if (block === "ports") {
        const m = /^-\s*(.+)$/.exec(trimmed);
        if (m) service.ports.push(unquote(m[1]));
      } else if (block === "environment") {
        const entry = trimmed.startsWith("-") ? trimmed.slice(1).trim() : trimmed;
        const sep = entry.includes("=") ? "=" : (entry.includes(":") ? ":" : "");
        if (sep) {
          const at = entry.indexOf(sep);
          const key = unquote(entry.slice(0, at));
          let value = unquote(entry.slice(at + 1)).replace(/\s+#.*$/, "").trim();
          if (value === "" && env.has(key)) value = env.get(key);
          service.env[key] = value;
        } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry) && env.has(entry)) {
          service.env[entry] = env.get(entry);
        }
      }
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1];
    const val = unquote(kv[2]);
    if (key === "image") { service.image = val; continue; }
    if (key === "ports") {
      const inline = val.replace(/^\[|\]$/g, "").trim();
      if (inline) inline.split(",").forEach((p) => service.ports.push(unquote(p)));
      else { block = "ports"; blockIndent = indent; }
      continue;
    }
    if (key === "environment") {
      if (val.startsWith("{")) {
        const body = val.replace(/^\{|\}$/g, "");
        for (const part of body.split(",")) {
          const eq = part.indexOf("=");
          if (eq > 0) service.env[unquote(part.slice(0, eq))] = unquote(part.slice(eq + 1));
        }
      } else if (val === "") {
        block = "environment";
        blockIndent = indent;
      }
    }
  }
  flush();
  return out;
}

// ── Rails / Django ───────────────────────────────────────────────────────

function parseRails(text, source, env) {
  const out = [];
  const lines = String(text || "").split(/\r?\n/);
  let cur = null;
  let curIndent = -1;
  const flush = () => {
    if (!cur) return;
    if (cur.url) {
      const url = interpolate(cur.url, env);
      const parsed = /^jdbc:/i.test(url) ? parseJdbcUrl(url, source + " · " + cur.env) : parseDbUrl(url, source + " · " + cur.env);
      if (parsed) {
        if (cur.username) parsed.user = cur.username;
        if (cur.password) parsed.password = cur.password;
        out.push(parsed);
      }
    } else if (cur.adapter) {
      const a = cur.adapter.toLowerCase();
      const type = /postgres|postgis/.test(a) ? "postgres" : /mysql|mariadb|trilogy/.test(a) ? "mysql" : /oracle/.test(a) ? "oracle" : "";
      if (type) {
        out.push({
          name: cur.env || (type + "-" + (cur.database || "db")),
          type, host: cur.host || "127.0.0.1", port: Number(cur.port) || 0,
          user: cur.username || (type === "postgres" ? "postgres" : "root"),
          password: cur.password || "", database: cur.database || "",
          ssl: false, sslAllowUntrusted: false, schemas: [],
          hideBuiltinDatabases: type === "postgres",
          source: source + (cur.env ? " · " + cur.env : ""),
        });
      }
    }
    cur = null;
  };
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (cur && indent <= curIndent) flush();
    if (!cur) {
      const hm = /^([A-Za-z0-9_-]+)\s*:\s*$/.exec(trimmed);
      if (hm && ["default", "production", "development", "test"].includes(hm[1])) {
        cur = { env: hm[1] };
        curIndent = indent;
      }
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1];
    const value = unquote(kv[2]);
    if (["url", "adapter", "host", "port", "username", "password", "database"].includes(key)) cur[key] = value;
  }
  flush();
  return out;
}

function parseDjango(text, source) {
  const out = [];
  const blockMatch = /DATABASES\s*=\s*\{([\s\S]*?)\n\}/.exec(text) || /DATABASES\s*=\s*\{([\s\S]*)/.exec(text);
  const region = blockMatch ? blockMatch[1] : text;
  const engine = /['"]ENGINE['"]\s*:\s*['"]([^'"]+)['"]/.exec(region);
  if (!engine) return out;
  const eng = engine[1];
  const type = /postgres/.test(eng) ? "postgres" : /mysql/.test(eng) ? "mysql" : /oracle/.test(eng) ? "oracle" : "";
  if (!type) return out;
  const field = (name) => {
    const m = new RegExp("['\"]" + name + "['\"]\\s*:\\s*['\"]([^'\"]*)['\"]").exec(region);
    return m ? m[1] : "";
  };
  const name = field("NAME");
  if (!name) return out;
  out.push({
    name, type, host: field("HOST") || "127.0.0.1", port: Number(field("PORT")) || 0,
    user: field("USER") || (type === "postgres" ? "postgres" : "root"),
    password: field("PASSWORD"), database: name,
    ssl: false, sslAllowUntrusted: false, schemas: [],
    hideBuiltinDatabases: type === "postgres", source,
  });
  return out;
}

// ── Generic config-extension scan ────────────────────────────────────────

async function detectFromGeneric(cwd, files, env, seenRel) {
  const selected = [];
  for (const rel of files) {
    if (selected.length >= MAX_GENERIC_FILES) break;
    if (seenRel.has(rel)) continue;
    if (/(?:^|\/)(?:package|package-lock|pnpm-lock|yarn|tsconfig|jsconfig|eslint|prettier|babel|webpack|vite|rollup)[^/]*\.(?:json|js|ts|mjs|cjs)?$/i.test(rel)) continue;
    if (/\.lock$|lock\.(?:json|ya?ml)$/i.test(rel)) continue;
    selected.push(rel);
  }
  const perFile = await mapLimit(selected, 8, async (rel) => {
    const out = [];
    const text = await readText(cwd, rel);
    if (text === null) return out;
    for (const rawLine of text.split(/\r?\n/)) {
      if (rawLine.length > 1200) continue;
      if (!/(?:jdbc:|postgres(?:ql)?:\/\/|mysql:\/\/|mariadb:\/\/|redis(?:s)?:\/\/|oracle:)/i.test(rawLine)) continue;
      const matches = rawLine.match(/(?:jdbc:[a-z]+:\s*[^\s"'`<>]+|(?:postgres(?:ql)?|mysql|mariadb|rediss?):\/\/[^\s"'`<>]+)/gi) || [];
      for (let token of matches) {
        token = token.replace(/[),;]+$/, "");
        const value = interpolate(token, env);
        const parsed = /^jdbc:/i.test(value) ? parseJdbcUrl(value, rel) : parseDbUrl(value, rel);
        if (parsed) out.push(parsed);
      }
    }
    return out;
  });
  const out = [];
  for (const part of perFile) out.push(...part);
  return out;
}

// ── Workspace walk ───────────────────────────────────────────────────────

async function collectWorkspaceFiles(cwd) {
  const envFiles = [];
  const springFiles = [];
  const composeFiles = [];
  const railsFiles = [];
  const djangoFiles = [];
  const genericCandidates = [];
  const seen = new Set();
  const queue = [{ dir: cwd, rel: "", depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < MAX_WALK_ENTRIES) {
    const { dir, rel, depth } = queue.shift();
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (++visited > MAX_WALK_ENTRIES) break;
      if (entry.isSymbolicLink()) continue;
      const childRel = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (depth >= MAX_WALK_DEPTH) continue;
        if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
        queue.push({ dir: join(dir, entry.name), rel: childRel, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      const name = entry.name;
      let classified = false;
      if (/^\.env(?:\..+)?$/i.test(name) && !/example|sample|template|dist/i.test(name)) {
        envFiles.push({ rel: childRel, name });
        seen.add(childRel);
        classified = true;
      } else if (/^(?:application|bootstrap)(?:[-.][A-Za-z0-9_.-]+)?\.(?:ya?ml|properties)$/i.test(name)) {
        springFiles.push({ rel: childRel, name });
        seen.add(childRel);
        classified = true;
      } else if (/^(?:docker-)?compose(?:\.[A-Za-z0-9_-]+)?\.ya?ml$/i.test(name)) {
        composeFiles.push({ rel: childRel, name });
        seen.add(childRel);
        classified = true;
      } else if (/^database\.ya?ml$/i.test(name) && (rel === "" || /(?:^|\/)config$/i.test(rel))) {
        railsFiles.push({ rel: childRel, name });
        seen.add(childRel);
        classified = true;
      } else if (name === "settings.py") {
        djangoFiles.push({ rel: childRel, name });
        seen.add(childRel);
        classified = true;
      }
      if (!classified) {
        const ext = name.toLowerCase().split(".").pop();
        if (["yml", "yaml", "properties", "conf", "cfg", "ini", "toml", "env"].includes(ext)
          || (ext === "json" && /(?:database|datasource|db|config)/i.test(name))) {
          genericCandidates.push(childRel);
        }
      }
    }
  }
  return { envFiles, springFiles, composeFiles, railsFiles, djangoFiles, genericCandidates, seen };
}

function envFileRank(name) {
  const lower = name.toLowerCase();
  if (lower === ".env") return 0;
  if (lower === ".env.local") return 1;
  if (lower === ".env.production" || lower === ".env.prod") return 2;
  if (lower === ".env.development" || lower === ".env.dev") return 3;
  return 4;
}

function bySlug(name, type) {
  const base = String(name || "").trim().replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "");
  return base || type;
}

function finalizeCandidate(raw, seenNames) {
  if (!raw || !raw.type) return null;
  const type = raw.type;
  const defaultPort = DEFAULT_PORTS[type] || 0;
  const user = type === "redis" ? "" : String(raw.user || "").trim();
  // The database user is the most recognizable default label; fall back to
  // the source-specific name when no user was detected (e.g. Redis).
  const candidate = {
    name: bySlug(user || raw.name, type),
    type,
    host: String(raw.host || "127.0.0.1").trim() || "127.0.0.1",
    port: Number(raw.port) || defaultPort,
    user,
    password: String(raw.password || ""),
    database: String(raw.database || "").trim(),
    ssl: type === "redis" ? false : raw.ssl === true,
    sslAllowUntrusted: false,
    schemas: [],
    hideBuiltinDatabases: type === "postgres",
    source: String(raw.source || ""),
  };
  if (type === "oracle" && candidate.database === "") candidate.database = "ORCL";
  const base = candidate.name;
  let name = base;
  let n = 2;
  while (seenNames.has(name.toLowerCase())) {
    name = base + "-" + n;
    n += 1;
  }
  candidate.name = name;
  seenNames.add(name.toLowerCase());
  return candidate;
}

/** Detect connection candidates by walking the workspace project files. */
export async function detectWorkspaceConnections(cwd) {
  if (typeof cwd !== "string" || cwd === "") return [];
  const files = await collectWorkspaceFiles(cwd);

  files.envFiles.sort((a, b) => {
    const da = a.rel.split("/").length;
    const db = b.rel.split("/").length;
    if (da !== db) return da - db;
    return envFileRank(a.name) - envFileRank(b.name) || a.rel.localeCompare(b.rel);
  });

  const globalEnv = new Map();
  const parsedEnvFiles = [];
  const envFileMaps = await mapLimit(files.envFiles, 8, async (file) => {
    const text = await readText(cwd, file.rel);
    if (text === null) return null;
    const map = parseEnvText(text);
    for (const [key, value] of map) map.set(key, interpolate(value, map));
    return { rel: file.rel, map };
  });
  for (const entry of envFileMaps) {
    if (entry === null) continue;
    parsedEnvFiles.push(entry);
    for (const [key, value] of entry.map) if (!globalEnv.has(key)) globalEnv.set(key, value);
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && value !== "" && DETECT_PROCESS_ENV_RE.test(key) && !globalEnv.has(key)) {
      globalEnv.set(key, value);
    }
  }

  const raw = [];
  for (const file of parsedEnvFiles) raw.push(...fromEnvMap(file.map, file.rel));

  const springParts = await mapLimit(files.springFiles, 8, async (file) => {
    const text = await readText(cwd, file.rel);
    if (text === null) return [];
    const map = file.name.endsWith(".properties") ? parseProperties(text) : parseYamlFlat(text);
    return detectFromSpringMap(map, globalEnv, file.rel);
  });
  for (const part of springParts) raw.push(...part);

  const composeParts = await mapLimit(files.composeFiles, 8, async (file) => {
    const text = await readText(cwd, file.rel);
    return text === null ? [] : parseCompose(text, file.rel, globalEnv);
  });
  for (const part of composeParts) raw.push(...part);

  const railsParts = await mapLimit(files.railsFiles, 8, async (file) => {
    const text = await readText(cwd, file.rel);
    return text === null ? [] : parseRails(text, file.rel, globalEnv);
  });
  for (const part of railsParts) raw.push(...part);

  const djangoParts = await mapLimit(files.djangoFiles, 8, async (file) => {
    const text = await readText(cwd, file.rel);
    return text === null ? [] : parseDjango(text, file.rel);
  });
  for (const part of djangoParts) raw.push(...part);

  raw.push(...await detectFromGeneric(cwd, files.genericCandidates, globalEnv, files.seen));

  const seenNames = new Set();
  const dedup = new Set();
  const out = [];
  for (const item of raw) {
    if (!item) continue;
    const key = [item.type, item.host || "127.0.0.1", Number(item.port) || 0, item.user || "", item.database || ""].join("|").toLowerCase();
    if (dedup.has(key)) continue;
    dedup.add(key);
    const candidate = finalizeCandidate(item, seenNames);
    if (!candidate) continue;
    out.push(candidate);
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

export const _internals = {
  parseEnvText,
  parseDbUrl,
  parseJdbcUrl,
  parseCompose,
  parseYamlFlat,
  parseProperties,
  detectFromSpringMap,
  interpolate,
  envGroups,
};

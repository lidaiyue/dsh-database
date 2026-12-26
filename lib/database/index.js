import { dirname, join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { openSqlFile } from "./sqlfile.js";
import { FsError } from "../files.js";
import { connectionFence, json, parseJson as parseJsonBody } from "../http.js";
import { applyTrustDecision, fetchSiteAllowed, hostIsLoopback, isLivePeer, originIsLoopback, remoteAddressAllowed } from "../request-trust.js";
import { startIdleReaper, closeAllLive, dropLivePrefix, safeMessage } from "./live.js";
import {
  CONFIG_REL,
  DB_DIR,
  publicConnection,
  readConfigRaw,
  saveWorkspaceConfig,
  sanitizeConnection,
  readUserSettings,
  saveUserSettings,
  inspectOracleClientDir,
  detectOracleInstantClientDir,
  resolveOracleInstantClient,
  workspaceTag,
  listSqlFiles,
  writeSqlFileText,
  renameSqlFile,
  deleteSqlFile,
  findWorkspaceConnection,
} from "./config.js";
import { detectWorkspaceConnections } from "./detect.js";
import { oracleClientState } from "./engines/oracle.js";
import {
  listSchemas,
  childrenOf,
  describeTable,
  previewTable,
  updateRows,
  readCell,
  runQuery,
  runScript,
  inspectKey,
  deleteKey,
  testConn,
  completionSchema,
  exportSql,
  importSql,
} from "./db.js";

const PREFIX = "/plugins/dsh-database";
const PREFIXES = [PREFIX];
const VENDOR_DIR = join(dirname(fileURLToPath(import.meta.url)), "vendor");
const VENDOR_ROUTE = "/vendor/codemirror.js";
const MAX_BODY = 1 * 1024 * 1024;
const MAX_BODY_LARGE = 16 * 1024 * 1024;
const LARGE_BODY_ROUTES = new Set(["/import", "/sqlfile/save"]);

// Error codes that are client mistakes rather than driver failures.
const STATUS_BY_CODE = {
  "cwd-required": 400,
  "bad-path": 400,
  "bad-connection": 400,
  "bad-config": 400,
  "bad-text": 400,
  "bad-name": 400,
  "bad-db": 400,
  "name-required": 400,
  "table-required": 400,
  "column-required": 400,
  "cell-unavailable": 400,
  "no-primary-key": 400,
  "not-sql": 400,
  "not-redis": 400,
  "redis-not-table": 400,
  "empty-command": 400,
  "empty-sql": 400,
  "empty-key": 400,
  "nothing-to-export": 400,
  "invalid-config": 400,
  "invalid-json": 400,
  "invalid-identifier": 400,
  "invalid-zset-score": 400,
  "invalid-oracle-host": 400,
  "invalid-oracle-service": 400,
  "invalid-oracle-client": 400,
  "offset-too-large": 400,
  "unsupported-type": 400,
  "command-not-allowed": 403,
  "cwd-not-workspace": 403,
  "outside": 403,
  "secret-path": 403,
  "request-not-trusted": 403,
  "not-found": 404,
  "connection-not-found": 404,
  "not-a-file": 422,
  "not-a-directory": 422,
  "duplicate-connection": 409,
  "exists": 409,
  "too-many-connections": 422,
  "too-large": 413,
  "too-many-statements": 413,
  "import-too-large": 413,
  "import-too-many-statements": 413,
};

function errorCode(error) {
  const text = error && error.message ? String(error.message) : String(error);
  if (STATUS_BY_CODE[text]) return { code: text, status: STATUS_BY_CODE[text] };
  if (text.startsWith("missing-primary-key-value:")) return { code: text, status: 400 };
  return null;
}

async function parseJson(ctx, req, res, limit = MAX_BODY, peer) {
  return parseJsonBody(req, res, {
    limit,
    fence: (r, w) => applyTrustDecision(r, w, ctx, json, peer),
  });
}

async function cwdAllowed(ctx, gate, cwd, res) {
  const verdict = gate === undefined ? { ok: true } : await gate.check(cwd);
  if (!verdict.ok) {
    json(res, verdict.error === "cwd-required" ? 400 : 403, { error: verdict.error });
    return false;
  }
  return true;
}

function bodyCwd(body) {
  return typeof body.cwd === "string" ? body.cwd : "";
}

// ── short-lived server-side store for /config/detect passwords ─────────────
// Detected plaintext passwords stay on the host and are handed to the browser
// only as opaque tokens (`passwordToken`). A token resolves back to its secret
// only within the same workspace and only when the connection destination
// (type/host/port/TLS) has not been redirected.

const DETECT_SECRET_TTL_MS = 15 * 60 * 1000;
const DETECT_SECRET_MAX = 256;
const DETECT_DEFAULT_PORTS = { postgres: 5432, mysql: 3306, oracle: 1521, redis: 6379 };
const detectedSecrets = new Map();

function pruneDetectedSecrets(now = Date.now()) {
  for (const [token, entry] of detectedSecrets) {
    if (entry.expiresAt <= now) detectedSecrets.delete(token);
  }
  while (detectedSecrets.size >= DETECT_SECRET_MAX) {
    const oldest = detectedSecrets.keys().next().value;
    if (oldest === undefined) break;
    detectedSecrets.delete(oldest);
  }
}

function normalizedDestination(raw) {
  const type = typeof raw?.type === "string" ? raw.type.trim().toLowerCase() : "";
  const rawHost = typeof raw?.host === "string" && raw.host.trim() ? raw.host.trim() : "127.0.0.1";
  const host = type === "oracle" && rawHost.includes("@")
    ? rawHost.slice(rawHost.lastIndexOf("@") + 1).trim() || "127.0.0.1"
    : rawHost;
  const portRaw = Math.trunc(Number(raw?.port));
  const port = Number.isFinite(portRaw) && portRaw > 0 && portRaw <= 65535
    ? portRaw
    : (DETECT_DEFAULT_PORTS[type] || 0);
  const ssl = raw?.ssl === true;
  const sslAllowUntrusted = ssl && raw?.sslAllowUntrusted === true;
  return { type, host, port, ssl, sslAllowUntrusted };
}

function stashDetectedSecret(cwdTag, row) {
  const password = typeof row?.password === "string" ? row.password : "";
  if (password === "") return "";
  const now = Date.now();
  pruneDetectedSecrets(now);
  const token = randomBytes(16).toString("hex");
  const dest = normalizedDestination(row);
  detectedSecrets.set(token, {
    cwdTag,
    ...dest,
    password,
    expiresAt: now + DETECT_SECRET_TTL_MS,
  });
  return token;
}

function resolveDetectedPassword(cwdTag, raw, consumedTokens) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  if (typeof raw.password === "string" && raw.password !== "") return raw;
  const token = typeof raw.passwordToken === "string" ? raw.passwordToken.trim() : "";
  if (token === "") return raw;
  const entry = detectedSecrets.get(token);
  if (!entry) return raw;
  if (entry.expiresAt <= Date.now()) {
    detectedSecrets.delete(token);
    return raw;
  }
  if (entry.cwdTag !== cwdTag) return raw;
  const dest = normalizedDestination(raw);
  const sameDestination = entry.type === dest.type
    && entry.host === dest.host
    && entry.port === dest.port
    && !(entry.ssl === true && !dest.ssl)
    && !(entry.ssl === true && entry.sslAllowUntrusted !== true && dest.sslAllowUntrusted);
  if (!sameDestination) return raw;
  if (Array.isArray(consumedTokens)) consumedTokens.push(token);
  return { ...raw, password: entry.password };
}

// ── draft connections (test / schema picker before config exists) ─────────

async function resolveDraft(cwd, raw) {
  const tag = cwd ? await workspaceTagOf(cwd) : "draft";
  const resolvedRaw = resolveDetectedPassword(tag, raw);
  let previous;
  try {
    const parsed = await readConfigRaw(cwd);
    const wanted = typeof resolvedRaw.name === "string" ? resolvedRaw.name.trim() : "";
    previous = parsed.connections.find((item) => item.name === wanted);
  } catch {}
  const row = sanitizeConnection(resolvedRaw, previous);
  const instantClient = row.type === "oracle"
    ? (await resolveOracleInstantClient(cwd, row)).dir
    : "";
  const id = row.name;
  const fp = createHash("sha256")
    .update(JSON.stringify([
      row.type,
      row.host,
      row.port,
      row.user,
      row.password || "",
      row.ssl === true,
      row.sslAllowUntrusted === true,
    ]))
    .digest("hex")
    .slice(0, 16);
  return {
    ...row,
    password: row.password || "",
    ...(instantClient ? { instantClient } : {}),
    id,
    liveId: tag + ":draft:" + id + ":" + fp,
  };
}

// ── vendor + sqlfile (unchanged trust model) ──────────────────────────────

let vendorCache = null;

function sendVendor(req, res) {
  const etag = vendorCache.etag;
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache", "Vary": "Accept-Encoding" });
    res.end();
    return;
  }
  const gzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
  const body = gzip ? vendorCache.gz : vendorCache.body;
  res.writeHead(200, {
    "Content-Type": "text/javascript; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-cache",
    "Vary": "Accept-Encoding",
    ETag: etag,
    ...(gzip ? { "Content-Encoding": "gzip" } : {}),
  });
  res.end(body);
}

async function loadVendor() {
  try {
    const body = await readFile(join(VENDOR_DIR, "codemirror.js"));
    vendorCache = {
      body,
      gz: gzipSync(body),
      etag: '"' + createHash("sha1").update(body).digest("hex").slice(0, 16) + '"',
    };
    return true;
  } catch {
    vendorCache = null;
    return false;
  }
}

const SQLFILE_ROUTE = "/sqlfile";

async function serveSqlFile(ctx, req, res, gate, peer) {
  const body = await parseJson(ctx, req, res, MAX_BODY, peer);
  if (body === null) return;
  const rel = typeof body.rel === "string" ? body.rel : "";
  const cwd = typeof body.cwd === "string" ? body.cwd : "";
  if (!(await cwdAllowed(ctx, gate, cwd, res))) return;
  try {
    const file = await openSqlFile(cwd, rel);
    json(res, 200, { ok: true, ...file });
  } catch (error) {
    const code = error instanceof FsError ? error.code : (error && error.code ? String(error.code) : "failed");
    const status = code === "not-found" ? 404 : code === "bad-path" || code === "cwd-required" ? 400 : code === "secret-path" || code === "outside" ? 403 : 422;
    json(res, status, { ok: false, error: code });
  }
}

function vendorRequestTrusted(req) {
  const headers = (req && req.headers) || {};
  const host = headers.host || headers.Host;
  const origin = headers.origin || headers.Origin;
  const fetchSite = headers["sec-fetch-site"] || headers["Sec-Fetch-Site"];
  if (!hostIsLoopback(host) || !remoteAddressAllowed(req) || !fetchSiteAllowed(fetchSite)) return false;
  if (origin !== undefined && String(origin).trim() !== "") return originIsLoopback(origin, host);
  const site = String(fetchSite ?? "").trim().toLowerCase();
  return site !== "";
}

// ── workspace config + connection lookup ─────────────────────────────────

async function workspaceTagOf(cwd) {
  try { return workspaceTag(await realpath(cwd)); } catch { return workspaceTag(cwd); }
}

async function withConn(ctx, body, gate, res, allowDraft = false) {
  const cwd = bodyCwd(body);
  if (!(await cwdAllowed(ctx, gate, cwd, res))) return { denied: true };
  if (allowDraft && body.draft && typeof body.draft === "object") {
    return { conn: await resolveDraft(cwd, body.draft) };
  }
  const name = typeof body.id === "string" ? body.id : (typeof body.name === "string" ? body.name : "");
  let conn;
  try {
    conn = await findWorkspaceConnection(cwd, name);
  } catch (error) {
    if (error && error.message === "invalid-config") {
      json(res, 400, { error: "invalid-config" });
      return { denied: true };
    }
    throw error;
  }
  if (!conn) {
    json(res, 404, { error: "connection-not-found" });
    return { denied: true };
  }
  return { conn };
}

async function settingsPayload(settings) {
  const effective = await resolveOracleInstantClient("", null, { settings });
  const inspected = effective.dir ? await inspectOracleClientDir(effective.dir) : { dir: "", exists: false, hasLib: false, libName: "" };
  const detectedDir = await detectOracleInstantClientDir();
  const state = oracleClientState();
  return {
    oracleInstantClient: settings.oracleInstantClient || "",
    effectiveDir: effective.dir,
    source: effective.source,
    exists: inspected.exists,
    hasLib: inspected.hasLib,
    libName: inspected.libName,
    detectedDir,
    oracleMode: state.mode,
    oracleInitializedDir: state.libDir,
  };
}

async function dispatch(ctx, req, res, gate, peer) {
  let route;
  try {
    route = routeOf(req);
  } catch {
    json(res, 400, { error: "bad-request" });
    return;
  }
  try {
    if (route === VENDOR_ROUTE) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        json(res, 405, { error: "method not allowed" });
        return;
      }
      if (!isLivePeer(peer)) {
        const fenced = connectionFence(ctx, req);
        if (fenced === false || (fenced === undefined && !vendorRequestTrusted(req))) {
          json(res, 403, { error: "request-not-trusted" });
          return;
        }
        if (fenced === true && !fetchSiteAllowed(req.headers && req.headers["sec-fetch-site"])) {
          json(res, 403, { error: "request-not-trusted" });
          return;
        }
      }
      if (!vendorCache) await loadVendor();
      if (vendorCache) { sendVendor(req, res); return; }
      json(res, 404, { error: "not-found" });
      return;
    }
    if (route === SQLFILE_ROUTE) {
      await serveSqlFile(ctx, req, res, gate, peer);
      return;
    }
    const bodyLimit = LARGE_BODY_ROUTES.has(route) ? MAX_BODY_LARGE : MAX_BODY;
    const body = await parseJson(ctx, req, res, bodyLimit, peer);
    if (body === null) return;

    // Machine-local plugin settings (not stored in workspace repos).
    if (route === "/settings") {
      const settings = await readUserSettings();
      json(res, 200, await settingsPayload(settings));
      return;
    }
    if (route === "/settings/save") {
      const previous = await readUserSettings();
      const rawDir = typeof body.oracleInstantClient === "string"
        ? body.oracleInstantClient
        : previous.oracleInstantClient;
      if (typeof body.oracleInstantClient === "string" && body.oracleInstantClient.trim() !== "") {
        if (/[\0\r\n]/.test(body.oracleInstantClient)) {
          json(res, 400, { error: "bad-path" });
          return;
        }
        const inspected = await inspectOracleClientDir(body.oracleInstantClient);
        if (!inspected.dir) {
          json(res, 400, { error: "bad-path" });
          return;
        }
        if (!inspected.exists || !inspected.hasLib) {
          json(res, 400, { error: "invalid-oracle-client" });
          return;
        }
      }
      const next = await saveUserSettings({
        oracleInstantClient: rawDir,
      });
      const payload = await settingsPayload(next);
      const state = oracleClientState();
      const restartRequired = state.initialized && (
        (state.mode === "thin" && payload.effectiveDir !== "")
        || (state.mode === "thick" && state.libDir !== payload.effectiveDir)
      );
      json(res, 200, { ok: true, ...payload, restartRequired });
      return;
    }

    // Workspace config / detection / initialization.
    if (route === "/config") {
      const cwd = bodyCwd(body);
      if (!(await cwdAllowed(ctx, gate, cwd, res))) return;
      let parsed;
      try {
        parsed = await readConfigRaw(cwd);
      } catch (error) {
        const code = error && error.message ? error.message : "invalid-config";
        json(res, 200, { exists: true, configPath: CONFIG_REL, connections: [], error: code });
        return;
      }
      if (parsed.exists) {
        json(res, 200, {
          exists: true,
          configPath: parsed.rel || CONFIG_REL,
          connections: parsed.connections.map(publicConnection),
          needsInit: false,
        });
        return;
      }
      json(res, 200, {
        exists: false,
        configPath: CONFIG_REL,
        connections: [],
        needsInit: true,
      });
      return;
    }
    if (route === "/config/detect") {
      const cwd = bodyCwd(body);
      if (!(await cwdAllowed(ctx, gate, cwd, res))) return;
      const cwdTag = await workspaceTagOf(cwd);
      const rawDetected = await detectWorkspaceConnections(cwd);
      const detected = rawDetected.map((item) => {
        const { password, ...rest } = item;
        const passwordToken = stashDetectedSecret(cwdTag, item);
        return {
          ...rest,
          hasPassword: passwordToken !== "",
          ...(passwordToken ? { passwordToken } : {}),
        };
      });
      json(res, 200, { detected });
      return;
    }
    if (route === "/config/save") {
      const cwd = bodyCwd(body);
      if (!(await cwdAllowed(ctx, gate, cwd, res))) return;
      const cwdTag = await workspaceTagOf(cwd);
      const consumedTokens = [];
      const rows = await saveWorkspaceConfig(cwd, () => {
        consumedTokens.length = 0;
        return Array.isArray(body.connections)
          ? body.connections.map((item) => resolveDetectedPassword(cwdTag, item, consumedTokens))
          : body.connections;
      });
      for (const token of consumedTokens) detectedSecrets.delete(token);
      await dropLivePrefix(cwdTag + ":");
      let defaultSql = null;
      if (rows.length > 0 && (await listSqlFiles(cwd)).length === 0) {
        const target = rows.find((row) => row.type !== "redis") || rows[0];
        const header = target.type !== "redis" ? "-- @connection: " + target.name + "\n\n" : "";
        try {
          await writeSqlFileText(cwd, "db/query.sql", header, true);
          defaultSql = "db/query.sql";
        } catch {}
      }
      json(res, 200, {
        ok: true,
        configPath: CONFIG_REL,
        connections: rows.map(publicConnection),
        defaultSql,
      });
      return;
    }

    // db/*.sql files backing the tabs.
    if (route === "/sqlfiles") {
      const cwd = bodyCwd(body);
      if (!(await cwdAllowed(ctx, gate, cwd, res))) return;
      json(res, 200, { dir: DB_DIR, files: await listSqlFiles(cwd) });
      return;
    }
    if (route === "/sqlfile/save") {
      const cwd = bodyCwd(body);
      if (!(await cwdAllowed(ctx, gate, cwd, res))) return;
      const rel = typeof body.rel === "string" ? body.rel : "";
      const text = typeof body.text === "string" ? body.text : "";
      const result = await writeSqlFileText(cwd, rel, text, body.create === true);
      json(res, 200, { ok: true, ...result });
      return;
    }
    if (route === "/sqlfile/rename") {
      const cwd = bodyCwd(body);
      if (!(await cwdAllowed(ctx, gate, cwd, res))) return;
      if (typeof body.rel !== "string" || typeof body.to !== "string") {
        json(res, 400, { error: "bad-path" });
        return;
      }
      json(res, 200, { ok: true, ...(await renameSqlFile(cwd, body.rel, body.to)) });
      return;
    }
    if (route === "/sqlfile/delete") {
      const cwd = bodyCwd(body);
      if (!(await cwdAllowed(ctx, gate, cwd, res))) return;
      if (typeof body.rel !== "string") {
        json(res, 400, { error: "bad-path" });
        return;
      }
      json(res, 200, await deleteSqlFile(cwd, body.rel));
      return;
    }

    // Everything below operates on one workspace connection.
    const needsDraft = route === "/test" || route === "/schemas";
    const resolved = await withConn(ctx, body, gate, res, needsDraft);
    if (resolved.denied) return;
    const conn = resolved.conn;

    if (route === "/test") {
      json(res, 200, await testConn(conn));
      return;
    }
    if (route === "/schemas") {
      json(res, 200, await listSchemas(conn));
      return;
    }
    if (route === "/children") {
      json(res, 200, { items: await childrenOf(conn, body.path || { kind: "root" }) });
      return;
    }
    if (route === "/preview") {
      json(res, 200, await previewTable(conn, body));
      return;
    }
    if (route === "/columns") {
      json(res, 200, await describeTable(conn, body));
      return;
    }
    if (route === "/completion") {
      json(res, 200, await completionSchema(conn, body));
      return;
    }
    if (route === "/update") {
      json(res, 200, await updateRows(conn, body));
      return;
    }
    if (route === "/cell") {
      json(res, 200, await readCell(conn, body));
      return;
    }
    if (route === "/query") {
      json(res, 200, await runQuery(conn, body));
      return;
    }
    if (route === "/script") {
      const controller = new AbortController();
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      if (typeof res.on === "function") res.on("close", onClose);
      try {
        json(res, 200, await runScript(conn, body, { signal: controller.signal }));
      } finally {
        if (typeof res.off === "function") res.off("close", onClose);
      }
      return;
    }
    if (route === "/key") {
      json(res, 200, await inspectKey(conn, body));
      return;
    }
    if (route === "/key/delete") {
      json(res, 200, await deleteKey(conn, body));
      return;
    }
    if (route === "/export") {
      json(res, 200, await exportSql(conn, body));
      return;
    }
    if (route === "/import") {
      json(res, 200, await importSql(conn, body));
      return;
    }
    json(res, 404, { error: "not-found" });
  } catch (error) {
    const mapped = errorCode(error);
    if (mapped) {
      json(res, mapped.status, { error: mapped.code });
      return;
    }
    json(res, 500, { error: safeMessage(error) });
  }
}

function prefixOf(pathname) {
  const path = String(pathname || "");
  for (const prefix of PREFIXES) {
    if (path === prefix || path.startsWith(prefix + "/")) return prefix;
  }
  return null;
}

function routeOf(req) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const prefix = prefixOf(url.pathname) || PREFIX;
  return url.pathname.slice(prefix.length).replace(/\/+$/, "") || "/";
}

function apply(ctx, gate) {
  ctx.inject(["webServer"], (webCtx) => {
    webCtx.effect(() => {
      const handler = (req, res, peer) => dispatch(ctx, req, res, gate, peer);
      const dispose = PREFIXES.map((path) => webCtx.webServer.register({
        kind: "prefix",
        path,
        handler,
      }));
      const reaper = startIdleReaper();
      return () => {
        for (const drop of dispose) {
          try { drop(); } catch {}
        }
        try { clearInterval(reaper); } catch {}
        detectedSecrets.clear();
        closeAllLive();
      };
    }, "dsh-database: database routes");
  });
}

export {
  apply,
  PREFIX,
  PREFIXES,
  CONFIG_REL,
  prefixOf,
  routeOf,
  resolveDraft,
  vendorRequestTrusted,
};

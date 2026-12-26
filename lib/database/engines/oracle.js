import {
  MAX_ROWS,
  EXPORT_BYTES_MAX,
  MAX_CHILDREN,
  MAX_COMPLETION_ROWS,
  ORACLE_FETCH_MIN,
  quoteIdent,
  firstCell,
  resultOf,
  writeMeta,
  closeLobs,
  capRawRows,
  materializeLobs,
  materializeLobsRaw,
  materializeCell,
  schemaFilterOf,
  schemaAllowed,
  catalogueComment,
  oracleVersionLabel,
  oracleMissingName,
} from "../sql.js";
import { CONNECT_MS, QUERY_MS, forgetLive, liveEpoch, loadModule, liveKey, onLiveDrop, peekLive, rememberLive, touchLive, safeMessage } from "../live.js";

export const type = "oracle";

// node-oracledb takes `connectTimeout` in seconds while every other driver here
// takes milliseconds, so the shared constant cannot be passed through directly.
// Derived from CONNECT_MS rather than written as a second literal, so the two
// cannot drift apart.
const CONNECT_SECONDS = Math.max(1, Math.round(CONNECT_MS / 1000));

const oracleDefaultSchema = new Map();
onLiveDrop((event) => {
  if (!event) return;
  if (event.kind === "all") {
    oracleDefaultSchema.clear();
    return;
  }
  if (event.kind === "conn") {
    const prefix = String(event.connId || "") + "::";
    for (const [k, v] of [...oracleDefaultSchema]) {
      if (k.startsWith(prefix) || String(v).startsWith(prefix)) oracleDefaultSchema.delete(k);
    }
    return;
  }
  if (event.kind === "prefix") {
    const prefix = String(event.prefix || "");
    if (!prefix) return;
    for (const [k, v] of [...oracleDefaultSchema]) {
      if (k.startsWith(prefix) || String(v).startsWith(prefix)) oracleDefaultSchema.delete(k);
    }
    return;
  }
  if (event.kind === "key") {
    for (const [k, v] of [...oracleDefaultSchema]) {
      if (k === event.key || v === event.key) oracleDefaultSchema.delete(k);
    }
  }
});

export function _oracleDefaultSchemaSize() {
  return oracleDefaultSchema.size;
}

export function _rememberOracleDefaultSchema(aliasKey, canonicalKey) {
  oracleDefaultSchema.set(aliasKey, canonicalKey);
}
// node-oracledb initializes one process-wide client: calling initOracleClient()
// a second time with different options throws NJS-090. Different workspaces can
// point at different Instant Client directories (or none), so keep one init
// state for the process and reuse it instead of re-initializing.
let oracleInit = null;
let oracleInitWarned = false;
let oracleMode = "none"; // "none" | "thin" | "thick"
let oracleInitializedDir = "";

export function oracleClientState() {
  return {
    initialized: oracleMode !== "none",
    mode: oracleMode,
    libDir: oracleInitializedDir,
  };
}
const ORACLE_FATAL_RE = /\b(?:ORA-03113|ORA-03114|ORA-03135|ORA-12570|ORA-12571|DPI-1010|DPI-1080|NJS-500|NJS-521)\b/;
const ORACLE_UNSAFE_TNS = /[()\/?=\r\n\0\s]/;

function assertSafeTnsPart(value, label) {
  if (ORACLE_UNSAFE_TNS.test(value)) {
    throw new Error("invalid-oracle-" + label);
  }
}

// A hostname can never contain '@'. The Host field is often filled by pasting
// a SQL*Plus connect identifier (`user/pass@host` or just `@host`); keep only
// the part after the last '@' so the Easy Connect string stays well-formed.
export function normalizeOracleHost(value) {
  const raw = String(value == null ? "" : value).trim();
  return raw.includes("@") ? raw.slice(raw.lastIndexOf("@") + 1).trim() : raw;
}

function oracleConnectOptions(conn, service) {
  const host = normalizeOracleHost(conn.host) || "127.0.0.1";
  const port = Number(conn.port) || 1521;
  assertSafeTnsPart(host, "host");
  assertSafeTnsPart(service, "service");
  const ssl = conn.ssl === true;
  const proto = ssl ? "TCPS" : "TCP";
  const ezPrefix = ssl ? "tcps://" : "";
  const ezConnect = ezPrefix + host + ":" + port + "/" + service;
  const sidDescriptor = "(DESCRIPTION=(ADDRESS=(PROTOCOL=" + proto + ")(HOST=" + host
    + ")(PORT=" + port + "))(CONNECT_DATA=(SID=" + service + ")))";
  const base = {
    user: conn.user || undefined,
    password: conn.password || undefined,
    connectTimeout: CONNECT_SECONDS,
    ...(ssl && conn.sslAllowUntrusted === true ? { sslServerDNMatch: false } : {}),
  };
  return { ezConnect, sidDescriptor, base };
}

function oracleClientDir(conn) {
  const raw = conn && conn.instantClient;
  return typeof raw === "string" ? raw.trim() : "";
}

function oracleErrorMessage(error, libDir, serverVersion) {
  const code = (error && error.code) || "";
  const text = (error && error.message) ? String(error.message) : String(error);
  if (code === "ORA-00933" || /ORA-00933/.test(text)) {
    const old = (Number(serverVersion) || 0) > 0 && (Number(serverVersion) || 0) < ORACLE_FETCH_MIN;
    return "该 Oracle 服务端" + (old ? "（" + oracleVersionLabel(serverVersion) + "）" : "")
      + "不支持 `FETCH FIRST` / `OFFSET … FETCH` 这类 12.1 才有的分页语法，请改用 ROWNUM，例如："
      + "`SELECT * FROM (SELECT t.*, ROWNUM rn FROM (…) t WHERE ROWNUM <= :end) WHERE rn > :start`。原始错误：" + safeMessage(error);
  }
  if (code === "NJS-138" || /NJS-138/.test(text)) {
    return "该 Oracle 服务端协商出的 TNS 协议版本低于 315（12.2），node-oracledb 的 Thin 模式不支持，"
      + "需要用 Thick 模式（Instant Client）连接：请在插件设置（齿轮图标）的「本机 Oracle Instant Client 路径」中填入解压好的目录"
      + "（或通过 instantClientEnv 环境变量指定），保存后重启 dsh web 重试。";
  }
  if (code === "NJS-515" || /NJS-515/.test(text)) {
    return "Easy Connect 连接串格式不对：「主机」只填主机名或 IP，不要带 `@`、端口或服务名；"
      + "端口填「端口」，服务名填「数据库 / 服务名」。原始错误：" + safeMessage(error);
  }
  if (code === "DPI-1047" || code === "DPI-1050" || /DPI-10(47|50|12)/.test(text)) {
    const where = libDir ? "（" + libDir + "）" : "";
    return "无法加载 Oracle Instant Client" + where + "：请确认路径指向解压后的 Instant Client 目录（内含 libclntsh.dylib），"
      + "且版本与本机架构一致（Apple Silicon 需 arm64 包）。原始错误：" + safeMessage(error);
  }
  if (code === "NJS-118" || /NJS-118/.test(text)) {
    return "无法切换到 Thick 模式：本进程已经建立过 Thin 模式连接，node-oracledb 不允许两种模式混用。"
      + "请重启 dsh web 后再用 Instant Client 路径连接。";
  }
  if (code === "NJS-090" || /NJS-090/.test(text)) {
    return "Oracle Instant Client 已被本进程用另一套参数初始化过：一个 dsh 进程只能初始化一次。"
      + "请让所有 Oracle 连接使用相同的 Instant Client 路径，或重启 dsh web 后再连。原始错误：" + safeMessage(error);
  }
  return safeMessage(error);
}

async function initOracleClient(conn) {
  const libDir = oracleClientDir(conn);
  const oracle = await loadModule("oracledb", "Oracle");
  if (oracleInit) {
    if (oracleInit.libDir !== libDir && !oracleInitWarned) {
      oracleInitWarned = true;
      console.warn("[dsh-database] Oracle client already initialized with "
        + (oracleInit.libDir || "the default client") + "; ignoring "
        + (libDir || "no explicit path") + " to avoid NJS-090");
    }
    return oracleInit.promise;
  }
  const promise = (async () => {
    try {
      oracle.initOracleClient(libDir ? { libDir } : {});
      oracleMode = "thick";
      oracleInitializedDir = libDir;
      return oracle;
    } catch (error) {
      throw new Error(oracleErrorMessage(error, libDir));
    }
  })();
  oracleInit = { libDir, promise };
  try {
    return await promise;
  } catch (error) {
    // A failed init never registered its arguments in node-oracledb, so a
    // later connection with a valid path must still be able to initialize.
    oracleInit = null;
    throw error;
  }
}

// `query` must run on the connection directly. The only caller is the ORA-00942
// hint, and that hint runs while `query` / `exec` / `transact` still hold the
// session queue. Passing `db.query` back in waits for the same queue and never
// starts: the original request stays open, and every later request on this
// connection piles up behind it.
async function oracleOwnersOf(conn, query, table) {
  const name = String(table || "").replace(/^["`\[]|["`\]]$/g, "").trim();
  if (name === "") return [];
  const filter = schemaFilterOf(conn);
  try {
    const result = await query(
      "SELECT owner FROM all_tables WHERE upper(table_name) = upper(:1)"
      + " UNION SELECT owner FROM all_views WHERE upper(view_name) = upper(:1)",
      [name],
      50,
    );
    return result.rows
      .map((row) => String(firstCell(row)))
      .filter((owner) => !filter || filter.has(owner.toLowerCase()))
      .slice(0, 5);
  } catch {
    return [];
  }
}

async function oracleMissingHint(conn, query, activeSchema, sql) {
  const missing = oracleMissingName(sql);
  if (!missing.table) return "";
  const asked = missing.schema;
  const where = activeSchema ? "当前会话的 Schema 是 `" + activeSchema + "`" : "当前会话没有切换到任何 Schema";
  const label = asked ? "`" + asked + "." + missing.table + "`" : "`" + missing.table + "`";
  let owners = [];
  try {
    owners = await oracleOwnersOf(conn, query, missing.table);
  } catch {}
  const listed = owners.filter((owner) => owner.toLowerCase() !== String(asked || activeSchema || "").toLowerCase());
  if (listed.length) {
    return "找不到 " + label + "，" + where + "；但 `" + missing.table + "` 存在于 Schema："
      + listed.map((owner) => "`" + owner + "`").join("、")
      + "。在控制台左上角的 Schema 下拉里选它，或按 `" + listed[0] + "." + missing.table + "` 全限定写。";
  }
  if (asked) return "";
  return "找不到 " + label + "，" + where + "。若该表属于其他用户，请在控制台左上角切换 Schema，"
    + "或按 `SCHEMA." + missing.table + "` 全限定写。原始错误：ORA-00942: table or view does not exist";
}

function oracleExecOptions(oracledb) {
  // NUMBER beyond 2^53 loses digits as a JS number; fetchTypeHandler converts
  // NUMBER columns to STRING per execute() without mutating module globals
  // (`oracledb.outFormat` / `oracledb.fetchAsString`).
  const fetchTypeHandler = (metaData) => {
    if (metaData && (metaData.dbType === oracledb.DB_TYPE_NUMBER || metaData.dbType === oracledb.NUMBER)) {
      return { type: oracledb.STRING };
    }
    return undefined;
  };
  return {
    outFormat: oracledb.OUT_FORMAT_ARRAY,
    fetchTypeHandler,
  };
}

async function oracleSchemaOf(connection, wanted, execOpts) {
  const name = String(wanted || "").trim();
  if (name === "") return "";
  try {
    const result = await connection.execute(
      "SELECT username FROM all_users WHERE upper(username) = upper(:1)",
      [name],
      { ...execOpts, maxRows: 1 },
    );
    const row = result.rows && result.rows[0];
    return row ? String(row[0]) : "";
  } catch {
    return "";
  }
}

async function oracleCurrentSchema(connection, execOpts) {
  try {
    const result = await connection.execute("SELECT SYS_CONTEXT('USERENV','CURRENT_SCHEMA') FROM dual", {}, { ...execOpts, maxRows: 1 });
    const row = result.rows && result.rows[0];
    const name = row ? String(row[0] || "").trim() : "";
    if (name) return name;
  } catch {}
  try {
    const result = await connection.execute("SELECT USER FROM dual", {}, { ...execOpts, maxRows: 1 });
    const row = result.rows && result.rows[0];
    return row ? String(row[0] || "").trim() : "";
  } catch {
    return "";
  }
}

export async function handle(conn, schema) {
  const service = String(conn.database || "").trim();
  const wanted = String(schema || "").trim();
  const dir = oracleClientDir(conn);
  const keyOf = (name) => liveKey(conn, service + "|" + dir + "|" + name.toLowerCase());
  const defaultAliasKey = keyOf("");
  const lookupKey = wanted === "" || wanted.toLowerCase() === service.toLowerCase()
    ? (oracleDefaultSchema.get(defaultAliasKey) || keyOf(wanted))
    : keyOf(wanted);
  const existing = peekLive(lookupKey);
  if (existing) {
    touchLive(lookupKey);
    return existing;
  }
  const epoch = liveEpoch(conn.liveId || conn.id);
  if (service === "") {
    throw new Error("请填写「数据库 / 服务名」（Oracle 服务名，例如 ORCL）。留空时监听器收不到 SERVICE_NAME，会报 ORA-12504。");
  }
  const useThick = dir !== "";
  const oracledb = useThick ? await initOracleClient(conn) : await loadModule("oracledb", "Oracle");
  const execOpts = oracleExecOptions(oracledb);
  const { ezConnect, sidDescriptor, base } = oracleConnectOptions(conn, service);
  const attemptConnect = (connectString) => oracledb.getConnection({ ...base, connectString });
  let connection;
  try {
    connection = await attemptConnect(ezConnect);
  } catch (error) {
    const text = (error && error.message) ? String(error.message) : "";
    if (!/ORA-12514/.test(text)) throw new Error(oracleErrorMessage(error, oracleClientDir(conn)));
    try {
      connection = await attemptConnect(sidDescriptor);
    } catch (fallback) {
      const fallbackText = (fallback && fallback.message) ? String(fallback.message) : "";
      if (fallbackText === text || /ORA-12514/.test(fallbackText)) {
        throw new Error("监听器既没有注册服务名也没有注册 SID「" + service + "」。"
          + "在服务器上执行 `lsnrctl status` 确认实际注册的名称后填入「数据库 / 服务名」。原始错误：" + safeMessage(fallback));
      }
      throw new Error(oracleErrorMessage(fallback, oracleClientDir(conn)));
    }
  }
  if (!useThick && oracleMode === "none") oracleMode = "thin";
  // A round-trip cap, matching what MySQL and PostgreSQL already apply. On a
  // dedicated connection one slow statement otherwise blocks every later
  // request on this handle, because they all share it.
  try { connection.callTimeout = QUERY_MS; } catch {}
  const serverVersion = Number(connection.oracleServerVersion) || 0;
  const requested = await oracleSchemaOf(connection, wanted, execOpts);
  let switchedSchema = "";
  if (requested) {
    try {
      await connection.execute("ALTER SESSION SET CURRENT_SCHEMA = " + quoteIdent("oracle", requested));
      switchedSchema = requested;
    } catch (error) {
      console.warn("[dsh-database] Oracle ALTER SESSION SET CURRENT_SCHEMA failed for "
        + requested + ": " + safeMessage(error));
    }
  }
  const activeSchema = switchedSchema || await oracleCurrentSchema(connection, execOpts);
  const canonical = keyOf(activeSchema);
  const isDefaultLookup = wanted === "" || wanted.toLowerCase() === service.toLowerCase();
  const reused = peekLive(canonical);
  if (reused) {
    try { await connection.close(); } catch {}
    touchLive(canonical);
    if (isDefaultLookup) oracleDefaultSchema.set(defaultAliasKey, canonical);
    return reused;
  }
  // Direct execute. Callers of `explain` already hold the session queue, so this
  // must not go back through `db.query` — that waits for the queue the caller is
  // still holding. `autoCommit` is the caller's: true for a one-shot statement,
  // false inside `transact`, where a committed hint lookup would publish the
  // half-finished edit before its rollback.
  const queryDirect = async (sql, params, limit, autoCommit) => {
    const cap = typeof limit === "number" ? limit : MAX_ROWS;
    const binds = Array.isArray(params) ? params : {};
    const result = await connection.execute(sql, binds, { ...execOpts, maxRows: cap + 1, autoCommit: autoCommit === true });
    const columns = (result.metaData || []).map((col) => col.name);
    const rows = result.rows || [];
    // Before resultOf: a CLOB is still a stream here, and stringifying it shows
    // the stream, not the JSON (or whatever text) stored in the column.
    await materializeLobs(rows);
    const truncated = rows.length > cap;
    return writeMeta(
      resultOf(columns, truncated ? rows.slice(0, cap) : rows, truncated),
      typeof result.rowsAffected === "number" ? result.rowsAffected : undefined,
    );
  };
  const explain = async (error, sql, autoCommit) => {
    const code = (error && error.code) || "";
    const text = (error && error.message) ? String(error.message) : String(error);
    if (ORACLE_FATAL_RE.test(code) || ORACLE_FATAL_RE.test(text)) {
      if (forgetLive(canonical, db)) {
        try { void connection.close().catch(() => {}); } catch {}
      }
    }
    if (code === "ORA-00942" || /ORA-00942/.test(text)) {
      const hinted = await oracleMissingHint(
        conn,
        (q, params, limit) => queryDirect(q, params, limit, autoCommit),
        activeSchema,
        sql,
      );
      if (hinted) return new Error(hinted);
    }
    return new Error(oracleErrorMessage(error, oracleClientDir(conn), serverVersion));
  };
  // One Oracle handle is ONE session, shared by every request for that
  // connection. node-oracledb does not queue concurrent work on a connection, so
  // without this a `/children` fired while a table edit is open would run inside
  // that edit's transaction — and the edit's `rollback()` would discard it (or
  // its `commit()` would publish the half-finished edit). PostgreSQL and MySQL
  // avoid this by taking a pooled client per transaction; Oracle has a single
  // dedicated connection, so the serialization has to happen here.
  //
  // A promise chain, not a lock: work is queued in arrival order and each item
  // runs only after the previous one settles, including on failure.
  //
  // A queued item must not call back into `db.query` / `db.exec` / `db.transact`.
  // Those wait for this same chain, so the callback never starts and neither does
  // anything queued behind it. The ORA-00942 hint uses `queryDirect` instead.
  let queue = Promise.resolve();
  const serialize = (work) => {
    const run = queue.then(work, work);
    // Keep the chain alive past a rejected item; the caller still sees its own
    // rejection through `run`.
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  const db = {
    type: "oracle",
    serverVersion,
    schema: activeSchema,
    async query(sql, params, limit) {
      return serialize(async () => {
        try {
          return await queryDirect(sql, params, limit, true);
        } catch (error) {
          throw await explain(error, sql, true);
        }
      });
    },
    async queryRaw(sql, params, limit, maxBytes = EXPORT_BYTES_MAX) {
      return serialize(async () => {
        const cap = typeof limit === "number" ? limit : MAX_ROWS;
        const binds = Array.isArray(params) ? params : {};
        let result;
        try {
          result = await connection.execute(sql, binds, { ...execOpts, maxRows: cap + 1, autoCommit: true });
        } catch (error) {
          throw await explain(error, sql, true);
        }
        const columns = (result.metaData || []).map((col) => col.name);
        const allRows = result.rows || [];
        const capped = capRawRows(allRows, cap, maxBytes);
        if (allRows.length > capped.rows.length) await closeLobs(allRows.slice(capped.rows.length));
        const { cellsCut: lobCut } = await materializeLobsRaw(capped.rows, maxBytes);
        return {
          columns,
          rows: capped.rows,
          truncated: capped.truncated,
          cellsCut: capped.cellsCut || lobCut,
        };
      });
    },
    // One cell at the editor's ceiling, read and closed on this handle's single
    // session. `query` would materialize a LOB at the grid cap and close it;
    // returning an unread Lob to the caller would let another queued request
    // run between execute and getData, which this shared connection cannot do.
    async queryCell(sql, params, limit, column, maxChars) {
      return serialize(async () => {
        const cap = typeof limit === "number" ? limit : 2;
        const binds = Array.isArray(params) ? params : {};
        let result;
        try {
          result = await connection.execute(sql, binds, { ...execOpts, maxRows: cap + 1, autoCommit: true });
        } catch (error) {
          throw await explain(error, sql, true);
        }
        const rows = result.rows || [];
        if (rows.length !== 1) {
          // No row, or a key that matched more than one: drain every locator
          // before this slot is released.
          await materializeLobs(rows);
          return { found: false, value: null, cut: false };
        }
        const row = rows[0];
        const shaped = await materializeCell(Array.isArray(row) ? row[0] : row[column], maxChars);
        return { found: true, value: shaped.value, cut: shaped.cut === true };
      });
    },
    async exec(sql, params) {
      const binds = Array.isArray(params) ? params : {};
      return serialize(async () => {
        let result;
        try {
          result = await connection.execute(sql, binds, { ...execOpts, autoCommit: true });
        } catch (error) {
          throw await explain(error, sql, true);
        }
        return { rowCount: result.rowsAffected || 0 };
      });
    },
    async transact(fn) {
      // The queue is held for the WHOLE transaction, not per statement: the
      // point is that no other request's statement can run between this
      // transaction's first statement and its commit/rollback.
      return serialize(async () => {
        const q = async (sql, params) => {
          const binds = Array.isArray(params) ? params : {};
          try {
            return await connection.execute(sql, binds, { ...execOpts, autoCommit: false });
          } catch (error) {
            throw await explain(error, sql, false);
          }
        };
        try {
          const value = await fn(q);
          try {
            await connection.commit();
          } catch (commitError) {
            throw await explain(commitError, "COMMIT", false);
          }
          return value;
        } catch (error) {
          try { await connection.rollback(); } catch {}
          throw error;
        }
      });
    },
    async close() {
      // Drain first: closing while a queued statement is still pending would
      // fail that request with an obscure "connection closed" instead of its
      // own result.
      await queue.then(() => undefined, () => undefined);
      await connection.close();
    },
  };
  const registered = await rememberLive(canonical, db, true, epoch);
  if (isDefaultLookup) oracleDefaultSchema.set(defaultAliasKey, canonical);
  return registered;
}

export async function schemas(conn) {
  const db = await handle(conn);
  const result = await db.query("SELECT username FROM all_users ORDER BY 1", undefined, MAX_CHILDREN);
  return { items: result.rows.map((row) => ({ name: String(firstCell(row)), database: conn.database || "" })) };
}

export async function children(conn, path) {
  const kind = path && path.kind ? path.kind : "root";
  if (kind === "root") {
    const db = await handle(conn);
    const result = await db.query("SELECT username FROM all_users ORDER BY 1", undefined, MAX_CHILDREN);
    return result.rows
      .map((row) => String(firstCell(row)))
      .filter((name) => schemaAllowed(conn, name))
      .slice(0, MAX_CHILDREN)
      .map((name) => ({ kind: "schema", name, database: conn.database || "" }));
  }
  if (kind === "schema") {
    const db = await handle(conn);
    const owner = String(path.name || "");
    const result = await db.query(
      "SELECT t.table_name, c.comments FROM all_tables t LEFT JOIN all_tab_comments c ON c.owner = t.owner AND c.table_name = t.table_name AND c.table_type = 'TABLE' WHERE t.owner = :1 ORDER BY 1",
      [owner],
      MAX_CHILDREN,
    );
    const tables = result.rows.slice(0, MAX_CHILDREN).map((row) => ({
      kind: "table",
      name: String(row[0]),
      tableType: "table",
      comment: catalogueComment(row[1], "table"),
      database: conn.database || "",
      schema: path.name,
    }));
    try {
      const views = await db.query(
        "SELECT v.view_name, c.comments FROM all_views v LEFT JOIN all_tab_comments c ON c.owner = v.owner AND c.table_name = v.view_name AND c.table_type = 'VIEW' WHERE v.owner = :1 ORDER BY 1",
        [owner],
        MAX_CHILDREN,
      );
      for (const row of views.rows) {
        if (tables.length >= MAX_CHILDREN) break;
        tables.push({
          kind: "table",
          name: String(row[0]),
          tableType: "view",
          comment: catalogueComment(row[1], "view"),
          database: conn.database || "",
          schema: path.name,
        });
      }
    } catch {}
    return tables;
  }
  return [];
}

export async function primaryKeys(db, path) {
  const owner = String(path.schema || "");
  const table = String(path.table || "");
  let result = await db.query(
    "SELECT cols.column_name FROM all_constraints cons JOIN all_cons_columns cols ON cons.constraint_name = cols.constraint_name AND cons.owner = cols.owner WHERE cons.constraint_type = 'P' AND cons.owner = :1 AND cons.table_name = :2 ORDER BY cols.position",
    [owner, table],
    50,
  );
  if (!result.rows.length) {
    result = await db.query(
      "SELECT cols.column_name FROM all_constraints cons JOIN all_cons_columns cols ON cons.constraint_name = cols.constraint_name AND cons.owner = cols.owner WHERE cons.constraint_type = 'P' AND upper(cons.owner) = upper(:1) AND upper(cons.table_name) = upper(:2) ORDER BY cols.position",
      [owner, table],
      50,
    );
  }
  return result.rows.map((row) => String(row[0]));
}

export async function describe(db, path) {
  const owner = String(path.schema || "");
  const table = String(path.table || "");
  let result = await db.query(
    "SELECT c.column_name, c.data_type, c.data_length, c.data_precision, c.data_scale, c.nullable, c.data_default, m.comments FROM all_tab_columns c LEFT JOIN all_col_comments m ON m.owner = c.owner AND m.table_name = c.table_name AND m.column_name = c.column_name WHERE c.owner = :1 AND c.table_name = :2 ORDER BY c.column_id",
    [owner, table],
    2000,
  );
  if (!result.rows.length) {
    result = await db.query(
      "SELECT c.column_name, c.data_type, c.data_length, c.data_precision, c.data_scale, c.nullable, c.data_default, m.comments FROM all_tab_columns c LEFT JOIN all_col_comments m ON m.owner = c.owner AND m.table_name = c.table_name AND m.column_name = c.column_name WHERE upper(c.owner) = upper(:1) AND upper(c.table_name) = upper(:2) ORDER BY c.column_id",
      [owner, table],
      2000,
    );
  }
  const columns = result.rows.map((row) => {
    const typeName = String(row[1] || "");
    const length = Number(row[2]) || 0;
    const precision = row[3] === null || row[3] === undefined ? null : Number(row[3]);
    const scale = row[4] === null || row[4] === undefined ? null : Number(row[4]);
    let dataType = typeName;
    if (/^(CHAR|VARCHAR2|NCHAR|NVARCHAR2|RAW)$/i.test(typeName) && length) dataType += "(" + length + ")";
    else if (precision !== null) dataType += "(" + precision + (scale ? "," + scale : "") + ")";
    return {
      name: String(row[0]),
      dataType,
      nullable: String(row[5] || "").toUpperCase() === "Y",
      default: row[6] === null || row[6] === undefined ? "" : String(row[6]).trim(),
      comment: row[7] === null || row[7] === undefined ? "" : String(row[7]),
    };
  });
  let comment = "";
  try {
    const desc = await db.query(
      "SELECT comments FROM all_tab_comments WHERE upper(owner) = upper(:1) AND upper(table_name) = upper(:2)",
      [String(path.schema || ""), table],
      1,
    );
    const value = desc.rows.length ? firstCell(desc.rows[0]) : null;
    comment = value === null || value === undefined ? "" : String(value);
  } catch {}
  return { columns, comment };
}

export async function test(conn) {
  const service = String(conn.database || "").trim();
  if (service === "") {
    throw new Error("请填写「数据库 / 服务名」（Oracle 服务名，例如 ORCL）。留空时监听器收不到 SERVICE_NAME，会报 ORA-12504。");
  }
  const dir = oracleClientDir(conn);
  const useThick = dir !== "";
  const oracledb = useThick ? await initOracleClient(conn) : await loadModule("oracledb", "Oracle");
  const { ezConnect, sidDescriptor, base } = oracleConnectOptions(conn, service);
  let connection;
  try {
    try {
      connection = await oracledb.getConnection({ ...base, connectString: ezConnect });
    } catch (error) {
      const text = (error && error.message) ? String(error.message) : "";
      if (!/ORA-12514/.test(text)) throw new Error(oracleErrorMessage(error, dir));
      try {
        connection = await oracledb.getConnection({ ...base, connectString: sidDescriptor });
      } catch (fallback) {
        throw new Error(oracleErrorMessage(fallback, dir));
      }
    }
    if (!useThick && oracleMode === "none") oracleMode = "thin";
    try { connection.callTimeout = QUERY_MS; } catch {}
    await connection.execute("SELECT 1 FROM dual", {}, { outFormat: oracledb.OUT_FORMAT_ARRAY });
    return { ok: true, message: "ok" };
  } finally {
    if (connection) {
      try { await connection.close(); } catch {}
    }
  }
}

// Table/column metadata for the SQL editor's completion popup, scoped to the
// active schema (the picker's schema or the login schema).
export async function completion(conn, body) {
  const wanted = String((body && body.database) || "");
  const db = await handle(conn, wanted);
  const owner = String(db.schema || wanted || "").trim();
  if (!owner) return { defaultSchema: "", schemas: [], tables: [] };
  const result = await db.query(
    "SELECT c.table_name, c.column_name, c.data_type, c.data_length, c.data_precision, c.data_scale, m.comments, tc.comments FROM all_tab_columns c LEFT JOIN all_col_comments m ON m.owner = c.owner AND m.table_name = c.table_name AND m.column_name = c.column_name LEFT JOIN all_tab_comments tc ON tc.owner = c.owner AND tc.table_name = c.table_name WHERE c.owner = :1 ORDER BY c.table_name, c.column_id",
    [owner],
    MAX_COMPLETION_ROWS,
  );
  const tables = [];
  const byKey = new Map();
  const seenColumns = new Map();
  for (const row of result.rows) {
    const name = String(row[0] || "");
    if (!name) continue;
    const key = owner + "\u0000" + name;
    let table = byKey.get(key);
    if (!table) {
      table = {
        schema: owner,
        name,
        kind: "table",
        comment: row[7] === null || row[7] === undefined ? "" : String(row[7]),
        columns: [],
      };
      byKey.set(key, table);
      seenColumns.set(key, new Set());
      tables.push(table);
    }
    const columnName = String(row[1] || "");
    if (!columnName) continue;
    const seen = seenColumns.get(key);
    if (seen.has(columnName)) continue;
    seen.add(columnName);
    let dataType = String(row[2] || "");
    const length = Number(row[3]) || 0;
    const precision = row[4] === null || row[4] === undefined ? null : Number(row[4]);
    const scale = row[5] === null || row[5] === undefined ? null : Number(row[5]);
    if (/^(CHAR|VARCHAR2|NCHAR|NVARCHAR2|RAW)$/i.test(dataType) && length) dataType += "(" + length + ")";
    else if (precision !== null) dataType += "(" + precision + (scale ? "," + scale : "") + ")";
    table.columns.push({
      name: columnName,
      type: dataType,
      comment: row[6] === null || row[6] === undefined ? "" : String(row[6]),
    });
  }
  return { defaultSchema: owner, schemas: [owner], tables };
}

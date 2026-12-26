import { Buffer } from "node:buffer";
import {
  MAX_ROWS,
  PREVIEW_ROWS,
  EXPORT_ROWS,
  IMPORT_STATEMENTS_MAX,
  IMPORT_BYTES_MAX,
  EXPORT_BYTES_MAX,
  quoteIdent,
  qualifyTable,
  resultOf,
  sqlLiteral,
  ph,
  looksLikeSelect,
  alreadyPaged,
  writableTarget,
  splitSql,
  scriptStatementSpans,
  affected,
  wherePk,
  pageQuery,
  oracleUsesFetch,
  destructiveStatements,
  mapBounded,
  boundedSelect,
  statementCommand,
  statementForExecute,
} from "./sql.js";
import * as postgres from "./engines/postgres.js";
import * as mysql from "./engines/mysql.js";
import * as oracle from "./engines/oracle.js";
import * as redis from "./engines/redis.js";
import { safeMessage } from "./live.js";

// How many catalogue lookups one export fans out at a time. Small on purpose:
// the pool behind a handle holds 3 connections, so a wide window would only
// queue inside the driver.
const SCHEMA_FANOUT = 4;

const engines = { postgres, mysql, oracle, redis };

function engineOf(conn) {
  return engines[conn && conn.type];
}

export async function sqlHandle(conn, database) {
  const engine = engineOf(conn);
  if (!engine || conn.type === "redis") throw new Error("not-sql");
  return engine.handle(conn, database);
}

export async function redisHandle(conn, dbIndex) {
  return redis.handle(conn, dbIndex);
}

export async function listSchemas(conn) {
  const engine = engineOf(conn);
  if (!engine || !engine.schemas) return { items: [] };
  return engine.schemas(conn);
}

export async function childrenOf(conn, path) {
  const engine = engineOf(conn);
  if (!engine || !engine.children) return [];
  return engine.children(conn, path || { kind: "root" });
}

export async function primaryKeys(conn, handle, path) {
  const engine = engineOf(conn);
  if (!engine || !engine.primaryKeys) return [];
  try {
    return await engine.primaryKeys(handle, path);
  } catch {
    return [];
  }
}

export async function describeTable(conn, path) {
  if (conn.type === "redis") throw new Error("redis-not-table");
  const engine = engineOf(conn);
  if (!engine || !engine.describe) throw new Error("unsupported-type");
  const database = path.database || conn.database || "";
  const handle = await engine.handle(conn, database);
  const table = String(path.table || "");
  if (!table) throw new Error("table-required");
  const described = await engine.describe(handle, { ...path, table });
  const columns = described.columns || [];
  let pk = [];
  try { pk = await primaryKeys(conn, handle, { ...path, table }); } catch { pk = []; }
  const pkSet = new Set(pk.map((name) => String(name).toLowerCase()));
  for (const column of columns) {
    if (column.primaryKey === undefined) column.primaryKey = pkSet.has(column.name.toLowerCase());
  }
  return {
    kind: path.tableType === "view" ? "view" : "table",
    table,
    schema: path.schema || "",
    database,
    comment: described.comment || "",
    pk,
    columns,
  };
}

/**
 * One page, with "there is more" made observable — on the paths that promise
 * everything.
 *
 * `pageQuery` appends `LIMIT cap`, so a result of exactly `cap` rows is
 * indistinguishable from a truncated one: the driver returns no flag, and an
 * `all:true` export of a 200k-row table arrived as 5000 rows labelled complete.
 * Ask for one row past the cap and drop it; the overflow is the signal.
 *
 * Only `exact` (the `all` paths) does this. A paged preview already knows
 * `total` from its own COUNT, and flagging every page but the last as truncated
 * would read as data loss to the user.
 */
export async function cappedPage(conn, handle, sql, cap, offset, exact) {
  // Ask for one row past the cap in both modes: that single extra row is the
  // "there is more" signal, so a paged query no longer needs a COUNT(*) to
  // discover whether a next page exists.
  const data = await pageQuery(conn.type, handle, sql, cap + 1, offset);
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const overflow = rows.length > cap || data.truncated === true;
  const page = rows.length > cap ? rows.slice(0, cap) : rows;
  if (exact === true) {
    return { ...data, rows: page, truncated: overflow, hasMore: overflow, rowCount: page.length };
  }
  // Paged results report `hasMore`, not `truncated`: a next page is normal
  // pagination, not a truncated result.
  return { ...data, rows: page, truncated: false, hasMore: overflow, rowCount: page.length };
}

export async function previewTable(conn, path) {
  if (conn.type === "redis") throw new Error("redis-not-table");
  const database = path.database || conn.database || "";
  const handle = await sqlHandle(conn, database);
  const table = qualifyTable(conn.type, path.schema, path.table);
  const all = path.all === true;
  const rawLimit = Math.floor(Number(path.limit));
  const pageSize = Math.min(Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : PREVIEW_ROWS), EXPORT_ROWS);
  const rawOffset = Math.floor(Number(path.offset));
  const offset = all ? 0 : Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0);
  const cap = all ? EXPORT_ROWS : pageSize;
  const knownRaw = Number(path.knownTotal);
  let total = Number.isFinite(knownRaw) && knownRaw > 0 ? knownRaw : 0;
  let totalKnown = total > 0;
  // COUNT(*) is a full scan on a large table: only pay for it on the first
  // page (when no count is known yet), never on every page turn or `all`.
  const needCount = !all && offset === 0 && !totalKnown;
  let data;
  let pk;
  let countRows = null;
  let counted = false;
  if (conn.type === "oracle") {
    // Fetch the preview page FIRST so a slow COUNT(*) on a huge table never
    // blocks the first 50 rows on Oracle's serialized session.
    data = await cappedPage(conn, handle, "SELECT * FROM " + table, cap, offset, all);
    pk = await primaryKeys(conn, handle, path);
    if (needCount && data.rows.length < cap) {
      total = offset + data.rows.length;
      totalKnown = true;
    } else if (needCount) {
      try {
        countRows = await handle.query("SELECT COUNT(*) FROM " + table, undefined, 1);
        counted = true;
      } catch {
        counted = false;
      }
    }
  } else {
    const results = await Promise.all([
      needCount
        ? handle.query("SELECT COUNT(*) FROM " + table, undefined, 1).then((value) => ({ ok: true, value }), () => ({ ok: false, value: null }))
        : Promise.resolve(null),
      cappedPage(conn, handle, "SELECT * FROM " + table, cap, offset, all),
      primaryKeys(conn, handle, path),
    ]);
    const countResult = results[0];
    if (countResult && countResult.ok) {
      countRows = countResult.value;
      counted = true;
    }
    data = results[1];
    pk = results[2];
  }
  if (counted) {
    const value = countRows && countRows.rows && countRows.rows[0] ? countRows.rows[0][0] : 0;
    total = Number(value) || 0;
    totalKnown = true;
  }
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const overflow = data.hasMore === true || data.truncated === true;
  if (!totalKnown) {
    if (all) {
      totalKnown = overflow !== true;
      total = rows.length;
    } else {
      total = offset + rows.length + (overflow ? 1 : 0);
    }
  }
  const hasMore = all ? false : (totalKnown ? total > offset + rows.length : overflow);
  return { ...data, pk, total, totalKnown, hasMore, offset, limit: cap, all };
}

// One cell at full length, fetched by primary key. The grid only ever receives
// display-truncated values (CELL_CHARS_MAX), so editing a long cell starts from
// a cut string — and committing that cut string would corrupt the column. The
// client re-reads the single value through here before the editor opens.
//
// The ceiling is deliberately far above the display cap but not unlimited: a
// multi-megabyte string cannot be edited in a single-line input anyway, and
// handing it to the page would stall the grid. Past this the caller is told
// the value is still cut and refuses to edit it.
const CELL_FETCH_CHARS = 100_000;

function limitSql(type, handle, sql, n) {
  if (type === "oracle" && !oracleUsesFetch(handle)) {
    return "SELECT * FROM (" + sql + ") WHERE ROWNUM <= " + n;
  }
  if (type === "oracle") return sql + " FETCH FIRST " + n + " ROWS ONLY";
  return sql + " LIMIT " + n;
}

export async function readCell(conn, body) {
  if (conn.type === "redis") throw new Error("redis-not-table");
  const column = String(body.column || "");
  if (!column) throw new Error("column-required");
  if (!body.table) throw new Error("table-required");
  const handle = await sqlHandle(conn, body.database || conn.database);
  if (typeof handle.queryCell !== "function") throw new Error("cell-unavailable");
  const table = qualifyTable(conn.type, body.schema, body.table);
  const pk = await primaryKeys(conn, handle, body);
  if (pk.length === 0) throw new Error("no-primary-key");
  const params = [];
  const inner = "SELECT " + quoteIdent(conn.type, column) + " FROM " + table
    + " WHERE " + wherePk(conn.type, pk, body.pk || {}, params);
  // Not `pageQuery` / `handle.query`: those run `resultOf`, which has already
  // cut the value to the grid cap (and, on Oracle, closed the LOB) before this
  // function could read it. Bind params have to travel with the statement;
  // `pageQuery` drops them. `queryCell` reads and closes LOBs inside the
  // handle's own serialization slot, so this wait is not on the shared session.
  const data = await handle.queryCell(limitSql(conn.type, handle, inner, 2), params, 2, column, CELL_FETCH_CHARS);
  if (!data || data.found !== true) return { value: null, missing: true };
  return { value: data.value, truncated: data.cut === true };
}

export async function updateRows(conn, body) {
  if (conn.type === "redis") throw new Error("redis-not-table");
  const updates = Array.isArray(body.changes) ? body.changes : [];
  const inserts = Array.isArray(body.inserts) ? body.inserts : [];
  const deletes = Array.isArray(body.deletes) ? body.deletes : [];
  if (updates.length === 0 && inserts.length === 0 && deletes.length === 0) return { ok: true, rowCount: 0 };
  const handle = await sqlHandle(conn, body.database || conn.database);
  const table = qualifyTable(conn.type, body.schema, body.table);
  const pk = await primaryKeys(conn, handle, body);
  if ((updates.length || deletes.length) && pk.length === 0) throw new Error("no-primary-key");
  let total = 0;
  await handle.transact(async (q) => {
    for (const row of deletes) {
      const params = [];
      const sql = "DELETE FROM " + table + " WHERE " + wherePk(conn.type, pk, row.pk || {}, params);
      total += affected(await q(sql, params));
    }
    for (const change of updates) {
      const setCols = Object.keys(change.set || {});
      if (setCols.length === 0) continue;
      const params = [];
      const setSql = setCols.map((col) => {
        params.push(change.set[col]);
        return quoteIdent(conn.type, col) + " = " + ph(conn.type, params.length);
      });
      const sql = "UPDATE " + table + " SET " + setSql.join(", ") + " WHERE " + wherePk(conn.type, pk, change.pk || {}, params);
      total += affected(await q(sql, params));
    }
    for (const row of inserts) {
      const set = row.set || {};
      const cols = Object.keys(set).filter((col) => set[col] !== undefined);
      if (cols.length === 0) continue;
      const params = cols.map((col) => set[col]);
      const sql = "INSERT INTO " + table + " (" + cols.map((col) => quoteIdent(conn.type, col)).join(", ") + ") VALUES (" + cols.map((_, i) => ph(conn.type, i + 1)).join(", ") + ")";
      total += affected(await q(sql, params));
    }
  });
  return { ok: true, rowCount: total };
}

async function runStatement(conn, handle, sql, body) {
  const executable = statementForExecute(conn.type, sql);
  const all = body.all === true;
  const wantPage = all || body.limit != null || body.offset != null;
  const sessionSchema = conn.type === "oracle" ? (handle.schema || "") : "";
  const target = writableTarget(conn, executable, sessionSchema);
  const database = body.database || conn.database || "";
  const baseMeta = {
    writable: false,
    target: target || null,
    pk: [],
    connId: conn.id,
    connType: conn.type,
    database,
  };
  const finalize = (data, pk) => {
    const columns = (data && data.columns) || [];
    const keyCols = Array.isArray(pk) ? pk : [];
    const pkPresent = keyCols.length > 0 && keyCols.every((name) => columns.indexOf(name) >= 0);
    const out = { ...data, ...baseMeta, pk: keyCols, writable: !!target && pkPresent };
    // No field list means this was not a query. MySQL and Oracle do not tag the
    // verb; fill it from the SQL so the client can say "updated N" instead of
    // "no rows returned".
    if (!columns.length && !out.command) out.command = statementCommand(executable);
    return out;
  };
  if (wantPage && looksLikeSelect(executable) && !alreadyPaged(executable, conn.type)) {
    const rawLimit = Math.floor(Number(body.limit));
    const pageSize = Math.min(Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : PREVIEW_ROWS), EXPORT_ROWS);
    const rawOffset = Math.floor(Number(body.offset));
    const offset = all ? 0 : Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0);
    const cap = all ? EXPORT_ROWS : pageSize;
    // Do NOT wrap arbitrary user SQL in `SELECT COUNT(*) FROM (...)` here:
    // that executes the statement a second time, duplicating side effects
    // (`nextval()`, stored functions, pg_sleep) and doubling latency. The page
    // query asks for one row past the cap instead; `hasMore` is the next-page
    // signal and `total` is a lower bound while the real total is unknown.
    const pkPromise = target ? primaryKeys(conn, handle, { ...target, database }) : Promise.resolve([]);
    const data = await cappedPage(conn, handle, executable, cap, offset, all);
    const pk = await pkPromise;
    const rows = Array.isArray(data.rows) ? data.rows : [];
    const hasMore = all ? false : data.hasMore === true;
    const total = offset + rows.length + (hasMore ? 1 : 0);
    // A complete `all` result is exact; otherwise the real total is unknown
    // and `total` is only a lower bound for the pager.
    const totalKnown = all && data.hasMore !== true && data.truncated !== true;
    return finalize({ ...data, total, totalKnown, hasMore, offset, limit: cap, all }, pk);
  }
  // The paged paths append LIMIT/OFFSET, so the server bounds them. This last
  // path cannot: the statement is arbitrary user SQL (a CTE, a UNION, or one
  // that already carries its own LIMIT), so the bound is applied by wrapping it
  // in a derived table. Without that, the driver buffers the entire result set —
  // `pg` accumulates every row before resolving — and only then is it sliced to
  // MAX_ROWS.
  const pk = target ? await primaryKeys(conn, handle, { ...target, database }) : [];
  return finalize(await handle.query(boundedSelect(conn.type, executable, MAX_ROWS), undefined, MAX_ROWS), pk);
}

function splitRedisArgs(command) {
  const out = [];
  let cur = "";
  let quote = "";
  let inToken = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) { quote = ""; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; inToken = true; continue; }
    if (/\s/.test(ch)) {
      if (inToken) { out.push(cur); cur = ""; inToken = false; }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) out.push(cur);
  return out;
}

export async function runQuery(conn, body) {
  if (conn.type === "redis") {
    const handle = await redisHandle(conn, body.database);
    const command = String(body.sql || body.command || "").trim();
    if (command === "") throw new Error("empty-command");
    const parts = splitRedisArgs(command);
    if (parts.length === 0) throw new Error("empty-command");
    if (redis.commandBlocked(parts[0])) throw new Error("command-not-allowed");
    handle.touch?.();
    const value = await handle.client.call(parts[0], ...parts.slice(1));
    handle.touch?.();
    let text;
    if (value === null) text = "(nil)";
    else if (Array.isArray(value)) text = value.map((item) => (item === null ? "(nil)" : String(item))).join("\n");
    else text = String(value);
    return {
      ...resultOf(["result"], [[text]], false),
      writable: false,
      target: null,
      pk: [],
      connType: conn.type,
      connId: conn.id,
      database: body.database || conn.database || "",
    };
  }
  const handle = await sqlHandle(conn, body.database || conn.database);
  return runStatement(conn, handle, String(body.sql || ""), body);
}

// One script, one request. Statements run in order on the same handle.
// The first failure is reported and nothing after it runs: a bad statement
// must not keep going into the rest of the script. Each result still carries
// its own `sql` and editor offsets.
const MAX_SCRIPT_STATEMENTS = 2000;

export async function runScript(conn, body, options) {
  if (conn.type === "redis") {
    const value = await runQuery(conn, body);
    return { results: [{ ...value, sql: String(body.sql || body.command || "") }] };
  }
  const signal = options && options.signal;
  // `from`/`to` are the editor selection, or a caret when they are equal.
  // Both the file and the SQL console send them. Omit them to run the whole
  // script.
  const from = body && body.from;
  const to = body && body.to;
  const statements = scriptStatementSpans(String(body.sql || ""), from, to, conn.type);
  if (statements.length === 0) throw new Error("empty-sql");
  if (statements.length > MAX_SCRIPT_STATEMENTS) throw new Error("too-many-statements");
  const handle = await sqlHandle(conn, body.database || conn.database);
  const results = [];
  for (const stmt of statements) {
    if (signal && signal.aborted) break;
    const sqlText = stmt.text;
    // `from`/`to` are editor offsets (header included) so the file gutter can
    // mark the statement that ran. An error stays a message: it is not a grid.
    const span = { from: stmt.from, to: stmt.to };
    try {
      const value = await runStatement(conn, handle, sqlText, { ...body, offset: 0, all: false });
      results.push({ ...value, sql: sqlText, query: looksLikeSelect(sqlText), ...span });
    } catch (error) {
      const message = safeMessage(error);
      results.push({
        error: message,
        sql: sqlText,
        query: looksLikeSelect(sqlText),
        writable: false,
        connType: conn.type,
        connId: conn.id,
        database: body.database || conn.database || "",
        ...span,
      });
      break;
    }
  }
  return { results };
}

export async function inspectKey(conn, path) {
  return redis.inspect(conn, path);
}

export async function deleteKey(conn, body) {
  if (!conn || conn.type !== "redis") throw new Error("not-redis");
  return redis.removeKey(conn, { database: body && body.database, key: body && body.key });
}

export async function testConn(conn) {
  const engine = engineOf(conn);
  if (!engine || !engine.test) throw new Error("unsupported-type");
  return engine.test(conn);
}

// Schema/table/column metadata for editor completion. Engines that have no
// SQL identifiers (Redis) simply return an empty namespace.
export async function completionSchema(conn, body) {
  const engine = engineOf(conn);
  if (!engine || !engine.completion) return { defaultSchema: "", schemas: [], tables: [] };
  return engine.completion(conn, body || {});
}

export async function listTables(conn, path) {
  const kind = path && path.table ? "table" : path && path.schema ? "schema" : path && path.database ? "database" : "root";
  if (kind === "root") {
    if (conn.type === "postgres") return listTables(conn, { database: conn.database || "postgres" });
    if (conn.type === "mysql") {
      if (conn.database) return listTables(conn, { database: conn.database });
      const dbs = (await childrenOf(conn, { kind: "root" })).filter((item) => ["information_schema", "mysql", "performance_schema", "sys"].indexOf(item.name) < 0);
      const lists = await mapBounded(dbs.slice(0, 8), SCHEMA_FANOUT, (db) =>
        listTables(conn, { database: db.name }));
      return lists.flat();
    }
  }
  if (kind === "table") {
    return [{ name: path.table, schema: path.schema || "", database: path.database || "", tableType: "table" }];
  }
  if (conn.type === "mysql" && kind === "database") {
    const items = await childrenOf(conn, { kind: "database", name: path.database });
    return items.filter((item) => item.kind === "table").map((item) => ({ ...item, database: path.database, schema: path.database }));
  }
  if (conn.type === "postgres" && kind === "database") {
    const schemas = await childrenOf(conn, { kind: "database", name: path.database });
    // One round trip per schema, overlapped instead of serialized: a database
    // with 50 schemas used to take 50 sequential queries before the export
    // could even start writing rows.
    const lists = await mapBounded(schemas, SCHEMA_FANOUT, (schema) =>
      childrenOf(conn, { kind: "schema", name: schema.name, database: path.database }));
    const tables = [];
    for (const items of lists) {
      for (const item of items) if (item.kind === "table" && item.tableType !== "view") tables.push(item);
    }
    return tables;
  }
  if ((conn.type === "postgres" || conn.type === "oracle") && kind === "schema") {
    const items = await childrenOf(conn, { kind: "schema", name: path.schema, database: path.database });
    return items.filter((item) => item.kind === "table");
  }
  if (conn.type === "oracle" && kind === "root") {
    const schemas = await childrenOf(conn, { kind: "root" });
    const lists = await mapBounded(schemas.slice(0, 40), SCHEMA_FANOUT, (schema) =>
      childrenOf(conn, { kind: "schema", name: schema.name, database: conn.database }));
    const tables = [];
    for (const items of lists) {
      for (const item of items) if (item.kind === "table" && item.tableType !== "view") tables.push(item);
    }
    return tables;
  }
  return [];
}

export async function exportSql(conn, path) {
  if (conn.type === "redis") {
    const index = path && path.database !== undefined && path.database !== "" ? Number(path.database) : 0;
    const handle = await redisHandle(conn, index);
    const keys = await redis.scanKeys(handle.client, EXPORT_ROWS, handle.touch);
    const records = [];
    let bytes = 0;
    let truncated = keys.length >= EXPORT_ROWS;
    const REDIS_EXPORT_STR_CAP = 64 * 1024;
    const REDIS_EXPORT_COL_CAP = 1000;
    // PIPELINE_BATCH keys per round trip. The old loop awaited type + value per
    // key one after another: 5000 keys meant 10,000+ serial RTTs.
    const PIPELINE_BATCH = 32;
    const batchKeys = (list, enqueue) => redis.runPipeline(handle.client, (pipe) => {
      for (let i = 0; i < list.length; i++) enqueue(pipe, list[i], i);
    }, handle.touch);
    for (let start = 0; start < keys.length; start += PIPELINE_BATCH) {
      if (bytes >= EXPORT_BYTES_MAX) { truncated = true; break; }
      handle.touch?.();
      const batch = keys.slice(start, start + PIPELINE_BATCH);
      const typeReplies = await batchKeys(batch, (pipe, key) => { pipe.type(key); });
      const types = typeReplies.map((value) => (value === null || value === undefined ? "none" : String(value)));
      const byType = { string: [], hash: [], list: [], set: [], zset: [] };
      for (let i = 0; i < types.length; i++) {
        const list = byType[types[i]];
        if (list) list.push(i);
      }
      const values = new Array(batch.length).fill(null);
      const cut = new Array(batch.length).fill(false);
      const onIndexes = (indexes, enqueue) => redis.runPipeline(handle.client, (pipe) => {
        for (let i = 0; i < indexes.length; i++) enqueue(pipe, batch[indexes[i]], indexes[i]);
      }, handle.touch);
      if (byType.string.length > 0) {
        const replies = await onIndexes(byType.string, (pipe, key) => {
          pipe.strlen(key);
          pipe.getrange(key, 0, REDIS_EXPORT_STR_CAP - 1);
        });
        for (let i = 0; i < byType.string.length; i++) {
          const indexInBatch = byType.string[i];
          const len = Number(replies[i * 2]) || 0;
          const raw = replies[i * 2 + 1];
          values[indexInBatch] = raw === null || raw === undefined ? "" : String(raw);
          if (len > REDIS_EXPORT_STR_CAP) cut[indexInBatch] = true;
        }
      }
      if (byType.hash.length > 0) {
        const replies = await onIndexes(byType.hash, (pipe, key) => {
          pipe.hscan(key, "0", "COUNT", REDIS_EXPORT_COL_CAP);
        });
        for (let i = 0; i < byType.hash.length; i++) {
          const indexInBatch = byType.hash[i];
          const reply = Array.isArray(replies[i]) ? replies[i] : ["0", []];
          const cursor = reply[0];
          const flat = Array.isArray(reply[1]) ? reply[1] : [];
          const obj = Object.create(null);
          for (let j = 0; j < flat.length && j < REDIS_EXPORT_COL_CAP * 2; j += 2) obj[flat[j]] = flat[j + 1];
          values[indexInBatch] = obj;
          if (String(cursor) !== "0" || flat.length > REDIS_EXPORT_COL_CAP * 2) cut[indexInBatch] = true;
        }
      }
      if (byType.list.length > 0) {
        const replies = await onIndexes(byType.list, (pipe, key) => {
          pipe.lrange(key, 0, REDIS_EXPORT_COL_CAP - 1);
          pipe.llen(key);
        });
        for (let i = 0; i < byType.list.length; i++) {
          const indexInBatch = byType.list[i];
          const members = replies[i * 2];
          const total = Number(replies[i * 2 + 1]) || 0;
          values[indexInBatch] = Array.isArray(members) ? members : [];
          if (total > REDIS_EXPORT_COL_CAP) cut[indexInBatch] = true;
        }
      }
      if (byType.set.length > 0) {
        const replies = await onIndexes(byType.set, (pipe, key) => {
          pipe.sscan(key, "0", "COUNT", REDIS_EXPORT_COL_CAP);
        });
        for (let i = 0; i < byType.set.length; i++) {
          const indexInBatch = byType.set[i];
          const reply = Array.isArray(replies[i]) ? replies[i] : ["0", []];
          const cursor = reply[0];
          const members = Array.isArray(reply[1]) ? reply[1] : [];
          values[indexInBatch] = members.slice(0, REDIS_EXPORT_COL_CAP);
          if (String(cursor) !== "0" || members.length > REDIS_EXPORT_COL_CAP) cut[indexInBatch] = true;
        }
      }
      if (byType.zset.length > 0) {
        const replies = await onIndexes(byType.zset, (pipe, key) => {
          pipe.zrange(key, 0, REDIS_EXPORT_COL_CAP - 1, "WITHSCORES");
          pipe.zcard(key);
        });
        for (let i = 0; i < byType.zset.length; i++) {
          const indexInBatch = byType.zset[i];
          const members = replies[i * 2];
          const total = Number(replies[i * 2 + 1]) || 0;
          values[indexInBatch] = Array.isArray(members) ? members : [];
          if (total > REDIS_EXPORT_COL_CAP) cut[indexInBatch] = true;
        }
      }
      for (let i = 0; i < batch.length; i++) {
        if (bytes >= EXPORT_BYTES_MAX) { truncated = true; break; }
        if (cut[i]) truncated = true;
        const record = { key: batch[i], type: types[i], value: values[i] };
        bytes += Buffer.byteLength(JSON.stringify(record), "utf8");
        records.push(record);
      }
    }
    const filename = (conn.name || "redis") + "-db" + index + ".json";
    return { filename, sql: JSON.stringify({ db: index, keys: records }, null, 2), truncated };
  }
  const tables = await listTables(conn, path || {});
  if (tables.length === 0) throw new Error("nothing-to-export");
  const safeName = String(conn.name || "").replace(/[\r\n]+/g, " ");
  const chunks = ["-- dsh-database export", "-- connection: " + safeName, ""];
  // The whole dump is assembled in memory and returned as a single response
  // body, so it needs a ceiling of its own: rows are already capped per table,
  // but a database with hundreds of tables still adds up. Passing the cap is
  // reported through `truncated`, which beats an out-of-memory kill that would
  // lose the entire export.
  let bytes = 0;
  let truncated = false;
  for (const table of tables) {
    // Stop before the accumulated dump outgrows what one response can carry.
    if (bytes >= EXPORT_BYTES_MAX) { truncated = true; break; }
    const handle = await sqlHandle(conn, table.database || conn.database);
    const qname = qualifyTable(conn.type, table.schema, table.name);
    chunks.push("-- table " + qname);
    if (conn.type === "mysql") {
      try {
        const create = await handle.query("SHOW CREATE TABLE " + qname, undefined, 1);
        const ddl = create.rows[0] && create.rows[0][1];
        if (ddl) chunks.push(String(ddl) + ";", "");
      } catch {}
    }
    // Bounded in the statement, not after the fact: `SELECT * FROM t` buffers
    // the whole table in the driver before the `EXPORT_ROWS` slice runs, so a
    // large table cost its full size in host memory to export 5000 rows of it.
    // Asking the server for one row past the cap keeps the existing truncation
    // signal intact. Use `queryRaw` when available so strings/buffers/dates are
    // not grid-truncated by `shapeCell` before `sqlLiteral` formats them.
    const queryFn = typeof handle.queryRaw === "function" ? handle.queryRaw.bind(handle) : handle.query.bind(handle);
    const data = await queryFn(
      boundedSelect(conn.type, "SELECT * FROM " + qname, EXPORT_ROWS),
      undefined,
      EXPORT_ROWS + 1,
      Math.max(0, EXPORT_BYTES_MAX - bytes),
    );
    if (data.truncated || data.cellsCut || data.rows.length > EXPORT_ROWS) truncated = true;
    const rows = data.rows.slice(0, EXPORT_ROWS);
    const cols = data.columns.map((col) => quoteIdent(conn.type, col)).join(", ");
    for (const row of rows) {
      const values = row.map((value) => sqlLiteral(conn.type, value)).join(", ");
      const line = "INSERT INTO " + qname + " (" + cols + ") VALUES (" + values + ");";
      // Counted as UTF-8, so a table of CJK text is measured by what it will
      // actually occupy rather than by its character count.
      const lineBytes = Buffer.byteLength(line, "utf8") + 1;
      if (bytes + lineBytes > EXPORT_BYTES_MAX) { truncated = true; break; }
      bytes += lineBytes;
      chunks.push(line);
      if (bytes >= EXPORT_BYTES_MAX) { truncated = true; break; }
    }
    if (bytes >= EXPORT_BYTES_MAX) break;
    chunks.push("");
  }
  const scope = path && path.table ? path.table : path && path.schema ? path.schema : path && path.database ? path.database : conn.name;
  return { filename: String(scope || "export") + ".sql", sql: chunks.join("\n"), truncated };
}

export async function importSql(conn, body) {
  if (conn.type === "redis") {
    const rawSql = typeof body.sql === "string" ? body.sql : "";
    if (rawSql !== "" && Buffer.byteLength(rawSql, "utf8") > IMPORT_BYTES_MAX) throw new Error("import-too-large");
    if (rawSql === "" && body.data !== undefined) {
      if (Buffer.byteLength(JSON.stringify(body.data), "utf8") > IMPORT_BYTES_MAX) throw new Error("import-too-large");
    }
    let parsed = body.data;
    if (rawSql.trim().charAt(0) === "{") {
      try {
        parsed = JSON.parse(rawSql);
      } catch {
        throw new Error("invalid-json");
      }
    }
    const db = parsed && parsed.db !== undefined ? Number(parsed.db) : Number(body.database || 0);
    const handle = await redisHandle(conn, db);
    const keys = parsed && Array.isArray(parsed.keys) ? parsed.keys : [];
    if (keys.length > IMPORT_STATEMENTS_MAX) throw new Error("import-too-many-statements");
    const BATCH = 1000;
    const CONCURRENCY = 16;
    let n = 0;
    let cursor = 0;
    let failed = false;
    const execTx = async (tx) => {
      const replies = await tx.exec();
      if (!Array.isArray(replies)) throw new Error("redis-tx-aborted");
      for (const entry of replies) {
        if (entry && entry[0]) throw entry[0];
      }
    };
    const runOne = async (item) => {
      if (item.type === "string" || item.type === undefined) {
        await handle.client.set(item.key, item.value == null ? "" : String(item.value));
      } else if (item.type === "hash" && item.value && typeof item.value === "object" && !Array.isArray(item.value)) {
        const entries = Object.entries(item.value);
        if (entries.length) {
          const tx = handle.client.multi();
          tx.del(item.key);
          for (let i = 0; i < entries.length; i += BATCH) {
            const slice = entries.slice(i, i + BATCH);
            const flat = [];
            for (const [k, v] of slice) flat.push(String(k), v == null ? "" : String(v));
            tx.hset(item.key, ...flat);
          }
          await execTx(tx);
        }
      } else if (item.type === "list" && Array.isArray(item.value) && item.value.length) {
        const tx = handle.client.multi();
        tx.del(item.key);
        for (let i = 0; i < item.value.length; i += BATCH) {
          tx.rpush(item.key, ...item.value.slice(i, i + BATCH).map(String));
        }
        await execTx(tx);
      } else if (item.type === "set" && Array.isArray(item.value) && item.value.length) {
        const tx = handle.client.multi();
        tx.del(item.key);
        for (let i = 0; i < item.value.length; i += BATCH) {
          tx.sadd(item.key, ...item.value.slice(i, i + BATCH).map(String));
        }
        await execTx(tx);
      } else if (item.type === "zset" && Array.isArray(item.value) && item.value.length) {
        const args = [];
        for (let i = 0; i + 1 < item.value.length; i += 2) {
          const score = Number(item.value[i + 1]);
          if (!Number.isFinite(score)) throw new Error("invalid-zset-score");
          args.push(String(score), String(item.value[i]));
        }
        if (args.length) {
          const tx = handle.client.multi();
          tx.del(item.key);
          for (let i = 0; i < args.length; i += BATCH * 2) {
            tx.zadd(item.key, ...args.slice(i, i + BATCH * 2));
          }
          await execTx(tx);
        }
      }
    };
    const worker = async () => {
      while (!failed && cursor < keys.length) {
        const item = keys[cursor++];
        if (!item || typeof item.key !== "string") continue;
        handle.touch?.();
        try {
          await runOne(item);
        } catch (error) {
          failed = true;
          throw error;
        }
        handle.touch?.();
        n += 1;
      }
    };
    const workers = [];
    for (let i = 0; i < Math.min(CONCURRENCY, keys.length); i += 1) workers.push(worker());
    await Promise.all(workers);
    return { ok: true, statements: n };
  }
  const handle = await sqlHandle(conn, body.database || conn.database);
  const text = body.sql || "";
  if (Buffer.byteLength(text, "utf8") > IMPORT_BYTES_MAX) throw new Error("import-too-large");
  const statements = splitSql(text, conn.type);
  if (statements.length === 0) throw new Error("empty-sql");
  if (statements.length > IMPORT_STATEMENTS_MAX) throw new Error("import-too-many-statements");
  // DROP/TRUNCATE are held back for an explicit second confirmation. The client
  // sends `confirmDestructive` only after showing the user exactly which
  // statements they are; an unacknowledged import of them runs nothing at all
  // rather than running them silently.
  const destructive = destructiveStatements(statements, conn.type);
  if (destructive.length > 0 && body.confirmDestructive !== true) {
    return { ok: false, needsConfirm: true, destructive, statements: 0 };
  }
  // One package, one transaction: a statement that fails mid-way rolls the whole
  // import back instead of leaving the database holding a prefix of the dump.
  let n = 0;
  await handle.transact(async (q) => {
    for (const stmt of statements) {
      try {
        await q(stmt);
      } catch (error) {
        // Everything so far has been rolled back; say how far it got and which
        // statement failed (truncated — a dump line can be megabytes).
        throw new Error("import-failed（已执行 " + n + " 条，已回滚）："
          + stmt.replace(/\s+/g, " ").slice(0, 80)
          + " —— " + safeMessage(error));
      }
      n += 1;
    }
  });
  return { ok: true, statements: n };
}

import { Buffer } from "node:buffer";

export const MAX_ROWS = 200;
export const PREVIEW_ROWS = 50;
export const EXPORT_ROWS = 5000;
// Import bounds. An import is the one route that runs attacker-shaped DDL/DML
// against a production database with no per-statement review, so it is capped
// in both statement count and total bytes: a 16 MB body of one-character
// statements would otherwise be tens of thousands of round trips.
export const IMPORT_STATEMENTS_MAX = 2000;
export const IMPORT_BYTES_MAX = 4 * 1024 * 1024;
// One export's total size. Rows are capped per table, but a database with many
// tables still adds up; the dump is assembled in memory and returned as a single
// response, so it is bounded below the import's own limit (a dump that could not
// be imported back would be a strange thing to produce).
export const EXPORT_BYTES_MAX = 4 * 1024 * 1024;
export const MAX_KEYS = 400;
export const MAX_CHILDREN = 2000;
export const MAX_SCHEMA_NAME = 200;
export const MAX_SCHEMAS = 200;
// Column-level rows one editor completion load may pull. Enough for a large
// application schema without turning the popup request into a full export.
export const MAX_COMPLETION_ROWS = 8000;

// Oracle only grew OFFSET/FETCH in 12.1. Unknown version (0) uses ROWNUM.
export const ORACLE_FETCH_MIN = 1201000000;

// PostgreSQL databases that exist on every fresh cluster but are almost never
// where a user keeps application data. `postgres` is the admin database the
// installer creates, `template1` is the source every `CREATE DATABASE` clones
// from, and `rdsadmin` is the management database AWS RDS provisions. Hiding
// them is opt-out: a connection can show them with `hideBuiltinDatabases:
// false`, and a database that legitimately chose the name `postgres` still
// appears (the cluster-side `datallowconn = false` on `template0` is what
// already keeps that one out).
export const PG_BUILTIN_DATABASES = new Set([
  "postgres",
  "template1",
  "rdsadmin",
]);

export function pgBuiltinDatabase(name) {
  return PG_BUILTIN_DATABASES.has(String(name || "").toLowerCase());
}

export function quoteIdent(type, name) {
  const value = String(name || "");
  if (value === "" || /[\0\n\r\\]/.test(value)) throw new Error("invalid-identifier");
  if (type === "mysql") return "`" + value.replace(/`/g, "``") + "`";
  return '"' + value.replace(/"/g, '""') + '"';
}

export function qualifyTable(type, schema, table) {
  if (schema) return quoteIdent(type, schema) + "." + quoteIdent(type, table);
  return quoteIdent(type, table);
}

function pad2(n) {
  return n < 10 ? "0" + n : String(n);
}

// IDEA-style local timestamp: yyyy-MM-dd HH:mm:ss (.SSS only when non-zero).
export function localDateTime(value) {
  if (Number.isNaN(value.getTime())) return String(value);
  const text = value.getFullYear() + "-" + pad2(value.getMonth() + 1) + "-" + pad2(value.getDate())
    + " " + pad2(value.getHours()) + ":" + pad2(value.getMinutes()) + ":" + pad2(value.getSeconds());
  const ms = value.getMilliseconds();
  return ms ? text + "." + String(ms).padStart(3, "0") : text;
}

// Longest cell value a grid will receive. Anything past this is cut with an
// ellipsis, so a producer that wants a trailing note ("… (N bytes total)") to
// survive must stay under it — see `MAX_STRING_BYTES` in engines/redis.js.
export const CELL_CHARS_MAX = 8000;

// node-oracledb hands a CLOB/BLOB back as a Lob stream. `JSON.stringify` on that
// stream is the object itself (`_events`, `_readableState`), not the payload,
// which is what a JSON body column was showing. Read a bounded slice here, then
// close the locator — an unread Lob holds the Oracle session, and this plugin
// shares one session across every later request.
const LOB_TEXT = new Set([2017, 2018]);
const LOB_BIN = new Set([2019, 2020]);

function lobKind(value) {
  if (!value || typeof value.getData !== "function") return "";
  const type = value.type;
  const num = typeof type === "number" ? type : type && type.num;
  const name = type && typeof type.name === "string" ? type.name : "";
  if (LOB_TEXT.has(num) || name === "DB_TYPE_CLOB" || name === "DB_TYPE_NCLOB") return "text";
  if (LOB_BIN.has(num) || name === "DB_TYPE_BLOB" || name === "DB_TYPE_BFILE") return "bin";
  if (value._readableState) return "text";
  return "";
}

async function closeLob(lob) {
  // `close()` is the call that actually releases the Oracle locator, and it
  // returns when that is done. `destroy()` is only a fallback; waiting on its
  // "close" event would hang if the object never emits one.
  if (typeof lob.close === "function") {
    try { await lob.close(); } catch {}
    return;
  }
  try { if (typeof lob.destroy === "function") lob.destroy(); } catch {}
}

// Grid cells only ever show a short hex prefix. The fetch-on-edit path passes
// a much higher `max` and is the only caller that should receive more.
const BIN_PREVIEW_BYTES = 64;

// How many bytes a binary preview at `max` renders. The note that follows a
// cut value counts against `max`, so the byte cap is derived from its length.
function binaryCap(total, max) {
  if (max > CELL_CHARS_MAX) {
    const noteLen = ("… (" + total + " bytes)").length;
    return Math.min(total, Math.max(1, Math.floor((max - noteLen - 2) / 2)));
  }
  return Math.min(total, BIN_PREVIEW_BYTES);
}

// `\x…` preview of a buffer, plus whether bytes were left behind. The caller
// gets that flag instead of having to guess from the trailing `…`.
function hexPreview(value, max) {
  const total = value.length;
  const cap = binaryCap(total, max);
  const hex = value.subarray(0, cap).toString("hex");
  if (total <= cap) return { value: "\\x" + hex, cut: false };
  return {
    value: "\\x" + hex + (max > CELL_CHARS_MAX ? "… (" + total + " bytes)" : "…"),
    cut: true,
  };
}

async function readLobCellInfo(value, max = CELL_CHARS_MAX) {
  const kind = lobKind(value);
  if (!kind) return { value, cut: false };
  const total = Number(value.length) || 0;
  try {
    if (!total) return { value: "", cut: false };
    if (kind === "bin") {
      const cap = binaryCap(total, max);
      const data = await value.getData(1, cap);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
      const cut = total > cap;
      const hex = buf.subarray(0, cap).toString("hex");
      return { value: "\\x" + hex + (cut ? "… (" + total + " bytes)" : ""), cut };
    }
    const data = await value.getData(1, Math.min(total, max));
    const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data == null ? "" : data);
    if (total <= max) return { value: text, cut: false };
    const note = "… (" + total + " chars)";
    return { value: text.slice(0, Math.max(0, max - note.length)) + note, cut: true };
  } catch (err) {
    return { value: "[LOB read error: " + String(err && err.message || err).slice(0, 80) + "]", cut: true };
  } finally {
    await closeLob(value);
  }
}

async function readLobCell(value, max = CELL_CHARS_MAX) {
  return (await readLobCellInfo(value, max)).value;
}

export async function closeLobs(rows) {
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    if (Array.isArray(row)) {
      for (let i = 0; i < row.length; i++) {
        if (lobKind(row[i])) await closeLob(row[i]);
      }
    } else if (row && typeof row === "object") {
      for (const key of Object.keys(row)) {
        if (lobKind(row[key])) await closeLob(row[key]);
      }
    }
  }
}

async function readLobRaw(value, maxBytes) {
  const kind = lobKind(value);
  if (!kind) return { value, cut: false, bytes: 0 };
  const total = Number(value.length) || 0;
  try {
    if (!total) return { value: kind === "bin" ? Buffer.alloc(0) : "", cut: false, bytes: 0 };
    if (maxBytes <= 0) return { value: kind === "bin" ? Buffer.alloc(0) : "", cut: true, bytes: 0 };
    if (kind === "bin") {
      const cap = Math.min(total, Math.max(1, Math.floor(maxBytes / 2)));
      const data = await value.getData(1, cap);
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
      const sliced = buf.length > cap ? buf.subarray(0, cap) : buf;
      return { value: sliced, cut: total > cap, bytes: sliced.length * 2 };
    }
    const cap = Math.min(total, maxBytes);
    const data = await value.getData(1, cap);
    const text = Buffer.isBuffer(data) ? data.toString("utf8") : String(data == null ? "" : data);
    return { value: text, cut: total > cap, bytes: Buffer.byteLength(text, "utf8") };
  } catch (err) {
    throw new Error("LOB read error: " + String(err && err.message || err).slice(0, 120), { cause: err });
  } finally {
    await closeLob(value);
  }
}

export async function materializeLobsRaw(rows, maxBytes = EXPORT_BYTES_MAX) {
  if (!Array.isArray(rows)) return { rows, cellsCut: false };
  const parsed = Number(maxBytes);
  let remaining = Number.isFinite(parsed) ? Math.max(0, parsed) : EXPORT_BYTES_MAX;
  let cellsCut = false;
  let curRow = 0;
  let curIdx = -1;
  let curKeys = null;
  try {
    for (curRow = 0; curRow < rows.length; curRow += 1) {
      const row = rows[curRow];
      if (Array.isArray(row)) {
        curKeys = null;
        for (curIdx = 0; curIdx < row.length; curIdx += 1) {
          if (!lobKind(row[curIdx])) continue;
          const out = await readLobRaw(row[curIdx], remaining);
          row[curIdx] = out.value;
          if (out.cut) cellsCut = true;
          remaining = Math.max(0, remaining - out.bytes);
        }
      } else if (row && typeof row === "object") {
        curKeys = Object.keys(row);
        for (curIdx = 0; curIdx < curKeys.length; curIdx += 1) {
          const key = curKeys[curIdx];
          if (!lobKind(row[key])) continue;
          const out = await readLobRaw(row[key], remaining);
          row[key] = out.value;
          if (out.cut) cellsCut = true;
          remaining = Math.max(0, remaining - out.bytes);
        }
      }
    }
  } catch (err) {
    const rest = rows.slice(curRow).map((row, idx) => {
      if (idx > 0) return row;
      if (Array.isArray(row)) return row.slice(curIdx + 1);
      if (row && typeof row === "object" && curKeys) {
        const obj = {};
        for (let k = curIdx + 1; k < curKeys.length; k += 1) obj[curKeys[k]] = row[curKeys[k]];
        return obj;
      }
      return null;
    });
    await closeLobs(rest);
    throw err;
  }
  return { rows, cellsCut };
}

function rawCellBytes(value) {
  if (value === null || value === undefined) return 4;
  if (lobKind(value)) return 0;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.length * 2 + 12;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (value instanceof Date) return 24;
  if (typeof value === "object") {
    try { return Buffer.byteLength(JSON.stringify(value), "utf8"); } catch { return 0; }
  }
  return String(value).length;
}

function rawRowBytes(row) {
  if (Array.isArray(row)) {
    let sum = 0;
    for (let i = 0; i < row.length; i += 1) sum += rawCellBytes(row[i]);
    return sum;
  }
  if (row && typeof row === "object") {
    let sum = 0;
    const keys = Object.keys(row);
    for (let i = 0; i < keys.length; i += 1) sum += rawCellBytes(row[keys[i]]);
    return sum;
  }
  return rawCellBytes(row);
}

// Bound raw driver rows by both row count and estimated UTF-8/SQL byte budget.
// Mirrors `materializeLobsRaw`'s `cellsCut` contract without grid-truncating cells.
export function capRawRows(list, cap, maxBytes = EXPORT_BYTES_MAX) {
  const maxRows = typeof cap === "number" ? cap : MAX_ROWS;
  const parsedBudget = maxBytes === undefined ? EXPORT_BYTES_MAX : Number(maxBytes);
  const budget = Number.isFinite(parsedBudget) ? Math.max(0, parsedBudget) : EXPORT_BYTES_MAX;
  const truncated = list.length > maxRows;
  const candidate = truncated ? list.slice(0, maxRows) : list;
  const rows = [];
  let used = 0;
  let cellsCut = false;
  for (let i = 0; i < candidate.length; i += 1) {
    const row = candidate[i];
    const rowBytes = rawRowBytes(row);
    if (used + rowBytes > budget) {
      cellsCut = true;
      break;
    }
    used += rowBytes;
    rows.push(row);
  }
  return { rows, truncated, cellsCut };
}

export async function materializeLobs(rows) {
  if (!Array.isArray(rows)) return rows;
  // Non-LOB cells are the overwhelming majority; check synchronously and only
  // await the few LOB values, instead of creating a promise per cell.
  for (const row of rows) {
    if (Array.isArray(row)) {
      for (let i = 0; i < row.length; i++) {
        if (lobKind(row[i])) row[i] = await readLobCell(row[i]);
      }
    } else if (row && typeof row === "object") {
      for (const key of Object.keys(row)) {
        if (lobKind(row[key])) row[key] = await readLobCell(row[key]);
      }
    }
  }
  return rows;
}

// One cell for the editor's fetch-on-edit path: the grid's copy was
// display-truncated, so the server re-reads this single value with a higher
// ceiling. `cut` reports whether even this read left data behind — the client
// must not treat that as the column's real text. The value is shaped exactly
// like `cell`, so the client gets a string (or null), never a driver object.
export async function materializeCell(value, maxChars) {
  const max = Number(maxChars) || CELL_CHARS_MAX;
  if (lobKind(value)) return readLobCellInfo(value, max);
  return shapeCell(value, max);
}

function shapeCell(value, max) {
  if (value === null || value === undefined) return { value: null, cut: false };
  if (typeof value === "string") {
    const cut = value.length > max;
    return { value: cut ? value.slice(0, max) + "…" : value, cut };
  }
  if (typeof value === "number" || typeof value === "boolean") return { value, cut: false };
  if (typeof value === "bigint") return { value: String(value), cut: false };
  if (value instanceof Date) return { value: localDateTime(value), cut: false };
  if (Buffer.isBuffer(value)) return hexPreview(value, max);
  try {
    const text = JSON.stringify(value);
    const cut = text.length > max;
    return { value: cut ? text.slice(0, max) + "…" : text, cut };
  } catch {
    const text = String(value);
    return { value: text.slice(0, 400), cut: text.length > 400 };
  }
}

export function cell(value, max = CELL_CHARS_MAX) {
  return shapeCell(value, max).value;
}

export function firstCell(row) {
  if (Array.isArray(row)) return row[0];
  if (row && typeof row === "object") {
    const keys = Object.keys(row);
    return keys.length ? row[keys[0]] : "";
  }
  return row;
}

// One-line label for a table comment shown beside the name in the tree.
// Catalogue text is often padded or split across lines; collapsing it keeps the
// row a single line. MySQL stores the literal "VIEW" as TABLE_COMMENT when the
// user never set one — that placeholder is not a comment.
export function catalogueComment(value, tableType) {
  if (value === null || value === undefined) return "";
  const text = String(value).replace(/\s+/g, " ").trim();
  if (tableType === "view" && text.toUpperCase() === "VIEW") return "";
  return text;
}

export function resultOf(columns, rawRows, truncated) {
  let cellsCut = false;
  const shape = (v) => {
    const out = shapeCell(v, CELL_CHARS_MAX);
    if (out.cut) cellsCut = true;
    return out.value;
  };
  const rows = rawRows.map((row) => {
    // Not `row.map(cell)`: map passes the column index as a second argument,
    // which `cell`'s `max` parameter would swallow as a per-column truncation.
    if (Array.isArray(row)) return row.map(shape);
    return columns.map((col) => shape(row[col]));
  });
  return { columns, rows, truncated: truncated === true, cellsCut, rowCount: rows.length };
}

// A statement that came back with no columns is a write or DDL, not an empty
// SELECT (those still have a field list). Keep the driver's affected-row count
// — 0 is a real result, not "missing" — and the verb when the driver knows it.
export function writeMeta(data, affected, command) {
  if (!data || (data.columns && data.columns.length)) return data;
  const out = { ...data };
  if (typeof affected === "number" && Number.isFinite(affected)) out.affected = affected;
  if (command) out.command = String(command).toUpperCase();
  return out;
}

// Leading verb of a statement, after comments and a wrapping CTE. Used when the
// driver does not report a command tag (MySQL, Oracle) so `UPDATE` is not shown
// as an empty query.
export function statementCommand(sql) {
  const text = stripSqlNoise(sql).replace(/;\s*$/, "").trim();
  if (!text) return "";
  if (/^with\s+/i.test(text)) {
    const keyword = cteMainKeyword(text);
    return keyword ? keyword.toUpperCase() : "";
  }
  const word = (text.match(/^([A-Za-z]+)/) || [])[1];
  return word ? word.toUpperCase() : "";
}

export function sqlLiteral(type, value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" && isFinite(value)) return String(value);
  if (typeof value === "bigint") return String(value);
  if (typeof value === "boolean") {
    if (type === "mysql" || type === "oracle") return value ? "1" : "0";
    return value ? "TRUE" : "FALSE";
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    const hex = buf.toString("hex");
    if (type === "postgres") return "'\\x" + hex + "'::bytea";
    if (type === "mysql") return "X'" + hex + "'";
    if (type === "oracle") return "HEXTORAW('" + hex.toUpperCase() + "')";
    return "'\\x" + hex + "'";
  }
  if (value instanceof Date) {
    if (type === "oracle" && !Number.isNaN(value.getTime())) {
      return "TIMESTAMP '" + localDateTime(value) + "'";
    }
    const text = Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
    return "'" + text.replace(/'/g, "''") + "'";
  }
  let text;
  if (typeof value === "object") {
    try { text = JSON.stringify(value); } catch { text = String(value); }
  } else {
    text = String(value);
  }
  // MySQL (unless NO_BACKSLASH_ESCAPES is set, which cannot be assumed) reads
  // `\'` inside a single-quoted string as an escaped quote. Doubling only `'`
  // lets a stored value like `abc\` swallow the closing quote and leak into the
  // rest of the statement. Escaping the backslashes themselves first keeps the
  // doubling authoritative. The other engines treat a backslash as an ordinary
  // character, so they keep the doubling-only form.
  if (type === "mysql") {
    return "'" + text.replace(/\\/g, "\\\\").replace(/'/g, "''") + "'";
  }
  return "'" + text.replace(/'/g, "''") + "'";
}

export function ph(type, index) {
  if (type === "postgres") return "$" + index;
  if (type === "oracle") return ":" + index;
  return "?";
}

export function schemaNamesOf(row) {
  const raw = row && row.schemas;
  const list = Array.isArray(raw) ? raw : (typeof raw === "string" ? raw.split(",") : []);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const name = String(item == null ? "" : item).trim().slice(0, MAX_SCHEMA_NAME);
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= MAX_SCHEMAS) break;
  }
  return out;
}

// null = unrestricted; otherwise case-insensitive name set.
//
// SCOPE: this is a *display* filter for the tree, not an access control. It is
// consulted only by the engines' `children` enumeration, so it decides which
// schemas the sidebar lists. It deliberately does not gate `previewTable`,
// `describeTable`, `updateRows` or `runQuery`: the user holds working
// credentials for this database and the SQL console exists precisely to run
// arbitrary statements, so a schema filter that also blocked `SELECT … FROM
// other_schema.t` would be trivially bypassed and would only create a false
// sense of confinement. The client copy says the same thing ("显示" / "limit
// the tree"). If real confinement is ever wanted it belongs on the database
// side, as a role with no grants outside the intended schemas.
export function schemaFilterOf(conn) {
  const names = schemaNamesOf(conn);
  return names.length ? new Set(names.map((name) => name.toLowerCase())) : null;
}

export function schemaAllowed(conn, name) {
  const filter = schemaFilterOf(conn);
  if (!filter) return true;
  return filter.has(String(name == null ? "" : name).toLowerCase());
}

// Whether the statement returns rows, and can therefore be wrapped in a derived
// table to bound it.
//
// A bare `SELECT` is the obvious case, but two others return rows just as well
// and used to slip past every "is this a query?" test here:
//   - a CTE:        `WITH x AS (…) SELECT …`   (and `WITH RECURSIVE`)
//   - a parenthesised union: `(SELECT 1) UNION (SELECT 2)`
// Both are ordinary things to type in a SQL console, so leaving them out meant
// the very queries most likely to be large were the ones left unbounded.
//
// Deliberately conservative: anything that does not clearly begin a
// row-returning statement is reported as false, because the alternative —
// wrapping a statement that cannot be wrapped — is a syntax error on the user's
// own query.
function stripLeadingComments(sql) {
  let text = String(sql || "");
  for (;;) {
    const trimmed = text.trimStart();
    if (trimmed.startsWith("--") || trimmed.startsWith("#")) {
      const nl = trimmed.indexOf("\n");
      text = nl < 0 ? "" : trimmed.slice(nl + 1);
      continue;
    }
    if (trimmed.startsWith("/*")) {
      let depth = 1;
      let i = 2;
      while (i < trimmed.length && depth > 0) {
        if (trimmed[i] === "/" && trimmed[i + 1] === "*") { depth += 1; i += 2; continue; }
        if (trimmed[i] === "*" && trimmed[i + 1] === "/") { depth -= 1; i += 2; continue; }
        i += 1;
      }
      if (depth > 0) return "";
      text = trimmed.slice(i);
      continue;
    }
    return trimmed;
  }
}

/** Skip balanced `WITH [RECURSIVE] cte AS (...), cte2 AS (...)` prefix and return the first keyword of the main statement. */
function cteMainKeyword(stripped) {
  const s = stripped.trim();
  const head = /^with\s+(?:recursive\s+)?/i.exec(s);
  if (!head) return "";
  let i = head[0].length;
  const skipWs = () => { while (i < s.length && /\s/.test(s[i])) i += 1; };
  const skipIdent = () => {
    skipWs();
    if (i >= s.length) return false;
    const ch = s[i];
    if (ch === '"' || ch === "`" || ch === "[") {
      const end = ch === "[" ? "]" : ch;
      i += 1;
      while (i < s.length) {
        if (s[i] === end) {
          i += 1;
          if (s[i] === end) { i += 1; continue; }
          return true;
        }
        i += 1;
      }
      return false;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(s.slice(i));
    if (!m) return false;
    i += m[0].length;
    return true;
  };
  const skipParens = () => {
    skipWs();
    if (s[i] !== "(") return false;
    let depth = 0;
    while (i < s.length) {
      if (s[i] === "(") depth += 1;
      else if (s[i] === ")") {
        depth -= 1;
        if (depth === 0) { i += 1; return true; }
      }
      i += 1;
    }
    return false;
  };
  for (;;) {
    if (!skipIdent()) return "";
    skipWs();
    if (s[i] === "(" && !skipParens()) return "";
    skipWs();
    const asMatch = /^as\b(?:\s+(?:not\s+)?materialized\b)?/i.exec(s.slice(i));
    if (!asMatch) return "";
    i += asMatch[0].length;
    if (!skipParens()) return "";
    skipWs();
    if (s[i] === ",") { i += 1; continue; }
    const kw = /^([A-Za-z]+)/.exec(s.slice(i));
    return kw ? kw[1] : "";
  }
}

export function looksLikeSelect(sql) {
  const text = stripLeadingComments(sql);
  if (/^select\b/i.test(text)) return true;
  // `WITH [RECURSIVE] name [(cols)] AS [NOT MATERIALIZED] ( … )` then the body.
  if (/^with\s+(recursive\s+)?[A-Za-z_"`\[]/i.test(text)) {
    // Walk all CTEs with balanced parentheses so multi-CTE writes like
    // `WITH a AS (...), b AS (...) DELETE FROM t` are not misclassified as SELECT.
    const keyword = cteMainKeyword(stripSqlNoise(text, "postgres"));
    return !keyword || /^(select|values|table)$/i.test(keyword);
  }
  // A leading parenthesised SELECT.
  if (/^\(\s*select\b/i.test(text)) return true;
  return false;
}

// Drop comments and string literals so LIMIT inside a comment is not a real bound.
// Identifiers stay: PG/Oracle use ", MySQL uses `.
export function stripSqlNoise(sql, type) {
  const text = String(sql || "");
  const mysql = type === "mysql";
  const postgres = type === "postgres";
  const oracle = type === "oracle";
  let out = "";
  let quote = "";
  let identQuote = "";
  let dollar = "";
  let qClose = "";
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (dollar) {
      if (text.startsWith(dollar, i)) {
        i += dollar.length - 1;
        dollar = "";
        out += " ";
      }
      continue;
    }
    if (qClose) {
      if (ch === qClose && text[i + 1] === "'") {
        i += 1;
        qClose = "";
        out += " ";
      }
      continue;
    }
    if (identQuote) {
      out += ch;
      if (ch === identQuote) {
        if (text[i + 1] === identQuote) { out += text[i + 1]; i += 1; continue; }
        identQuote = "";
      }
      continue;
    }
    if (quote) {
      if (mysql && ch === "\\") { i += 1; continue; }
      if (ch === quote) {
        if (text[i + 1] === quote) { i += 1; continue; }
        quote = "";
      }
      continue;
    }
    if (postgres && ch === "$") {
      const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
      if (m) {
        dollar = m[0];
        i += dollar.length - 1;
        continue;
      }
    }
    if (oracle && (ch === "q" || ch === "Q" || ch === "n" || ch === "N")) {
      const prev = i > 0 ? text[i - 1] : "";
      if (!/[A-Za-z0-9_$#]/.test(prev)) {
        const m = /^(?:[nN])?[qQ]'([^\s])/.exec(text.slice(i));
        if (m) {
          qClose = Q_CLOSE[m[1]] || m[1];
          i += m[0].length - 1;
          continue;
        }
      }
    }
    if (ch === "'" || (mysql && ch === '"')) { quote = ch; continue; }
    if ((!mysql && ch === '"') || (mysql && ch === "`")) { identQuote = ch; out += ch; continue; }
    if ((ch === "-" && text[i + 1] === "-") || (mysql && ch === "#")) {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += " ";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      // MySQL executes /*! ... */ and /*!50000 ... */. MariaDB also executes
      // /*M! ... */ and /*M!100100 ... */. Stripping either hid DROP/TRUNCATE
      // from destructiveStatements while the server still ran it.
      const maria = text[i + 2] === "M" || text[i + 2] === "m";
      const executable = mysql && (text[i + 2] === "!" || (maria && text[i + 3] === "!"));
      i += executable && maria ? 4 : 2;
      if (executable) {
        if (text[i] === "!") i += 1;
        while (i < text.length && /\d/.test(text[i])) i += 1;
      }
      const bodyStart = i;
      if (postgres) {
        // PostgreSQL supports nested /* /* ... */ */ block comments.
        let depth = 1;
        while (i < text.length && depth > 0) {
          if (text[i] === "/" && text[i + 1] === "*") { depth += 1; i += 2; continue; }
          if (text[i] === "*" && text[i + 1] === "/") { depth -= 1; i += 2; continue; }
          i += 1;
        }
        i -= 1;
        out += " ";
        continue;
      }
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      if (executable) out += " " + stripSqlNoise(text.slice(bodyStart, i), type) + " ";
      // The loop increment steps off the closing "/". Leaving it in made a
      // comment-only script look like a statement.
      if (text[i] === "*" && text[i + 1] === "/") i += 1;
      if (!executable) out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

// Length-preserving mask of strings, comments, and parenthesised bodies so
// regex matches on top-level trailing clauses map 1:1 back into `sql`.
function maskTopLevelPreserveLength(sql, type) {
  const text = String(sql || "");
  const mysql = type === "mysql";
  const postgres = type === "postgres";
  const oracle = type === "oracle";
  const chars = text.split("");
  const blankRange = (from, to) => {
    for (let j = from; j < to && j < chars.length; j += 1) chars[j] = " ";
  };
  let quote = "";
  let identQuote = "";
  let dollar = "";
  let qClose = "";
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (dollar) {
      if (text.startsWith(dollar, i)) {
        blankRange(i, i + dollar.length);
        i += dollar.length - 1;
        dollar = "";
      } else {
        chars[i] = " ";
      }
      continue;
    }
    if (qClose) {
      chars[i] = " ";
      if (ch === qClose && text[i + 1] === "'") {
        chars[i + 1] = " ";
        i += 1;
        qClose = "";
      }
      continue;
    }
    if (identQuote) {
      if (depth > 0) chars[i] = " ";
      if (ch === identQuote) {
        if (text[i + 1] === identQuote) {
          if (depth > 0) chars[i + 1] = " ";
          i += 1;
          continue;
        }
        identQuote = "";
      }
      continue;
    }
    if (quote) {
      chars[i] = " ";
      if (mysql && ch === "\\") {
        if (i + 1 < chars.length) chars[i + 1] = " ";
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (text[i + 1] === quote) {
          if (i + 1 < chars.length) chars[i + 1] = " ";
          i += 1;
          continue;
        }
        quote = "";
      }
      continue;
    }
    if (postgres && ch === "$") {
      const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
      if (m) {
        dollar = m[0];
        blankRange(i, i + dollar.length);
        i += dollar.length - 1;
        continue;
      }
    }
    if (oracle && (ch === "q" || ch === "Q" || ch === "n" || ch === "N")) {
      const prev = i > 0 ? text[i - 1] : "";
      if (!/[A-Za-z0-9_$#]/.test(prev)) {
        const m = /^(?:[nN])?[qQ]'([^\s])/.exec(text.slice(i));
        if (m) {
          qClose = Q_CLOSE[m[1]] || m[1];
          blankRange(i, i + m[0].length);
          i += m[0].length - 1;
          continue;
        }
      }
    }
    if (ch === "'") { quote = "'"; chars[i] = " "; continue; }
    if (ch === '"' || (mysql && ch === "`")) {
      identQuote = ch;
      if (depth > 0) chars[i] = " ";
      continue;
    }
    if (ch === "-" && text[i + 1] === "-") {
      const end = text.indexOf("\n", i);
      const to = end < 0 ? text.length : end;
      blankRange(i, to);
      i = to - 1;
      continue;
    }
    if (mysql && ch === "#") {
      const end = text.indexOf("\n", i);
      const to = end < 0 ? text.length : end;
      blankRange(i, to);
      i = to - 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      i += 2;
      if (postgres) {
        let cdepth = 1;
        while (i < text.length && cdepth > 0) {
          if (text[i] === "/" && text[i + 1] === "*") { cdepth += 1; i += 2; continue; }
          if (text[i] === "*" && text[i + 1] === "/") { cdepth -= 1; i += 2; continue; }
          i += 1;
        }
        blankRange(start, i);
        i -= 1;
        continue;
      }
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      const to = text[i] === "*" && text[i + 1] === "/" ? i + 2 : i;
      blankRange(start, to);
      i = to - 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (depth > 0) chars[i] = " ";
  }
  return chars.join("");
}

function maskParenBodies(stripped, type) {
  const mysql = type === "mysql";
  let out = "";
  let identQuote = "";
  let depth = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (identQuote) {
      out += depth > 0 ? " " : ch;
      if (ch === identQuote) {
        if (stripped[i + 1] === identQuote) {
          out += depth > 0 ? " " : stripped[i + 1];
          i += 1;
          continue;
        }
        identQuote = "";
      }
      continue;
    }
    if (ch === '"' || (mysql && ch === "`")) {
      identQuote = ch;
      out += depth > 0 ? " " : ch;
      continue;
    }
    if (ch === "(") {
      depth += 1;
      out += ch;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth -= 1;
      out += ch;
      continue;
    }
    out += depth > 0 ? " " : ch;
  }
  return out;
}

const LOCK_CLAUSE_SRC = "\\s+for\\s+(?:update|share)(?:\\s+(?:nowait|skip\\s+locked))?";
const TAIL_LOCK_RE_SRC = "(?:" + LOCK_CLAUSE_SRC + ")?$";
const FETCH_TAIL_RE = new RegExp(
  "(?:\\boffset\\s+(?:\\d+|\\?|\\$\\d+)\\s+rows?\\s+)?\\bfetch\\s+(?:first|next)(?:\\s+(\\d+|\\?|\\$\\d+))?(?:\\s+(percent))?\\s+rows?\\s+(?:only|with\\s+ties)(" + LOCK_CLAUSE_SRC + ")?$",
  "id",
);
const LIMIT_COMMA_TAIL_RE = new RegExp("\\blimit\\s+\\d+\\s*,\\s*(\\d+)" + TAIL_LOCK_RE_SRC, "id");
const LIMIT_TAIL_RE = new RegExp(
  "\\blimit\\s+(\\d+|all|\\?|\\$\\d+)(?:\\s+offset\\s+(?:\\d+|\\?|\\$\\d+))?" + TAIL_LOCK_RE_SRC,
  "id",
);
const OFFSET_ONLY_TAIL_RE = new RegExp(
  "\\boffset\\s+(?:\\d+|\\?|\\$\\d+)\\s+rows?(" + LOCK_CLAUSE_SRC + ")?$",
  "id",
);

function matchTrailingPageClause(maskedText) {
  const trimmed = String(maskedText || "").replace(/[\s;]+$/, "");
  let m = FETCH_TAIL_RE.exec(trimmed);
  if (m) {
    const span = m.indices && m.indices[1];
    const lockSpan = m.indices && m.indices[3];
    return {
      kind: "fetch",
      percent: Boolean(m[2]),
      count: m[1] || "",
      countStart: span ? span[0] : -1,
      countEnd: span ? span[1] : -1,
      lockStart: lockSpan ? lockSpan[0] : -1,
    };
  }
  m = LIMIT_COMMA_TAIL_RE.exec(trimmed);
  if (m) {
    const span = m.indices && m.indices[1];
    return {
      kind: "limit-comma",
      percent: false,
      count: m[1],
      countStart: span ? span[0] : -1,
      countEnd: span ? span[1] : -1,
      lockStart: -1,
    };
  }
  m = LIMIT_TAIL_RE.exec(trimmed);
  if (m) {
    const span = m.indices && m.indices[1];
    return {
      kind: "limit",
      percent: false,
      count: m[1],
      countStart: span ? span[0] : -1,
      countEnd: span ? span[1] : -1,
      lockStart: -1,
    };
  }
  m = OFFSET_ONLY_TAIL_RE.exec(trimmed);
  if (m) {
    const lockSpan = m.indices && m.indices[1];
    return {
      kind: "offset-only",
      percent: false,
      count: "",
      countStart: -1,
      countEnd: -1,
      lockStart: lockSpan ? lockSpan[0] : -1,
    };
  }
  return null;
}

export function alreadyPaged(sql, type) {
  const text = maskParenBodies(stripSqlNoise(sql, type), type);
  return matchTrailingPageClause(text) !== null;
}

export function unquoteIdent(value) {
  return String(value || "").replace(/^["`]|["`]$/g, "");
}

// Simple single-table SELECT → { schema, table }; null if the rows cannot map back.
export function writableTarget(conn, sql, defaultSchema) {
  const text = stripSqlNoise(sql, conn.type).replace(/;\s*$/, "").trim();
  if (!/^select\b/i.test(text)) return null;
  if (/\b(join|group\s+by|having|distinct|union|intersect|except|over\s*\(|\bwith\b)/i.test(text)) return null;
  if (/\bfrom\s*\(/i.test(text)) return null;
  if ((text.match(/\bselect\b/gi) || []).length > 1) return null;
  const ident = "(\"[^\"]+\"|`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)";
  const m = new RegExp("\\bfrom\\s+" + ident + "(?:\\s*\\.\\s*" + ident + ")?", "i").exec(text);
  if (!m) return null;
  const fromTail = text.slice(m.index + m[0].length).split(/\bwhere\b|\border\b|\blimit\b|\boffset\b/i)[0];
  if (fromTail.includes(",")) return null;
  const fold = (raw) => {
    if (!raw) return "";
    if (/^["`]/.test(raw)) return unquoteIdent(raw);
    if (conn.type === "oracle") return raw.toUpperCase();
    if (conn.type === "postgres") return raw.toLowerCase();
    return raw;
  };
  const first = fold(m[1]);
  const second = fold(m[2]);
  if (second) return { schema: first, table: second };
  if (conn.type === "oracle") return { schema: String(defaultSchema || ""), table: first };
  return {
    schema: conn.type === "postgres" ? "public" : (conn.database || ""),
    table: first,
  };
}

// A PL/SQL block is one Oracle statement. Semicolons inside it belong to
// the block; only the final END; (or a SQL*Plus "/" line) ends it. q'[...]'
// alternative quotes hide semicolons the same way a normal string does.
// Procedures, functions, packages and type bodies are blocks: semicolons
// inside them do not end the statement. A plain CREATE TYPE / LIBRARY ends at
// the first semicolon. A trigger is a block only when it has a PL/SQL body;
// `CREATE TRIGGER ... CALL proc` is one SQL statement.
const PLSQL_BLOCK_RE = /^create(?:\s+or\s+replace)?(?:\s+(?:editionable|noneditionable|force))?\s+(?:procedure|function|package(?:\s+body)?|type\s+body)$/i;
const PLSQL_TRIGGER_RE = /^create(?:\s+or\s+replace)?(?:\s+(?:editionable|noneditionable|force))?\s+trigger$/i;
const PLSQL_EXEC_RE = /^create(?:\s+or\s+replace)?(?:\s+(?:editionable|noneditionable|force))?\s+(?:procedure|function|package(?:\s+body)?|type\s+body)\b/i;
const TRIGGER_EXEC_RE = /^create(?:\s+or\s+replace)?(?:\s+(?:editionable|noneditionable|force))?\s+trigger\b/i;
const Q_CLOSE = { "[": "]", "{": "}", "(": ")", "<": ">" };

export function isOraclePlsql(sql) {
  const text = stripSqlNoise(String(sql || ""), "oracle").trim();
  if (/^(declare|begin)\b/i.test(text)) return true;
  if (PLSQL_EXEC_RE.test(text)) return true;
  if (TRIGGER_EXEC_RE.test(text)) return /\b(?:begin|declare)\b/i.test(text);
  return false;
}

// What the driver should receive. Plain SQL loses one trailing semicolon
// (node-oracledb rejects it). A PL/SQL block must keep the semicolon after END.
export function statementForExecute(type, sql) {
  const text = String(sql || "").trim();
  if (type === "oracle" && isOraclePlsql(text)) return text.replace(/\/\s*$/, "").trim();
  return text.replace(/;\s*$/, "").trim();
}

function headerKind(words) {
  const text = words.join(" ");
  const lower = text.toLowerCase();
  if (lower === "declare" || lower === "begin") return "block";
  if (PLSQL_BLOCK_RE.test(text)) return "block";
  if (PLSQL_TRIGGER_RE.test(text)) return "trigger";
  return "";
}

function isSlashLine(src, index) {
  if (src[index] !== "/") return false;
  for (let p = index - 1; p >= 0 && src[p] !== "\n"; p -= 1) {
    if (src[p] !== " " && src[p] !== "\t" && src[p] !== "\r") return false;
  }
  for (let n = index + 1; n < src.length && src[n] !== "\n"; n += 1) {
    if (src[n] !== " " && src[n] !== "\t" && src[n] !== "\r") return false;
  }
  return true;
}

// Split a script into statements on `;`, respecting the dialect's literal
// syntax. Only MySQL reads `\'` as an escaped quote (standard_conforming_strings
// makes a backslash ordinary in PostgreSQL, and Oracle agrees), so elsewhere an
// unterminated `'a\'; ...'` literal must stay closed over its `;`. PostgreSQL
// additionally dollar-quotes bodies (`$$…$$`, `$tag$…$tag$`) whose contents are
// never split. MySQL backtick identifiers are quotes. Oracle q'/nq' quotes and
// PL/SQL blocks (DECLARE/BEGIN, CREATE PROCEDURE/FUNCTION/PACKAGE/TYPE BODY,
// and CREATE TRIGGER with a BEGIN/DECLARE body) stay one statement. CREATE TYPE,
// CREATE LIBRARY and `CREATE TRIGGER ... CALL` end at `;`. A line that is only
// `/` ends a block and is not sent.
export function splitSql(text, dialect) {
  return splitSqlSpans(text, dialect).map((span) => span.text);
}

// One statement and where it sits in `text` (JS string offsets, `;` excluded
// except on an Oracle block, whose `END;` is part of the statement).
export function splitSqlSpans(text, dialect) {
  const out = [];
  let cur = "";
  // Source index of `cur[0]`. Set on the first character of a segment.
  let segFrom = 0;
  let i = 0;
  let quote = "";
  let dollar = "";
  let qClose = "";
  let lineComment = false;
  let blockDepth = 0;
  let word = "";
  let plsql = false;
  let triggerPending = false;
  let ready = false;
  let headerOpen = true;
  let statementPos = true;
  let afterEnd = "";
  let paren = 0;
  const header = [];
  const stack = [];
  const src = String(text || "");
  // The pre-dialect behaviour treated `\` as an escape everywhere, so an
  // unspecified dialect keeps that legacy (MySQL-compatible) reading.
  const escapes = dialect !== "postgres" && dialect !== "oracle";
  const ident = (ch) => /[A-Za-z0-9_$#]/.test(ch || "");
  const space = (ch) => ch === " " || ch === "\n" || ch === "\r" || ch === "\t";
  const dollarTag = () => (/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(src.slice(i)) || [""])[0];
  const reset = () => {
    cur = "";
    word = "";
    plsql = false;
    triggerPending = false;
    ready = false;
    headerOpen = true;
    statementPos = true;
    afterEnd = "";
    paren = 0;
    header.length = 0;
    stack.length = 0;
  };
  const take = (chunk, at) => {
    if (cur === "") segFrom = at;
    cur += chunk;
  };
  const push = () => {
    const raw = cur;
    const lead = raw.length - raw.trimStart().length;
    const trail = raw.length - raw.trimEnd().length;
    let stmt = raw.trim();
    if (!stmt) return;
    if (dialect === "oracle" && isOraclePlsql(stmt) && !/;\s*$/.test(stmt)) stmt += ";";
    if (stripSqlNoise(stmt, dialect).trim() === "") return;
    out.push({ text: stmt, from: segFrom + lead, to: segFrom + raw.length - trail });
  };
  const popFrame = (kind) => {
    if (stack[stack.length - 1] === kind) stack.pop();
  };
  const resolveEnd = () => {
    const top = stack[stack.length - 1];
    let closed = false;
    if (top === "case-expr") stack.pop();
    else if (top === "begin") {
      stack.pop();
      closed = stack.length === 0;
    } else if (!top) closed = true;
    afterEnd = "";
    if (closed) ready = true;
  };
  const absorb = (raw) => {
    const w = raw.toLowerCase();
    if (afterEnd === "end") {
      if (w === "if" || w === "loop" || w === "case") {
        popFrame(w === "case" ? "case-stmt" : w);
        afterEnd = "";
        statementPos = true;
        return;
      }
      afterEnd = "label";
      return;
    }
    if (afterEnd === "label") return;
    if (w === "end") {
      afterEnd = "end";
      return;
    }
    if (w === "begin") {
      stack.push("begin");
      statementPos = true;
      return;
    }
    if (w === "loop") {
      stack.push("loop");
      statementPos = true;
      return;
    }
    if (w === "if" && statementPos && paren === 0) {
      stack.push("if");
      statementPos = false;
      return;
    }
    if (w === "case") {
      stack.push(paren === 0 && statementPos ? "case-stmt" : "case-expr");
      statementPos = false;
      return;
    }
    if ((w === "then" || w === "else" || w === "elsif") && paren === 0) {
      statementPos = stack[stack.length - 1] !== "case-expr";
      return;
    }
    if (paren === 0) statementPos = false;
  };
  const flushWord = () => {
    if (!word) return;
    const w = word;
    word = "";
    if (dialect !== "oracle") return;
    if (!plsql && !triggerPending && headerOpen) {
      header.push(w);
      const kind = headerKind(header);
      if (kind === "block") plsql = true;
      else if (kind === "trigger") triggerPending = true;
      else if (header.length === 1 && !/^(create|declare|begin)$/i.test(w)) headerOpen = false;
      else if (header.length > 8) headerOpen = false;
    }
    if (!plsql && triggerPending && /^(begin|declare)$/i.test(w)) plsql = true;
    if (plsql) absorb(w);
  };
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (lineComment) {
      take(ch, i);
      if (ch === "\n") lineComment = false;
      i += 1;
      continue;
    }
    if (blockDepth > 0) {
      take(ch, i);
      if (dialect === "postgres" && ch === "/" && next === "*") {
        take(next, i + 1);
        i += 2;
        blockDepth += 1;
        continue;
      }
      if (ch === "*" && next === "/") {
        take(next, i + 1);
        i += 2;
        blockDepth -= 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (dollar) {
      if (src.startsWith(dollar, i)) {
        take(dollar, i);
        i += dollar.length;
        dollar = "";
        continue;
      }
      take(ch, i);
      i += 1;
      continue;
    }
    if (qClose) {
      if (ch === qClose && next === "'") {
        take(ch + next, i);
        i += 2;
        qClose = "";
        continue;
      }
      take(ch, i);
      i += 1;
      continue;
    }
    if (quote) {
      if (escapes && quote !== "`" && ch === "\\") {
        take(ch + (next || ""), i);
        i += 2;
        continue;
      }
      take(ch, i);
      if (ch === quote) quote = "";
      i += 1;
      continue;
    }
    if ((ch === "-" && next === "-") || (dialect === "mysql" && ch === "#")) {
      flushWord();
      take(ch, i);
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      flushWord();
      take(ch + next, i);
      blockDepth = 1;
      i += 2;
      continue;
    }
    if (dialect === "postgres" && ch === "$") {
      const tag = dollarTag();
      if (tag) {
        flushWord();
        dollar = tag;
        take(tag, i);
        i += tag.length;
        continue;
      }
    }
    if (dialect === "oracle" && !word && /^(?:[nN])?[qQ]'/.test(src.slice(i))) {
      const opener = /^(?:[nN])?[qQ]'/.exec(src.slice(i))[0];
      const open = src[i + opener.length];
      if (open && !space(open)) {
        flushWord();
        qClose = Q_CLOSE[open] || open;
        take(opener + open, i);
        i += opener.length + 1;
        continue;
      }
    }
    if (dialect === "oracle" && ch === "/" && isSlashLine(src, i)) {
      flushWord();
      if (afterEnd) resolveEnd();
      if (cur.trim()) push();
      reset();
      while (i < src.length && src[i] !== "\n") i += 1;
      if (src[i] === "\n") i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || (dialect === "mysql" && ch === "`")) {
      flushWord();
      quote = ch;
      take(ch, i);
      i += 1;
      continue;
    }
    if (ident(ch)) {
      word += ch;
      take(ch, i);
      i += 1;
      continue;
    }
    flushWord();
    if (ch === ";") {
      if (plsql && paren > 0 && afterEnd) {
        if (stack[stack.length - 1] === "case-expr") stack.pop();
        afterEnd = "";
      } else if (plsql && afterEnd && paren === 0) resolveEnd();
      if (plsql) {
        take(";", i);
        if (ready && paren === 0) {
          push();
          reset();
        } else if (paren === 0) statementPos = true;
      } else {
        push();
        reset();
      }
      i += 1;
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") {
      if (afterEnd) {
        if (stack[stack.length - 1] === "case-expr") stack.pop();
        afterEnd = "";
      }
      if (paren > 0) paren -= 1;
    } else if (afterEnd && !space(ch)) resolveEnd();
    take(ch, i);
    i += 1;
  }
  flushWord();
  if (afterEnd) resolveEnd();
  if (cur.trim()) push();
  return out;
}

// `-- @dsh-connection` / `-- datasource:` lines a .sql file may start with.
// Same prefix `stripSqlFileHeader` drops on the client, so a caret measured in
// the editor buffer still lands on the statement after the header is removed.
const SQL_FILE_HEADER_RE = /^(?:--\s*(?:@(?:dsh-)?connection|datasource|data\s*source|数据源)[^\r\n]*\r?\n)+/i;

export function leadingSqlHeaderLength(sql) {
  const match = SQL_FILE_HEADER_RE.exec(String(sql || ""));
  return match ? match[0].length : 0;
}

// The statement a caret at `offset` runs. The one that contains it; otherwise
// the previous one when only whitespace separates them (caret on `;`, or on
// the blank line under it); otherwise the next one.
export function statementAt(text, offset, dialect) {
  const src = String(text || "");
  const at = Math.max(0, Math.min(Math.trunc(Number(offset) || 0), src.length));
  const all = splitSqlSpans(src, dialect);
  const hit = all.find((span) => span.from <= at && at <= span.to);
  if (hit) return hit;
  let prev = null;
  for (let n = all.length - 1; n >= 0; n -= 1) {
    if (all[n].to <= at) { prev = all[n]; break; }
  }
  let next = null;
  for (let n = 0; n < all.length; n += 1) {
    if (all[n].from > at) { next = all[n]; break; }
  }
  if (prev && next) {
    const blanks = src.slice(prev.to, at).split("\n").length - 1;
    return blanks <= 1 ? prev : next;
  }
  return prev || next || null;
}

// What Execute runs. A selection (`from < to`) is split on its own, so only
// that text runs. A caret runs the one statement it sits on.
export function statementsForRun(text, from, to, dialect) {
  const src = String(text || "");
  const lo = Number.isFinite(from) ? from : 0;
  const hi = Number.isFinite(to) ? to : lo;
  const a = Math.max(0, Math.min(Math.trunc(Math.min(lo, hi)), src.length));
  const b = Math.max(a, Math.min(Math.trunc(Math.max(lo, hi)), src.length));
  if (a < b) {
    return splitSqlSpans(src.slice(a, b), dialect).map((span) => ({
      text: span.text,
      from: span.from + a,
      to: span.to + a,
    }));
  }
  const one = statementAt(src, a, dialect);
  return one ? [one] : [];
}

// Statements a file run executes, with offsets in the editor buffer (the
// leading connection header is added back). Omit `from`/`to` to run the
// whole script; those spans sit in the text that was passed in.
export function scriptStatementSpans(sql, from, to, dialect) {
  const text = String(sql || "");
  if (!Number.isFinite(from) || !Number.isFinite(to)) return splitSqlSpans(text, dialect);
  const header = leadingSqlHeaderLength(text);
  const body = text.slice(header);
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  const a = Math.max(0, Math.trunc(lo) - header);
  const b = Math.max(0, Math.trunc(hi) - header);
  return statementsForRun(body, a, b, dialect).map((span) => ({
    text: span.text,
    from: span.from + header,
    to: span.to + header,
  }));
}

export function scriptStatements(sql, from, to, dialect) {
  return scriptStatementSpans(sql, from, to, dialect).map((span) => span.text);
}

// Move gutter marks across an edit. A mark that the edit touches is dropped;
// a mark entirely after the edit shifts by the length change. Same rules in
// `lib/client.js` (`shiftSqlMarks`): the browser bundle cannot import this.
export function shiftSqlMarks(marks, oldText, newText) {
  const list = Array.isArray(marks) ? marks : [];
  const oldStr = String(oldText || "");
  const next = String(newText || "");
  if (oldStr === next) return list;
  let prefix = 0;
  const minLen = Math.min(oldStr.length, next.length);
  while (prefix < minLen && oldStr.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix += 1;
  let suffix = 0;
  const maxSuffix = Math.min(oldStr.length - prefix, next.length - prefix);
  while (
    suffix < maxSuffix
    && oldStr.charCodeAt(oldStr.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)
  ) suffix += 1;
  const delta = next.length - oldStr.length;
  const editEnd = oldStr.length - suffix;
  const out = [];
  let changed = false;
  for (let i = 0; i < list.length; i += 1) {
    const mark = list[i];
    if (!mark) { changed = true; continue; }
    if (mark.to <= prefix) { out.push(mark); continue; }
    if (mark.from >= editEnd) {
      out.push({ ...mark, from: mark.from + delta, to: mark.to + delta });
      changed = true;
      continue;
    }
    changed = true;
  }
  return changed ? out : list;
}

// Walk `items` with `worker`, at most `width` in flight at a time, returning
// results in input order.
//
// A full export has to ask each schema (PostgreSQL) or each owner (Oracle) for
// its tables. Doing that one `await` at a time inside a `for` loop turns a
// 50-schema database into 50 serial round trips, which dominates the export;
// doing them all at once instead would open as many sockets as the server has
// schemas. A small fixed window keeps the round trips overlapped while leaving
// the pool's own connection limit as the real bound.
export async function mapBounded(items, width, worker) {
  const list = Array.isArray(items) ? items : [];
  const out = new Array(list.length);
  const limit = Math.max(1, Math.min(Number(width) || 1, list.length || 1));
  let next = 0;
  const run = async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= list.length) return;
      out[index] = await worker(list[index], index);
    }
  };
  await Promise.all(Array.from({ length: limit }, run));
  return out;
}

export function affected(result) {
  if (!result) return 1;
  const n = result.rowCount ?? result.rowsAffected ?? result.affectedRows;
  // `0` is a real answer — a PK that matched nothing, a WHERE clause that
  // selected no row — and reporting it as 1 made a failed write look applied.
  // Only an absent count falls back to 1 (the driver said nothing either way).
  return typeof n === "number" && Number.isFinite(n) ? n : 1;
}

// Statements that destroy data or structure wholesale. An import is a
// deliberate, user-initiated action — CREATE/INSERT/UPDATE are its whole point
// — but these two are the ones whose damage is not visible in the confirmation
// dialog's line count, and neither is needed to restore an export this plugin
// produced (it emits CREATE-less INSERTs and, for MySQL, the table's own DDL,
// both of which pass through unflagged). Reported so the caller can require an
// explicit acknowledgement rather than running them silently.
const DESTRUCTIVE_RE = /^\s*(drop|truncate)\b/i;

function statementIsDestructive(stmt, type) {
  // Executable comments are inlined by stripSqlNoise, so one source statement
  // can still contain `SELECT 1; DROP TABLE t`. Semicolons that survive the
  // strip are outside strings and ordinary comments.
  const stripped = stripSqlNoise(stmt, type);
  const parts = stripped.split(";");
  for (let i = 0; i < parts.length; i += 1) {
    if (DESTRUCTIVE_RE.test(parts[i])) return true;
  }
  // PostgreSQL `DO $$ ... $$` executes arbitrary PL/pgSQL inside dollar quotes;
  // check its body for DROP / TRUNCATE so an anonymous block cannot bypass confirmation.
  if (type === "postgres" && /^\s*do\b/i.test(stripped) && /\b(drop|truncate)\b/i.test(String(stmt || ""))) {
    return true;
  }
  // Oracle PL/SQL blocks (BEGIN ... EXECUTE IMMEDIATE 'DROP ...'; END;) can
  // run destructive DDL inside string literals.
  if (type === "oracle" && isOraclePlsql(stmt) && /\b(drop|truncate)\b/i.test(String(stmt || ""))) {
    return true;
  }
  return false;
}

export function destructiveStatements(statements, type) {
  return (statements || []).filter((stmt) => statementIsDestructive(stmt, type));
}

export function boundedSelect(type, sql, limit) {
  const text = String(sql || "").trim().replace(/;\s*$/, "");
  if (!looksLikeSelect(text)) return sql;
  const requested = Math.floor(Number(limit));
  if (!Number.isFinite(requested) || requested < 1) return sql;
  const n = requested;
  // A CTE is bounded by a trailing clause instead of a derived table: MySQL
  // rejects `SELECT * FROM (WITH … SELECT …) x`. Check only top-level trailing
  // pagination and clamp explicit bounds above `n + 1`. Prefix with `\n` so a
  // trailing `--` comment cannot swallow the bound.
  if (/^with\s+/i.test(stripLeadingComments(text))) {
    const cap = n + 1;
    const masked = maskTopLevelPreserveLength(text, type);
    const clause = matchTrailingPageClause(masked);
    if (clause) {
      if (clause.kind === "offset-only") {
        if (clause.lockStart >= 0) {
          return text.slice(0, clause.lockStart) + "\nFETCH NEXT " + cap + " ROWS ONLY" + text.slice(clause.lockStart);
        }
        return text + "\nFETCH NEXT " + cap + " ROWS ONLY";
      }
      if (clause.kind === "fetch" && clause.percent) {
        const body = clause.lockStart >= 0 ? text.slice(0, clause.lockStart) : text;
        const lock = clause.lockStart >= 0 ? text.slice(clause.lockStart) : "";
        const inner = "SELECT * FROM (\n" + body + "\n) " + quoteIdent(type, "ddb_q");
        return (type === "oracle"
          ? inner + " WHERE ROWNUM <= " + cap
          : inner + " LIMIT " + cap) + lock;
      }
      if (!clause.percent && clause.countStart >= 0) {
        if (/^all$/i.test(clause.count)) {
          return text.slice(0, clause.countStart) + String(cap) + text.slice(clause.countEnd);
        }
        if (/^\d+$/.test(clause.count) && Number(clause.count) > cap) {
          return text.slice(0, clause.countStart) + String(cap) + text.slice(clause.countEnd);
        }
      }
      return text;
    }
    if (alreadyPaged(text, type)) return text;
    return type === "oracle"
      ? text + "\nFETCH FIRST " + cap + " ROWS ONLY"
      : text + "\nLIMIT " + cap;
  }
  const inner = "SELECT * FROM (\n" + text + "\n) " + quoteIdent(type, "ddb_q");
  return type === "oracle"
    ? inner + " WHERE ROWNUM <= " + (n + 1)
    : inner + " LIMIT " + (n + 1);
}

export function wherePk(type, pkCols, pkValues, params) {
  const hasOwn = pkValues !== null && pkValues !== undefined && typeof pkValues === "object";
  return pkCols.map((col) => {
    if (!hasOwn || !Object.prototype.hasOwnProperty.call(pkValues, col)) {
      throw new Error("missing-primary-key-value:" + col);
    }
    const value = pkValues[col];
    if (value === null) return quoteIdent(type, col) + " IS NULL";
    if (value === undefined) throw new Error("missing-primary-key-value:" + col);
    params.push(value);
    return quoteIdent(type, col) + " = " + ph(type, params.length);
  }).join(" AND ");
}

export function oracleVersionLabel(version) {
  const n = Number(version) || 0;
  if (n <= 0) return "";
  const text = String(n).padStart(10, "0");
  const parts = [0, 2, 4, 6, 8].map((i) => String(Number(text.slice(i, i + 2))));
  while (parts.length > 2 && parts[parts.length - 1] === "0") parts.pop();
  return parts.join(".");
}

export function oracleUsesFetch(handle) {
  return (Number(handle && handle.serverVersion) || 0) >= ORACLE_FETCH_MIN;
}

const ORACLE_ROWNUM_OFFSET_MAX = 50000;

export async function pageQuery(type, handle, sql, limit, offset) {
  const rawLimit = Math.floor(Number(limit));
  // Allow EXPORT_ROWS + 1 so cappedPage(..., EXPORT_ROWS, offset, true) can
  // request one overflow probe row past the 5000-row cap instead of silently
  // clamping back to EXPORT_ROWS and reporting truncated: false.
  const lim = Math.min(Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : PREVIEW_ROWS), EXPORT_ROWS + 1);
  const rawOffset = Math.floor(Number(offset));
  const off = Math.max(0, Number.isFinite(rawOffset) ? rawOffset : 0);
  if (type === "oracle" && !oracleUsesFetch(handle)) {
    if (off > ORACLE_ROWNUM_OFFSET_MAX) throw new Error("offset-too-large");
    const bound = off + lim;
    const data = await handle.query(
      "SELECT * FROM (\n" + sql + "\n) WHERE ROWNUM <= " + (bound + 1),
      undefined,
      bound + 1,
    );
    const rows = data.rows || [];
    const page = rows.slice(off, off + lim);
    return { ...data, rows: page, truncated: rows.length > bound, rowCount: page.length };
  }
  const paged = off > 0
    ? (type === "oracle" ? sql + "\nOFFSET " + off + " ROWS FETCH NEXT " + lim + " ROWS ONLY" : sql + "\nLIMIT " + lim + " OFFSET " + off)
    : (type === "oracle" ? sql + "\nFETCH FIRST " + lim + " ROWS ONLY" : sql + "\nLIMIT " + lim);
  return handle.query(paged, undefined, lim);
}

export function oracleMissingName(sql) {
  const text = stripSqlNoise(sql, "oracle");
  const ident = "(\"[^\"]+\"|[A-Za-z_][A-Za-z0-9_$#]*)";
  const m = new RegExp("\\b(?:from|join|into|update|table)\\s+" + ident + "(?:\\s*\\.\\s*" + ident + ")?", "i").exec(text);
  if (!m) return { schema: "", table: "" };
  return m[2]
    ? { schema: unquoteIdent(m[1]), table: unquoteIdent(m[2]) }
    : { schema: "", table: unquoteIdent(m[1]) };
}

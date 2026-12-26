// Convert MyBatis (and simple Hibernate) SQL logs into executable statements.
//
// The marked region is copied verbatim into lib/client.database.js (the
// browser bundle cannot import this module). scripts/check.mjs asserts the
// two copies stay the same.

/* @log-to-sql-start */
const LOG_STRING_TYPES = new Set([
  "string", "varchar", "varchar2", "nvarchar", "nvarchar2", "char", "nchar",
  "character", "clob", "nclob", "text", "tinytext", "mediumtext", "longtext",
  "longvarchar", "longnvarchar", "longchar",
]);

const LOG_NUMBER_TYPES = new Set([
  "integer", "int", "int2", "int4", "int8", "long", "short", "byte",
  "biginteger", "bigint", "bigdecimal", "float", "double", "number",
  "numeric", "decimal", "real", "tinyint", "smallint", "mediumint",
]);

const LOG_BOOLEAN_TYPES = new Set(["boolean", "bool", "bit"]);

const LOG_DATE_TYPES = new Set([
  "date", "time", "timestamp", "datetime", "localdate", "localtime",
  "localdatetime", "offsetdatetime", "offsettime", "zoneddatetime",
  "instant", "year", "calendar",
]);

function logTypeName(type) {
  const raw = String(type || "").trim();
  const short = raw.split(".").pop() || raw;
  return short.toLowerCase();
}

function logLooksLikeNumber(value) {
  return /^-?(?:\d+|\d+\.\d+|\.\d+)(?:[eE][+-]?\d+)?$/.test(String(value).trim());
}

function logQuoteString(value, dialect) {
  const escaped = String(value).replace(/'/g, "''");
  return "'" + (dialect === "mysql" ? escaped.replace(/\\/g, "\\\\") : escaped) + "'";
}

// Format one parsed log parameter as a SQL literal. Unknown types stay
// unquoted only when the value is clearly numeric, so a typo does not
// produce bare identifiers.
function formatLogParam(param, dialect) {
  if (!param || param.value === null || param.value === undefined) return "NULL";
  const type = logTypeName(param.type);
  const raw = String(param.value);
  if (type === "null" || (type === "" && /^null$/i.test(raw))) return "NULL";
  if (LOG_STRING_TYPES.has(type)) return logQuoteString(raw, dialect);
  if (LOG_NUMBER_TYPES.has(type)) return logLooksLikeNumber(raw) ? raw.trim() : logQuoteString(raw, dialect);
  if (LOG_BOOLEAN_TYPES.has(type)) {
    const folded = raw.trim().toLowerCase();
    if (folded === "true" || folded === "false" || folded === "0" || folded === "1") return folded;
    return logQuoteString(raw, dialect);
  }
  if (LOG_DATE_TYPES.has(type)) return logQuoteString(raw, dialect);
  if (logLooksLikeNumber(raw)) return raw.trim();
  return logQuoteString(raw, dialect);
}

// Split a MyBatis Parameters payload on the type marker, not on commas:
// a String value can itself contain commas, and `null` has no (Type).
function parseLogParams(raw) {
  const items = [];
  let rest = String(raw == null ? "" : raw).trim();
  if (rest === "") return items;
  while (rest.length) {
    const bareNull = rest.match(/^null(?=\s*,\s*|$)/i);
    if (bareNull) {
      items.push({ value: null, type: "" });
      rest = rest.slice(bareNull[0].length).replace(/^\s*,\s*/, "");
      continue;
    }
    const typed = rest.match(/^([\s\S]*?)\(([A-Za-z][A-Za-z0-9_.]*)\)(?=\s*,\s*|$)/);
    if (!typed) {
      items.push({ value: rest, type: "" });
      break;
    }
    const value = typed[1];
    const type = typed[2];
    items.push(/^null$/i.test(value) && !LOG_STRING_TYPES.has(logTypeName(type))
      ? { value: null, type }
      : { value, type });
    rest = rest.slice(typed[0].length).replace(/^\s*,\s*/, "");
  }
  return items;
}

// Walk a statement and yield each `?` that is a bind placeholder, skipping
// quoted text and comments so a question mark inside a string stays put.
function mapLogPlaceholders(sql, values) {
  const source = String(sql == null ? "" : sql);
  let i = 0;
  let out = "";
  let count = 0;
  const n = source.length;
  const valuesList = values || [];
  while (i < n) {
    const c = source[i];
    const next = i + 1 < n ? source[i + 1] : "";
    if (c === "'" || c === '"' || c === "`") {
      const quote = c;
      out += c;
      i += 1;
      while (i < n) {
        out += source[i];
        if (source[i] === quote) {
          if (i + 1 < n && source[i + 1] === quote) {
            out += source[i + 1];
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (c === "-" && next === "-") {
      const eol = source.indexOf("\n", i);
      const to = eol < 0 ? n : eol;
      out += source.slice(i, to);
      i = to;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const to = end < 0 ? n : end + 2;
      out += source.slice(i, to);
      i = to;
      continue;
    }
    if (c === "?") {
      if (count < valuesList.length) out += valuesList[count];
      else out += "?";
      count += 1;
      i += 1;
      continue;
    }
    out += c;
    i += 1;
  }
  return { sql: out, count };
}

function countLogPlaceholders(sql) {
  return mapLogPlaceholders(sql, []).count;
}

function finishLogSql(sql) {
  const text = String(sql || "").trim();
  if (!text) return text;
  return /;\s*$/.test(text) ? text : text + ";";
}

function linePreparing(line) {
  const m = String(line).match(/(?:==>\s*)?\bPreparing:\s*(.*)$/i);
  return m ? m[1] : null;
}

function lineParameters(line) {
  const m = String(line).match(/(?:==>\s*)?\bParameters:\s*(.*)$/i);
  return m ? m[1] : null;
}

function parseMyBatisStatements(text) {
  const lines = String(text == null ? "" : text).split(/\r?\n/);
  const statements = [];
  let pending = null;
  const flush = () => {
    if (!pending) return;
    statements.push(pending);
    pending = null;
  };
  for (const line of lines) {
    const sql = linePreparing(line);
    if (sql !== null) {
      flush();
      pending = { sql: String(sql).trim(), params: null };
      continue;
    }
    const rawParams = lineParameters(line);
    if (rawParams !== null && pending && pending.params === null) {
      pending.params = parseLogParams(rawParams);
    }
  }
  flush();
  return statements;
}

function lineHibernateSql(line) {
  const m = String(line).match(/\bHibernate:\s*(.*)$/);
  return m ? m[1] : null;
}

function lineHibernateBinding(line) {
  const m = String(line).match(/binding parameter\s*[\[(](\d+)[\])]\s*(?:as\s*\[([^\]]+)\])?\s*-\s*(?:\[(.*)\]|(null))\s*$/i);
  if (!m) return null;
  return {
    index: Number(m[1]),
    type: m[2] || "",
    value: m[4] ? null : m[3],
  };
}

function parseHibernateStatements(text) {
  const lines = String(text == null ? "" : text).split(/\r?\n/);
  const statements = [];
  let sqlLines = null;
  let bindings = new Map();
  const flush = () => {
    if (!sqlLines) return;
    const sql = sqlLines.join("\n").trim();
    const map = bindings;
    sqlLines = null;
    bindings = new Map();
    if (!sql) return;
    let params = null;
    if (map.size) {
      params = [...map.keys()].sort((a, b) => a - b).map((key) => map.get(key));
    }
    statements.push({ sql, params });
  };
  for (const line of lines) {
    const sql = lineHibernateSql(line);
    if (sql !== null) {
      flush();
      sqlLines = [];
      if (String(sql).trim()) sqlLines.push(String(sql).trim());
      continue;
    }
    const bind = lineHibernateBinding(line);
    if (bind && sqlLines) {
      bindings.set(bind.index, { value: bind.value, type: bind.type });
      continue;
    }
    if (sqlLines && /^\s+/.test(line) && line.trim() !== "") {
      sqlLines.push(line.trim());
    }
  }
  flush();
  return statements;
}

function statementsFromLog(text) {
  const mybatis = parseMyBatisStatements(text);
  if (mybatis.length) return mybatis;
  return parseHibernateStatements(text);
}

function convertLogStatement(stmt, dialect) {
  const sql = String(stmt && stmt.sql ? stmt.sql : "").trim();
  const placeholders = countLogPlaceholders(sql);
  let params = stmt ? stmt.params : null;
  if (params == null) params = placeholders === 0 ? [] : null;
  if (params == null) {
    return { ok: false, code: "mismatch", placeholders, params: 0 };
  }
  if (placeholders !== params.length) {
    return { ok: false, code: "mismatch", placeholders, params: params.length };
  }
  const literals = params.map((param) => formatLogParam(param, dialect));
  return { ok: true, sql: finishLogSql(mapLogPlaceholders(sql, literals).sql) };
}

// Turn a pasted SQL log into executable statements. On success `sql` is
// ready to run; on failure the editor must be left untouched.
function convertLogToSql(text, dialect) {
  const source = String(text == null ? "" : text);
  if (!source.trim()) return { ok: false, code: "empty" };
  const statements = statementsFromLog(source);
  if (!statements.length) return { ok: false, code: "empty" };
  const sqls = [];
  for (const stmt of statements) {
    const converted = convertLogStatement(stmt, dialect);
    if (!converted.ok) return converted;
    if (converted.sql) sqls.push(converted.sql);
  }
  if (!sqls.length) return { ok: false, code: "empty" };
  return { ok: true, sql: sqls.join("\n\n"), count: sqls.length };
}
/* @log-to-sql-end */

export {
  convertLogToSql,
  formatLogParam,
  parseLogParams,
  countLogPlaceholders,
};

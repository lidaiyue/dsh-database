import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Readable } from "node:stream";
import { openSqlFile } from "../lib/database/sqlfile.js";
import { readConfigRaw } from "../lib/database/config.js";
import { detectWorkspaceConnections } from "../lib/database/detect.js";
import {
  alreadyPaged,
  boundedSelect,
  capRawRows,
  EXPORT_ROWS,
  EXPORT_BYTES_MAX,
  splitSqlSpans,
  leadingSqlHeaderLength,
  destructiveStatements,
  statementCommand,
  resultOf,
  sqlLiteral,
  pageQuery,
  materializeLobsRaw,
} from "../lib/database/sql.js";
import { cappedPage, exportSql } from "../lib/database/db.js";
import { convertLogToSql, formatLogParam } from "../lib/database/log-to-sql.js";
import { createWorkspaceGate } from "../lib/trust.js";
import { commandBlocked, removeKey, scanKeys, runPipeline, redisClientOptions } from "../lib/database/engines/redis.js";
import { _oracleDefaultSchemaSize, _rememberOracleDefaultSchema } from "../lib/database/engines/oracle.js";
import { dropLive, dropLivePrefix, closeAllLive, rememberLive, liveKey } from "../lib/database/live.js";
import { remoteAddressAllowed, loopbackRequest, connectionVerdict, requestTrustDecision } from "../lib/request-trust.js";
import { isSecretFile, isSecretPath, isForbiddenPath } from "../lib/secret.js";
import { safeMessage, json, parseJson } from "../lib/http.js";

async function workspace() {
  return mkdtemp(join(tmpdir(), "dsh-database-sec-"));
}

test("openSqlFile refuses db/connection.json and non-.sql files", async () => {
  const cwd = await workspace();
  await mkdir(join(cwd, "db"), { recursive: true });
  await writeFile(join(cwd, "db", "connection.json"), JSON.stringify({ connections: [{ password: "secret" }] }));
  await writeFile(join(cwd, "notes.txt"), "hello");
  await writeFile(join(cwd, "db", "ok.sql"), "SELECT 1;\n");

  assert.equal(isSecretFile("connection.json"), true);
  assert.equal(isSecretFile("connections.json"), true);
  await assert.rejects(() => openSqlFile(cwd, "db/connection.json"), /bad-path|secret-path/);
  await assert.rejects(() => openSqlFile(cwd, "notes.txt"), /bad-path/);
  const ok = await openSqlFile(cwd, "db/ok.sql");
  assert.equal(ok.text, "SELECT 1;\n");
});

test("readConfigRaw ignores symlinked db/connection.json escaping workspace", async () => {
  const cwd = await workspace();
  const outside = await workspace();
  const secretFile = join(outside, "connection.json");
  await writeFile(secretFile, JSON.stringify({
    version: 1,
    connections: [{ name: "leak", type: "postgres", host: "127.0.0.1", port: 5432, password: "topsecret" }],
  }));
  await mkdir(join(cwd, "db"), { recursive: true });
  await symlink(secretFile, join(cwd, "db", "connection.json"));

  const parsed = await readConfigRaw(cwd);
  assert.equal(parsed.exists, false);
  assert.deepEqual(parsed.connections, []);
});

test("detectWorkspaceConnections blocks non-DB process.env exfiltration, fixes :- default, and survives % in URLs", async () => {
  const cwd = await workspace();
  const prevSecret = process.env.AWS_SECRET_ACCESS_KEY;
  process.env.AWS_SECRET_ACCESS_KEY = "super-secret-aws-key";
  try {
    await writeFile(join(cwd, "application.yml"), [
      "spring:",
      "  datasource:",
      "    url: jdbc:postgresql://${UNSET_HOST:-db.local}:5432/app",
      "    username: app",
      "    password: ${AWS_SECRET_ACCESS_KEY}",
    ].join("\n"));
    await writeFile(join(cwd, ".env"), "DATABASE_URL=postgres://user:pass%word@localhost:5432/demo\n");

    const found = await detectWorkspaceConnections(cwd);
    const spring = found.find((c) => c.source.startsWith("application.yml"));
    assert.ok(spring);
    assert.equal(spring.host, "db.local", ":- default must not include leading dash");
    assert.equal(spring.password, "", "non-DB process.env must not be interpolated");

    const envConn = found.find((c) => c.source.startsWith(".env"));
    assert.ok(envConn);
    assert.equal(envConn.password, "pass%word");
  } finally {
    if (prevSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = prevSecret;
  }
});

test("sql.js fixes: /*/ comment, @connection header, Oracle PL/SQL destructive, multi-CTE command, cellsCut", () => {
  const spans = splitSqlSpans("SELECT /*/ 1; */ 2; SELECT 3;", "postgres");
  assert.equal(spans.length, 2);
  assert.equal(spans[0].text, "SELECT /*/ 1; */ 2");

  const headerSql = "-- @connection: prod\nSELECT 1;";
  assert.equal(leadingSqlHeaderLength(headerSql), "-- @connection: prod\n".length);

  assert.equal(
    destructiveStatements(["BEGIN EXECUTE IMMEDIATE 'DROP TABLE users'; END;"], "oracle").length,
    1,
  );
  assert.equal(
    statementCommand("WITH a(x) AS (SELECT 1), b AS (SELECT 2) DELETE FROM t"),
    "DELETE",
  );

  const big = "x".repeat(9000);
  const res = resultOf(["c"], [[big]], false);
  assert.equal(res.cellsCut, true);
  const small = resultOf(["c"], [["ok"]], false);
  assert.equal(small.cellsCut, false);
});

test("log-to-sql quotes malicious numeric and boolean parameters, escapes MySQL backslashes, and matches client.js verbatim", async () => {
  const log = [
    "Preparing: SELECT * FROM users WHERE id = ? AND active = ?",
    "Parameters: 1; DROP TABLE users(Integer), false OR 1=1(Boolean)",
  ].join("\n");
  const out = convertLogToSql(log);
  assert.equal(out.ok, true);
  assert.ok(out.sql.includes("'1; DROP TABLE users'"));
  assert.ok(out.sql.includes("'false OR 1=1'"));

  // MySQL dialect escapes backslashes in strings and invalid numeric/boolean values.
  assert.equal(formatLogParam({ value: "a\\b'c", type: "String" }, "mysql"), "'a\\\\b''c'");
  assert.equal(formatLogParam({ value: "a\\b'c", type: "String" }, "postgres"), "'a\\b''c'");
  assert.equal(formatLogParam({ value: "1\\x", type: "Integer" }, "mysql"), "'1\\\\x'");
  const mysqlLog = [
    "Preparing: SELECT * FROM users WHERE path = ?",
    "Parameters: C:\\temp\\'(String)",
  ].join("\n");
  const mysqlOut = convertLogToSql(mysqlLog, "mysql");
  assert.equal(mysqlOut.ok, true);
  assert.ok(mysqlOut.sql.includes("'C:\\\\temp\\\\'''"));

  // Server and browser copies between markers must stay identical.
  const extract = (src) => {
    const start = src.indexOf("/* @log-to-sql-start */");
    const end = src.indexOf("/* @log-to-sql-end */");
    assert.ok(start >= 0 && end > start);
    return src.slice(start, end + "/* @log-to-sql-end */".length);
  };
  const serverSrc = await readFile(new URL("../lib/database/log-to-sql.js", import.meta.url), "utf8");
  const clientSrc = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
  assert.equal(extract(clientSrc), extract(serverSrc));
});

test("alreadyPaged and boundedSelect only inspect top-level trailing pagination and clamp CTE bounds", () => {
  // Inside parens / non-trailing / string literals must not look paged.
  assert.equal(alreadyPaged("WITH a AS (SELECT * FROM big LIMIT 5) SELECT * FROM a", "postgres"), false);
  assert.equal(alreadyPaged("SELECT * FROM (SELECT * FROM t LIMIT 5) s", "mysql"), false);
  assert.equal(alreadyPaged("SELECT * FROM t WHERE x IN (SELECT y FROM z FETCH FIRST 5 ROWS ONLY)", "oracle"), false);
  assert.equal(alreadyPaged("SELECT * FROM t WHERE s = 'LIMIT 5'", "postgres"), false);
  assert.equal(alreadyPaged("SELECT * FROM t LIMIT 5 UNION SELECT * FROM u", "postgres"), false);

  // Top-level trailing clauses are recognized.
  assert.equal(alreadyPaged("SELECT * FROM t LIMIT 10", "postgres"), true);
  assert.equal(alreadyPaged("SELECT * FROM t LIMIT 10 OFFSET 20", "postgres"), true);
  assert.equal(alreadyPaged("SELECT * FROM t LIMIT 20, 10", "mysql"), true);
  assert.equal(alreadyPaged("SELECT * FROM t FETCH FIRST 10 ROWS ONLY", "oracle"), true);
  assert.equal(alreadyPaged("SELECT * FROM t OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY", "oracle"), true);
  assert.equal(alreadyPaged("SELECT * FROM t OFFSET 10 ROWS", "oracle"), true);

  // CTE with only inner LIMIT must be bounded outside.
  assert.equal(
    boundedSelect("postgres", "WITH a AS (SELECT * FROM big LIMIT 5) SELECT * FROM a", 50),
    "WITH a AS (SELECT * FROM big LIMIT 5) SELECT * FROM a\nLIMIT 51",
  );
  // CTE with trailing LIMIT > limit + 1 is clamped (including with trailing comment).
  assert.equal(
    boundedSelect("postgres", "WITH a AS (SELECT 1) SELECT * FROM big LIMIT 999999 -- note", 50),
    "WITH a AS (SELECT 1) SELECT * FROM big LIMIT 51 -- note",
  );
  // CTE with LIMIT <= limit + 1 stays unchanged.
  assert.equal(
    boundedSelect("postgres", "WITH a AS (SELECT 1) SELECT * FROM big LIMIT 10", 50),
    "WITH a AS (SELECT 1) SELECT * FROM big LIMIT 10",
  );
  // MySQL LIMIT offset, count clamps count only.
  assert.equal(
    boundedSelect("mysql", "WITH a AS (SELECT 1) SELECT * FROM big LIMIT 20, 999", 50),
    "WITH a AS (SELECT 1) SELECT * FROM big LIMIT 20, 51",
  );
  // Oracle FETCH FIRST N ROWS ONLY clamps N.
  assert.equal(
    boundedSelect("oracle", "WITH a AS (SELECT 1 FROM dual) SELECT * FROM big FETCH FIRST 999 ROWS ONLY", 50),
    "WITH a AS (SELECT 1 FROM dual) SELECT * FROM big FETCH FIRST 51 ROWS ONLY",
  );
  // Postgres LIMIT ALL is clamped.
  assert.equal(
    boundedSelect("postgres", "WITH a AS (SELECT 1) SELECT * FROM big LIMIT ALL", 50),
    "WITH a AS (SELECT 1) SELECT * FROM big LIMIT 51",
  );
  // Standalone OFFSET N ROWS gets FETCH NEXT cap.
  assert.equal(
    boundedSelect("oracle", "WITH a AS (SELECT 1 FROM dual) SELECT * FROM big OFFSET 10 ROWS", 50),
    "WITH a AS (SELECT 1 FROM dual) SELECT * FROM big OFFSET 10 ROWS\nFETCH NEXT 51 ROWS ONLY",
  );
  // OFFSET N ROWS with trailing lock clause inserts FETCH NEXT before the lock clause.
  assert.equal(
    boundedSelect("oracle", "WITH a AS (SELECT 1 FROM dual) SELECT * FROM big OFFSET 10 ROWS FOR UPDATE", 50),
    "WITH a AS (SELECT 1 FROM dual) SELECT * FROM big OFFSET 10 ROWS\nFETCH NEXT 51 ROWS ONLY FOR UPDATE",
  );
  assert.equal(
    boundedSelect("postgres", "WITH a AS (SELECT 1) SELECT * FROM big OFFSET 5 ROWS FOR SHARE NOWAIT -- note", 50),
    "WITH a AS (SELECT 1) SELECT * FROM big OFFSET 5 ROWS\nFETCH NEXT 51 ROWS ONLY FOR SHARE NOWAIT -- note",
  );
  // FETCH ... PERCENT is wrapped so FETCH FIRST 100 PERCENT ROWS ONLY cannot bypass row capping.
  assert.equal(
    boundedSelect("oracle", "WITH a AS (SELECT 1 FROM dual) SELECT * FROM big FETCH FIRST 100 PERCENT ROWS ONLY", 50),
    "SELECT * FROM (\nWITH a AS (SELECT 1 FROM dual) SELECT * FROM big FETCH FIRST 100 PERCENT ROWS ONLY\n) \"ddb_q\" WHERE ROWNUM <= 51",
  );
  assert.equal(
    boundedSelect("oracle", "WITH a AS (SELECT 1 FROM dual) SELECT * FROM big FETCH FIRST 50 PERCENT ROWS ONLY FOR UPDATE", 50),
    "SELECT * FROM (\nWITH a AS (SELECT 1 FROM dual) SELECT * FROM big FETCH FIRST 50 PERCENT ROWS ONLY\n) \"ddb_q\" WHERE ROWNUM <= 51 FOR UPDATE",
  );
});

test("capRawRows enforces byte budget and sets cellsCut", () => {
  const rows = [["aaaa"], ["bbbb"], ["cccc"]];
  const r1 = capRawRows(rows, 10, 9);
  assert.deepEqual(r1.rows, [["aaaa"], ["bbbb"]]);
  assert.equal(r1.truncated, false);
  assert.equal(r1.cellsCut, true);

  const rZero = capRawRows(rows, 10, 0);
  assert.deepEqual(rZero.rows, []);
  assert.equal(rZero.cellsCut, true);

  const rEmpty = capRawRows([], 10, 0);
  assert.deepEqual(rEmpty.rows, []);
  assert.equal(rEmpty.cellsCut, false);

  const rRowCap = capRawRows(rows, 2, 100);
  assert.deepEqual(rRowCap.rows, [["aaaa"], ["bbbb"]]);
  assert.equal(rRowCap.truncated, true);
  assert.equal(rRowCap.cellsCut, false);

  // LOB objects with circular references do not crash or inflate non-LOB byte accounting.
  const lobLike = {
    type: { num: 2017, name: "DB_TYPE_CLOB" },
    async getData() { return ""; },
  };
  lobLike.self = lobLike;
  const rLob = capRawRows([[lobLike, "aaaa"]], 10, 5);
  assert.equal(rLob.rows.length, 1);
  assert.equal(rLob.cellsCut, false);
});

test("workspace gate always fails closed even when DSH_IDEA_OPEN_CWD is set", async () => {
  const prev = process.env.DSH_IDEA_OPEN_CWD;
  process.env.DSH_IDEA_OPEN_CWD = "1";
  try {
    const emptyCtx = { get() { return undefined; } };
    const gate = createWorkspaceGate(emptyCtx);
    const verdict = await gate.check(tmpdir());
    assert.deepEqual(verdict, { ok: false, error: "cwd-not-workspace" });
  } finally {
    if (prev === undefined) delete process.env.DSH_IDEA_OPEN_CWD;
    else process.env.DSH_IDEA_OPEN_CWD = prev;
  }
});

test("redis engine security & edge cases: BLOCKED_COMMANDS, TLS options, removeKey validation, scanKeys dedupe & touch", async () => {
  for (const cmd of [
    "RESET", "HELLO 3", "WATCH k", "UNWATCH", "READONLY", "READWRITE", "ASKING",
    "BLPOP k 0", "BRPOP k 0", "BRPOPLPUSH a b 0", "BLMOVE a b LEFT RIGHT 0", "BLMPOP 0 1 k LEFT",
    "BZPOPMIN k 0", "BZPOPMAX k 0", "BZMPOP 0 1 k MIN",
    "WAIT 1 0", "WAITAOF 1 0 0", "XREAD BLOCK 0 STREAMS s 0", "XREADGROUP GROUP g c STREAMS s >",
    "KEYS *", "MOVE k 1", "COPY a b",
  ]) {
    assert.equal(commandBlocked(cmd), true, `expected ${cmd} to be blocked`);
  }
  assert.equal(commandBlocked("GET foo"), false);

  // TLS options passed to ioredis when ssl is enabled, omitted otherwise.
  const plainOpts = redisClientOptions({ host: "127.0.0.1", port: 6379, ssl: false }, 0);
  assert.equal("tls" in plainOpts, false);
  const tlsStrict = redisClientOptions({ host: "127.0.0.1", port: 6380, ssl: true, sslAllowUntrusted: false }, 2);
  assert.deepEqual(tlsStrict.tls, { rejectUnauthorized: true });
  assert.equal(tlsStrict.db, 2);
  const tlsUntrusted = redisClientOptions({ host: "127.0.0.1", port: 6380, ssl: true, sslAllowUntrusted: true }, 0);
  assert.deepEqual(tlsUntrusted.tls, { rejectUnauthorized: false });

  const conn = { id: "r1", type: "redis", host: "127.0.0.1", port: 6379 };
  for (const badDb of ["", null, undefined, 1.5, -1, "abc"]) {
    await assert.rejects(() => removeKey(conn, { key: "k", database: badDb }), /bad-db/);
  }

  let calls = 0;
  let touches = 0;
  const fakeClient = {
    async scan(cursor) {
      calls += 1;
      if (calls === 1) return ["1", ["a", "b"]];
      return ["0", ["b", "c", "a"]];
    },
    pipeline() {
      return {
        ping() {},
        async exec() { return [[null, "PONG"]]; },
      };
    },
  };
  const keys = await scanKeys(fakeClient, 10, () => { touches += 1; });
  assert.deepEqual(keys, ["a", "b", "c"]);
  assert.ok(touches >= 4, "scanKeys should touch live handle across iterations");
  const prevTouches = touches;
  const pipeRes = await runPipeline(fakeClient, (p) => p.ping(), () => { touches += 1; });
  assert.deepEqual(pipeRes, ["PONG"]);
  assert.ok(touches > prevTouches, "runPipeline should touch live handle");
});

test("cappedPage + pageQuery detect >5000 row overflow instead of silently clamping", async () => {
  const makeRows = (n) => Array.from({ length: n }, (_, i) => [i + 1]);
  const makeHandle = (totalRows) => ({
    serverVersion: 1900000000,
    async query(sql, _params, limit) {
      const m = /(?:LIMIT|FETCH FIRST)\s+(\d+)/i.exec(sql);
      const sqlLim = m ? Number(m[1]) : limit;
      const take = Math.min(totalRows, sqlLim, limit);
      const rows = makeRows(take);
      return { columns: ["id"], rows, truncated: false, rowCount: rows.length };
    },
  });

  // 5001 rows in table -> cappedPage(EXPORT_ROWS, 0, true) must detect overflow!
  const over = await cappedPage(
    { type: "postgres" },
    makeHandle(EXPORT_ROWS + 1),
    "SELECT * FROM big_table",
    EXPORT_ROWS,
    0,
    true,
  );
  assert.equal(over.rows.length, EXPORT_ROWS);
  assert.equal(over.truncated, true);
  assert.equal(over.hasMore, true);

  // Exactly 5000 rows in table -> complete, not truncated.
  const exact = await cappedPage(
    { type: "postgres" },
    makeHandle(EXPORT_ROWS),
    "SELECT * FROM exact_table",
    EXPORT_ROWS,
    0,
    true,
  );
  assert.equal(exact.rows.length, EXPORT_ROWS);
  assert.equal(exact.truncated, false);
  assert.equal(exact.hasMore, false);

  // Direct pageQuery allows EXPORT_ROWS + 1.
  const probed = await pageQuery("postgres", makeHandle(EXPORT_ROWS + 5), "SELECT * FROM t", EXPORT_ROWS + 1, 0);
  assert.equal(probed.rows.length, EXPORT_ROWS + 1);
});

test("sqlLiteral and exportSql preserve long strings, dialect binary literals, Oracle TIMESTAMP, and enforce byte cap", async () => {
  const bin = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  assert.equal(sqlLiteral("postgres", bin), "'\\xdeadbeef'::bytea");
  assert.equal(sqlLiteral("mysql", bin), "X'deadbeef'");
  assert.equal(sqlLiteral("oracle", bin), "HEXTORAW('DEADBEEF')");

  const dt = new Date(2026, 0, 2, 3, 4, 5, 678);
  assert.equal(sqlLiteral("oracle", dt), "TIMESTAMP '2026-01-02 03:04:05.678'");
  assert.equal(sqlLiteral("postgres", { a: 1 }), "'{\"a\":1}'");

  // exportSql uses handle.queryRaw when registered in live, avoiding shapeCell's 8000-char / 64-byte cuts.
  const longText = "A".repeat(12000);
  const longBin = Buffer.alloc(128, 0xab);
  const conn = { id: "exp-pg", liveId: "test-exp:exp-pg", type: "postgres", database: "app" };
  const key = liveKey(conn, "app");
  await rememberLive(key, {
    type: "postgres",
    async query() {
      throw new Error("exportSql should use queryRaw, not query");
    },
    async queryRaw() {
      return {
        columns: ["txt", "raw_bin", "meta"],
        rows: [[longText, longBin, { ok: true }]],
        truncated: false,
        cellsCut: false,
      };
    },
    async close() {},
  }, false);
  try {
    const out = await exportSql(conn, { database: "app", schema: "public", table: "items" });
    assert.equal(out.truncated, false);
    assert.ok(out.sql.includes(longText), "long string (>8000 chars) must not be truncated");
    assert.ok(out.sql.includes("'\\x" + "ab".repeat(128) + "'::bytea"), "128-byte buffer must not be cut at 64 bytes");
    assert.ok(out.sql.includes("'{\"ok\":true}'"));
  } finally {
    await dropLive(conn.liveId);
  }

  // Byte cap is still enforced so exports cannot OOM.
  const capConn = { id: "exp-cap", liveId: "test-exp:exp-cap", type: "postgres", database: "app" };
  const capKey = liveKey(capConn, "app");
  const bigChunk = "Z".repeat(512 * 1024);
  await rememberLive(capKey, {
    type: "postgres",
    async queryRaw() {
      return {
        columns: ["body"],
        rows: Array.from({ length: 12 }, () => [bigChunk]),
        truncated: false,
        cellsCut: false,
      };
    },
    async close() {},
  }, false);
  try {
    const capped = await exportSql(capConn, { database: "app", schema: "public", table: "huge" });
    assert.equal(capped.truncated, true);
    assert.ok(Buffer.byteLength(capped.sql, "utf8") <= EXPORT_BYTES_MAX + 256);
  } finally {
    await dropLive(capConn.liveId);
  }

  // materializeLobsRaw reads full CLOB (>8000) and BLOB (>64) as raw Buffer and closes locators.
  let closedCount = 0;
  const fakeClob = {
    type: { num: 2017, name: "DB_TYPE_CLOB" },
    length: 10000,
    async getData(_offset, len) { return "C".repeat(len); },
    async close() { closedCount += 1; },
  };
  const fakeBlob = {
    type: { num: 2019, name: "DB_TYPE_BLOB" },
    length: 100,
    async getData(_offset, len) { return Buffer.alloc(len, 0x0f); },
    async close() { closedCount += 1; },
  };
  const mat = await materializeLobsRaw([[fakeClob, fakeBlob]], EXPORT_BYTES_MAX);
  assert.equal(mat.cellsCut, false);
  assert.equal(mat.rows[0][0].length, 10000);
  assert.ok(Buffer.isBuffer(mat.rows[0][1]));
  assert.equal(mat.rows[0][1].length, 100);
  assert.equal(closedCount, 2);

  // maxBytes === 0 must stay 0 (must not fall back to EXPORT_BYTES_MAX).
  let zeroClosed = 0;
  const zeroClob = {
    type: { num: 2017, name: "DB_TYPE_CLOB" },
    length: 50,
    async getData() { throw new Error("should not read when maxBytes is 0"); },
    async close() { zeroClosed += 1; },
  };
  const zeroMat = await materializeLobsRaw([[zeroClob]], 0);
  assert.equal(zeroMat.cellsCut, true);
  assert.equal(zeroMat.rows[0][0], "");
  assert.equal(zeroClosed, 1);

  // LOB read errors propagate instead of turning into SQL NULL, and remaining LOBs are closed.
  let errClosed = 0;
  let afterClosed = 0;
  const badClob = {
    type: { num: 2017, name: "DB_TYPE_CLOB" },
    length: 20,
    async getData() { throw new Error("ORA-22990"); },
    async close() { errClosed += 1; },
  };
  const afterClob = {
    type: { num: 2017, name: "DB_TYPE_CLOB" },
    length: 20,
    async getData() { throw new Error("should not read after failure"); },
    async close() { afterClosed += 1; },
  };
  await assert.rejects(
    () => materializeLobsRaw([[badClob, afterClob]], EXPORT_BYTES_MAX),
    /LOB read error: ORA-22990/,
  );
  assert.equal(errClosed, 1);
  assert.equal(afterClosed, 1);
});

test("request-trust fails closed on bad connection.admit returns, throwing connectionVerdict, and missing remoteAddress", () => {
  assert.equal(remoteAddressAllowed({ socket: { remoteAddress: undefined } }), false);
  assert.equal(remoteAddressAllowed({ socket: { remoteAddress: "" } }), false);
  assert.equal(remoteAddressAllowed({ socket: { remoteAddress: "127.0.0.1" } }), true);
  assert.equal(remoteAddressAllowed({ socket: { remoteAddress: "192.168.1.5" } }), false);
  const validReq = {
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
  };
  assert.equal(
    loopbackRequest({
      socket: { remoteAddress: undefined },
      headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
    }),
    false,
  );

  // connection.admit returning null, primitive, or thenable must fail closed with 403.
  assert.deepEqual(connectionVerdict({ admit: () => null }, validReq), { status: 403 });
  assert.deepEqual(connectionVerdict({ admit: () => undefined }, validReq), { status: 403 });
  assert.deepEqual(connectionVerdict({ admit: () => true }, validReq), { status: 403 });
  assert.deepEqual(connectionVerdict({ admit: () => Promise.resolve({}) }, validReq), { status: 403 });
  assert.deepEqual(connectionVerdict({ admit: () => ({ rejection: 401 }) }, validReq), { status: 401 });
  assert.equal(connectionVerdict({ admit: () => ({ peer: "ok" }) }, validReq), true);

  // If ctx.get("connection") returns a non-null object and connectionVerdict throws, fail closed (403).
  const throwingCtx = {
    get(name) {
      if (name === "connection") return { admit() { throw new Error("boom"); } };
      return undefined;
    },
  };
  assert.deepEqual(requestTrustDecision(validReq, throwingCtx), { status: 403 });
});

test("http.js redacts prefixed secret keys and sets X-Content-Type-Options: nosniff", async () => {
  const msg = safeMessage(new Error("db_password=s1 access_token=s2 client.secret=s3 my_api_key=s4"));
  assert.equal(msg.includes("s1"), false);
  assert.equal(msg.includes("s2"), false);
  assert.equal(msg.includes("s3"), false);
  assert.equal(msg.includes("s4"), false);

  let capturedHeaders;
  json({
    writeHead(_status, headers) { capturedHeaders = headers; },
    end() {},
  }, 200, { ok: true });
  assert.equal(capturedHeaders["X-Content-Type-Options"], "nosniff");

  // 413 response also sets nosniff.
  const bigReq = Readable.from([Buffer.from("x".repeat(64))]);
  bigReq.method = "POST";
  bigReq.headers = { "content-type": "application/json" };
  bigReq.destroy = () => {};
  let tooLargeStatus = 0;
  let tooLargeHeaders = {};
  const tooLargeRes = {
    writableEnded: false,
    writeHead(status, headers) { tooLargeStatus = status; tooLargeHeaders = headers; },
    end(_body, cb) { this.writableEnded = true; if (cb) cb(); },
  };
  await parseJson(bigReq, tooLargeRes, 10);
  assert.equal(tooLargeStatus, 413);
  assert.equal(tooLargeHeaders["X-Content-Type-Options"], "nosniff");
});

test("secret.js covers new secret filenames, extensions, dirs, and backslash paths", () => {
  for (const name of ["environments.local.json", ".envrc", ".git-credentials", ".pypirc", "AuthKey.p8"]) {
    assert.equal(isSecretFile(name), true, `expected ${name} to be secret`);
  }
  assert.equal(isSecretPath(".kube/config"), true);
  assert.equal(isSecretPath(".docker\\config.json"), true);
  assert.equal(isForbiddenPath("a\\.git\\config"), true);
  assert.equal(isForbiddenPath("a\\.kube\\config"), true);
});

test("live eviction hooks clear oracleDefaultSchema on dropLive, dropLivePrefix, and closeAllLive", async () => {
  await closeAllLive();
  _rememberOracleDefaultSchema("ws1:o1::oracle::svc||", "ws1:o1::oracle::svc||app");
  _rememberOracleDefaultSchema("ws1:o2::oracle::svc||", "ws1:o2::oracle::svc||app");
  _rememberOracleDefaultSchema("ws2:o3::oracle::svc||", "ws2:o3::oracle::svc||app");
  assert.equal(_oracleDefaultSchemaSize(), 3);

  await dropLive("ws1:o1");
  assert.equal(_oracleDefaultSchemaSize(), 2);

  await dropLivePrefix("ws1:");
  assert.equal(_oracleDefaultSchemaSize(), 1);

  await closeAllLive();
  assert.equal(_oracleDefaultSchemaSize(), 0);
});

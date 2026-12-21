import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSqlFile } from "../lib/database/sqlfile.js";
import { readConfigRaw } from "../lib/database/config.js";
import { detectWorkspaceConnections } from "../lib/database/detect.js";
import {
  splitSqlSpans,
  leadingSqlHeaderLength,
  destructiveStatements,
  statementCommand,
  resultOf,
} from "../lib/database/sql.js";
import { convertLogToSql } from "../lib/database/log-to-sql.js";
import { commandBlocked, removeKey, scanKeys } from "../lib/database/engines/redis.js";
import { remoteAddressAllowed, loopbackRequest } from "../lib/request-trust.js";
import { isSecretFile } from "../lib/secret.js";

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

test("log-to-sql quotes malicious numeric and boolean parameters", () => {
  const log = [
    "Preparing: SELECT * FROM users WHERE id = ? AND active = ?",
    "Parameters: 1; DROP TABLE users(Integer), false OR 1=1(Boolean)",
  ].join("\n");
  const out = convertLogToSql(log);
  assert.equal(out.ok, true);
  assert.ok(out.sql.includes("'1; DROP TABLE users'"));
  assert.ok(out.sql.includes("'false OR 1=1'"));
});

test("redis engine security & edge cases: BLOCKED_COMMANDS, removeKey validation, scanKeys dedupe", async () => {
  for (const cmd of ["RESET", "HELLO 3", "WATCH k", "UNWATCH", "READONLY", "READWRITE", "ASKING"]) {
    assert.equal(commandBlocked(cmd), true, `expected ${cmd} to be blocked`);
  }
  assert.equal(commandBlocked("GET foo"), false);

  const conn = { id: "r1", type: "redis", host: "127.0.0.1", port: 6379 };
  for (const badDb of ["", null, undefined, 1.5, -1, "abc"]) {
    await assert.rejects(() => removeKey(conn, { key: "k", database: badDb }), /bad-db/);
  }

  let calls = 0;
  const fakeClient = {
    async scan(cursor) {
      calls += 1;
      if (calls === 1) return ["1", ["a", "b"]];
      return ["0", ["b", "c", "a"]];
    },
  };
  const keys = await scanKeys(fakeClient, 10);
  assert.deepEqual(keys, ["a", "b", "c"]);
});

test("request-trust fails closed when socket exists with missing remoteAddress", () => {
  assert.equal(remoteAddressAllowed({ socket: { remoteAddress: undefined } }), false);
  assert.equal(remoteAddressAllowed({ socket: { remoteAddress: "" } }), false);
  assert.equal(remoteAddressAllowed({ socket: { remoteAddress: "127.0.0.1" } }), true);
  assert.equal(remoteAddressAllowed({ socket: { remoteAddress: "192.168.1.5" } }), false);
  assert.equal(
    loopbackRequest({
      socket: { remoteAddress: undefined },
      headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
    }),
    false,
  );
});

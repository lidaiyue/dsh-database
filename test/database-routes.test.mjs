import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apply } from "../lib/database/index.js";

function mount(gate) {
  let handler = null;
  const ctx = {
    inject(names, cb) {
      cb({
        effect(fn) { fn(); },
        webServer: { register(route) { handler = route.handler; return () => {}; } },
      });
    },
  };
  apply(ctx, gate);
  return (path, body, extraHeaders) => new Promise((resolve) => {
    const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
    req.method = "POST";
    req.url = "/plugins/dsh-database" + path;
    req.headers = {
      "content-type": "application/json",
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "sec-fetch-site": "same-origin",
      ...(extraHeaders || {}),
    };
    const chunks = [];
    const res = {
      writableEnded: false,
      writeHead(status) { this.status = status; },
      end(buf) {
        this.writableEnded = true;
        chunks.push(Buffer.from(buf || ""));
        resolve({ status: this.status, body: JSON.parse(Buffer.concat(chunks).toString() || "{}") });
      },
    };
    handler(req, res);
  });
}

test("config route detects on demand, saves db/connection.json and creates a default SQL file", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dsh-database-routes-"));
  await writeFile(join(cwd, ".env"), "DATABASE_URL=postgres://u:p@localhost:5432/db\n");
  const call = mount({
    check: async (value) => (value === cwd || String(value).startsWith(cwd)
      ? { ok: true }
      : { ok: false, error: "cwd-not-workspace" }),
  });

  let reply = await call("/config", { cwd });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.exists, false);
  assert.equal(reply.body.needsInit, true);
  assert.equal(reply.body.detected, undefined, "opening the panel must not scan automatically");

  reply = await call("/config/detect", { cwd });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.detected.length, 1);
  assert.equal(reply.body.detected[0].name, "u");
  const detected = reply.body.detected;

  // No config file yet, so connection operations refuse to start.
  reply = await call("/children", { cwd, id: "u", path: { kind: "root" } });
  assert.equal(reply.status, 404);
  assert.equal(reply.body.error, "connection-not-found");

  // The editor completion route resolves a workspace connection too (rather
  // than falling through to the generic unknown-path response).
  reply = await call("/completion", { cwd, id: "u", database: "db" });
  assert.equal(reply.status, 404);
  assert.equal(reply.body.error, "connection-not-found");

  reply = await call("/config/save", { cwd, connections: detected });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.connections[0].hasPassword, true);
  assert.equal(reply.body.defaultSql, "db/query.sql");

  reply = await call("/sqlfiles", { cwd });
  assert.deepEqual(reply.body.files.map((item) => item.rel), ["db/query.sql"]);
  reply = await call("/sqlfile", { cwd, rel: "db/query.sql" });
  assert.equal(reply.status, 200);
  assert.match(reply.body.text, /^-- @connection: u/);

  reply = await call("/config", { cwd });
  assert.equal(reply.body.exists, true);
  assert.equal(reply.body.configPath, "db/connection.json");
  assert.equal(reply.body.needsInit, false);
  assert.equal(reply.body.detected, undefined);
  assert.equal(reply.body.connections.length, 1);

  reply = await call("/config", { cwd: "/etc" });
  assert.equal(reply.status, 403);
  assert.equal(reply.body.error, "cwd-not-workspace");
});

test("SQL file routes are confined to db/ and survive validation failures", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dsh-database-routes-"));
  const call = mount({ check: async (value) => ({ ok: value === cwd || String(value).startsWith(cwd) }) });

  let reply = await call("/sqlfiles", { cwd });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.files, []);

  reply = await call("/sqlfile/save", { cwd, rel: "db/q.sql", text: "select 1;", create: true });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.ok, true);

  reply = await call("/sqlfiles", { cwd });
  assert.deepEqual(reply.body.files.map((item) => item.rel), ["db/q.sql"]);

  reply = await call("/sqlfile/save", { cwd, rel: "../escape.sql", text: "x", create: true });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.error, "bad-path");

  reply = await call("/sqlfile/rename", { cwd, rel: "db/q.sql", to: "db/r.sql" });
  assert.equal(reply.status, 200);

  reply = await call("/sqlfile/delete", { cwd, rel: "db/r.sql" });
  assert.equal(reply.status, 200);
  assert.equal((await call("/sqlfiles", { cwd })).body.files.length, 0);

  reply = await call("/sqlfile", { cwd, rel: "db/missing.sql" });
  assert.equal(reply.status, 404);

  // /sqlfile must refuse db/connection.json even if present.
  await writeFile(join(cwd, "db", "connection.json"), JSON.stringify({ connections: [{ password: "pw" }] }));
  reply = await call("/sqlfile", { cwd, rel: "db/connection.json" });
  assert.ok(reply.status === 400 || reply.status === 403);

  // Untrusted cross-site Origin must be rejected with 403.
  reply = await call("/config", { cwd }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" });
  assert.equal(reply.status, 403);
  assert.equal(reply.body.error, "request-not-trusted");
});

test("settings route saves machine-local Oracle Instant Client path and rejects cross-site origins", async () => {
  const prevHome = process.env.DSH_HOME;
  const fakeHome = await mkdtemp(join(tmpdir(), "dsh-database-home-"));
  const fakeIc = await mkdtemp(join(tmpdir(), "dsh-database-ic-"));
  await writeFile(join(fakeIc, "libclntsh.dylib"), "");
  process.env.DSH_HOME = fakeHome;
  try {
    const call = mount({ check: async () => ({ ok: true }) });
    let reply = await call("/settings", {});
    assert.equal(reply.status, 200);
    assert.equal(reply.body.oracleInstantClient, "");

    reply = await call("/settings/save", { oracleInstantClient: fakeIc });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.ok, true);
    assert.equal(reply.body.oracleInstantClient, fakeIc);
    assert.equal(reply.body.effectiveDir, fakeIc);
    assert.equal(reply.body.source, "user-settings");
    assert.equal(reply.body.hasLib, true);
    assert.equal(reply.body.restartRequired, false);

    reply = await call("/settings/save", { oracleInstantClient: "/bad\0path" });
    assert.equal(reply.status, 400);
    assert.equal(reply.body.error, "bad-path");

    reply = await call("/settings/save", { oracleInstantClient: "/tmp/evil" }, {
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
    });
    assert.equal(reply.status, 403);
    assert.equal(reply.body.error, "request-not-trusted");
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { apply, resolveDraft, vendorRequestTrusted } from "../lib/database/index.js";
import { readConfigRaw } from "../lib/database/config.js";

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
  const request = (method, path, body, extraHeaders, socket) => new Promise((resolve) => {
    const req = method === "GET" || method === "HEAD"
      ? Readable.from([])
      : Readable.from([Buffer.from(JSON.stringify(body || {}))]);
    req.method = method;
    req.url = "/plugins/dsh-database" + path;
    req.socket = socket || { remoteAddress: "127.0.0.1" };
    req.headers = {
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
      host: "127.0.0.1:3000",
      origin: "http://127.0.0.1:3000",
      "sec-fetch-site": "same-origin",
      ...(extraHeaders || {}),
    };
    const chunks = [];
    const res = {
      writableEnded: false,
      headers: {},
      writeHead(status, headers) { this.status = status; this.headers = headers || {}; },
      end(buf) {
        this.writableEnded = true;
        chunks.push(Buffer.from(buf || ""));
        const text = Buffer.concat(chunks).toString();
        let parsed = {};
        try { parsed = JSON.parse(text || "{}"); } catch { parsed = { raw: text }; }
        resolve({ status: this.status, headers: this.headers, body: parsed });
      },
    };
    handler(req, res);
  });
  const call = (path, body, extraHeaders) => request("POST", path, body, extraHeaders);
  call.get = (path, extraHeaders, socket) => request("GET", path, null, extraHeaders, socket);
  return call;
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
  assert.equal(reply.headers["X-Content-Type-Options"], "nosniff");
  assert.equal(reply.body.detected.length, 1);
  assert.equal(reply.body.detected[0].name, "u");
  assert.equal("password" in reply.body.detected[0], false, "/config/detect must not return plaintext passwords");
  assert.equal(reply.body.detected[0].hasPassword, true);
  assert.equal(typeof reply.body.detected[0].passwordToken, "string");
  const detected = reply.body.detected;

  // Redirecting host with a detected passwordToken must NOT resolve the secret.
  const redirectedDraft = await resolveDraft(cwd, { ...detected[0], host: "attacker.example" });
  assert.equal(redirectedDraft.password, "");
  // Same destination resolves the detected secret for /test or /schemas drafts.
  const matchingDraft = await resolveDraft(cwd, detected[0]);
  assert.equal(matchingDraft.password, "p");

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
  // Secret resolved via passwordToken was persisted on disk.
  assert.equal((await readConfigRaw(cwd)).connections[0].password, "p");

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

  // Legacy GET /sqlfile JSONP branch is removed — GET returns 405.
  reply = await call.get("/sqlfile?rel=db/q.sql&cwd=" + encodeURIComponent(cwd) + "&callback=cb");
  assert.equal(reply.status, 405);
  assert.equal(reply.body.error, "method not allowed");
});

test("vendorRequestTrusted tightens origin, fetch-site, and remoteAddress checks", () => {
  assert.equal(vendorRequestTrusted({
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
  }), true);
  assert.equal(vendorRequestTrusted({
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" },
  }), true);
  // Reject same-site (different loopback port).
  assert.equal(vendorRequestTrusted({
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-site" },
  }), false);
  // Reject missing Origin AND missing Sec-Fetch-Site even if Sec-Fetch-Mode is set.
  assert.equal(vendorRequestTrusted({
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: "127.0.0.1:3000", "sec-fetch-mode": "no-cors" },
  }), false);
  // Reject non-loopback peer address.
  assert.equal(vendorRequestTrusted({
    socket: { remoteAddress: "10.0.0.5" },
    headers: { host: "127.0.0.1:3000", "sec-fetch-site": "same-origin" },
  }), false);
});

test("resolveDraft liveId changes when host, port, user, password, or TLS flags change", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dsh-database-draft-"));
  const base = { name: "app", type: "postgres", host: "127.0.0.1", port: 5432, user: "u", password: "p", ssl: false, sslAllowUntrusted: false };
  const d0 = await resolveDraft(cwd, base);
  const variants = [
    { ...base, host: "127.0.0.2" },
    { ...base, port: 5433 },
    { ...base, user: "u2" },
    { ...base, password: "p2" },
    { ...base, ssl: true },
    { ...base, ssl: true, sslAllowUntrusted: true },
  ];
  const ids = new Set([d0.liveId]);
  for (const variant of variants) {
    const d = await resolveDraft(cwd, variant);
    assert.notEqual(d.liveId, d0.liveId);
    ids.add(d.liveId);
  }
  assert.equal(ids.size, variants.length + 1);
});

test("STATUS_BY_CODE maps client validation errors to 400/403/413 instead of 500", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dsh-database-status-"));
  const call = mount({ check: async (value) => ({ ok: value === cwd || String(value).startsWith(cwd) }) });
  await call("/config/save", {
    cwd,
    connections: [
      { name: "r", type: "redis", host: "127.0.0.1", port: 6379 },
      { name: "p", type: "postgres", host: "127.0.0.1", port: 5432, user: "u", database: "db" },
    ],
  });

  // Redis preview -> redis-not-table -> 400
  let reply = await call("/preview", { cwd, id: "r", table: "t" });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.error, "redis-not-table");

  // Redis delete key with bad db -> 400
  reply = await call("/key/delete", { cwd, id: "r", key: "k", database: "bad" });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.error, "bad-db");

  // Non-redis delete key -> not-redis -> 400
  reply = await call("/key/delete", { cwd, id: "p", key: "k", database: "0" });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.error, "not-redis");

  // Empty script -> empty-sql -> 400
  reply = await call("/script", { cwd, id: "p", sql: "   " });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.error, "empty-sql");

  // Redis import with malformed JSON -> 400 invalid-json
  reply = await call("/import", { cwd, id: "r", sql: "{not-json" });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.error, "invalid-json");

  // Oversized import -> import-too-large -> 413
  reply = await call("/import", { cwd, id: "r", sql: "x".repeat(4 * 1024 * 1024 + 10) });
  assert.equal(reply.status, 413);
  assert.equal(reply.body.error, "import-too-large");

  // Regular routes enforce 1 MB body cap while /import retains higher cap.
  reply = await call("/query", { cwd, id: "p", sql: "x".repeat(1024 * 1024 + 1024) });
  assert.equal(reply.status, 413);
});

test("concurrent /config/save calls are serialized without losing password or overwriting state", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "dsh-database-race-"));
  const call = mount({ check: async (value) => ({ ok: value === cwd || String(value).startsWith(cwd) }) });

  const baseConn = { name: "main", type: "postgres", host: "127.0.0.1", port: 5432, user: "u", database: "db" };
  const [r1, r2] = await Promise.all([
    call("/config/save", { cwd, connections: [{ ...baseConn, password: "secret" }] }),
    call("/config/save", { cwd, connections: [{ ...baseConn, password: "" }] }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const stored = (await readConfigRaw(cwd)).connections[0];
  assert.equal(stored.name, "main");
  assert.equal(stored.password, "secret");
});

test("settings route saves machine-local Oracle Instant Client path and rejects cross-site origins", async () => {
  const prevHome = process.env.DSH_HOME;
  const fakeHome = await mkdtemp(join(tmpdir(), "dsh-database-home-"));
  const fakeIc = await mkdtemp(join(tmpdir(), "dsh-database-ic-"));
  const icLibName = process.platform === "darwin" ? "libclntsh.dylib" : process.platform === "win32" ? "oci.dll" : "libclntsh.so";
  await writeFile(join(fakeIc, icLibName), "");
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

    const missingIc = join(fakeHome, "does-not-exist");
    reply = await call("/settings/save", { oracleInstantClient: missingIc });
    assert.equal(reply.status, 400);
    assert.equal(reply.body.error, "invalid-oracle-client");

    const emptyIc = await mkdtemp(join(tmpdir(), "dsh-database-ic-empty-"));
    reply = await call("/settings/save", { oracleInstantClient: emptyIc });
    assert.equal(reply.status, 400);
    assert.equal(reply.body.error, "invalid-oracle-client");

    // Empty string clears the saved Instant Client path.
    reply = await call("/settings/save", { oracleInstantClient: "" });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.oracleInstantClient, "");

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

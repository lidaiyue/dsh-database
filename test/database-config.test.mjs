import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { normalizeOracleHost } from "../lib/database/engines/oracle.js";
import {
  sanitizeConnection,
  readConfigRaw,
  saveWorkspaceConfig,
  mergeConnections,
  publicConnection,
  loadWorkspaceConnections,
  readUserSettings,
  saveUserSettings,
  userSettingsPath,
  detectOracleInstantClientDir,
  resolveOracleInstantClient,
  listSqlFiles,
  writeSqlFileText,
  readSqlFileText,
  renameSqlFile,
  deleteSqlFile,
} from "../lib/database/config.js";
import { detectWorkspaceConnections } from "../lib/database/detect.js";
import { openSqlFile, bindSqlConnection } from "../lib/database/sqlfile.js";

async function workspace() {
  return mkdtemp(join(tmpdir(), "dsh-database-test-"));
}

test("detects connections from .env, compose, Spring, Rails and Django", async () => {
  const cwd = await workspace();
  await writeFile(join(cwd, ".env"), [
    "DATABASE_URL=postgres://app:secret@db.local:5433/appdb?sslmode=require",
    "REDIS_HOST=127.0.0.1",
    "REDIS_PORT=6380",
    "REDIS_PASSWORD=rpw",
  ].join("\n"));
  await writeFile(join(cwd, "docker-compose.yml"), [
    "services:",
    "  db:",
    "    image: mysql:8",
    "    ports:",
    '      - "3307:3306"',
    "    environment:",
    "      MYSQL_USER: app",
    "      MYSQL_PASSWORD: pass",
    "      MYSQL_DATABASE: shop",
    "  cache:",
    "    image: redis:7",
    "    ports:",
    '      - "6381:6379"',
  ].join("\n"));
  await mkdir(join(cwd, "src/main/resources"), { recursive: true });
  await writeFile(join(cwd, "src/main/resources/application.properties"), [
    "spring.datasource.url=jdbc:postgresql://localhost:5434/springdb",
    "spring.datasource.username=sp",
    "spring.datasource.password=spw",
  ].join("\n"));
  await mkdir(join(cwd, "config"), { recursive: true });
  await writeFile(join(cwd, "config/database.yml"), [
    "development:",
    "  adapter: sqlite3",
    "  database: dev.sqlite",
    "production:",
    "  adapter: postgresql",
    "  host: pg.internal",
    "  port: 5435",
    "  username: rails",
    "  password: railspw",
    "  database: railsdb",
  ].join("\n"));
  await writeFile(join(cwd, "settings.py"), [
    "DATABASES = {",
    "  'default': {",
    "    'ENGINE': 'django.db.backends.mysql',",
    "    'NAME': 'djdb',",
    "    'USER': 'dju',",
    "    'PASSWORD': 'djpw',",
    "    'HOST': '127.0.0.2',",
    "    'PORT': '3308',",
    "  }",
    "}",
  ].join("\n"));

  const list = await detectWorkspaceConnections(cwd);
  const byType = (type) => list.filter((item) => item.type === type);
  const pg = list.find((item) => item.host === "db.local");
  assert.equal(pg.name, "app");
  assert.equal(pg.port, 5433);
  assert.equal(pg.user, "app");
  assert.equal(pg.password, "secret");
  assert.equal(pg.database, "appdb");
  assert.equal(pg.ssl, true);
  const redis = list.find((item) => item.port === 6380);
  assert.equal(redis.password, "rpw");
  const composeMysql = list.find((item) => item.host === "127.0.0.1" && item.port === 3307);
  assert.equal(composeMysql.type, "mysql");
  assert.equal(composeMysql.database, "shop");
  const spring = list.find((item) => item.port === 5434);
  assert.equal(spring.type, "postgres");
  assert.equal(spring.user, "sp");
  const rails = list.find((item) => item.host === "pg.internal");
  assert.equal(rails.type, "postgres");
  assert.equal(rails.port, 5435);
  const django = list.find((item) => item.database === "djdb");
  assert.equal(django.type, "mysql");
  assert.equal(django.port, 3308);
  // Unique names even when several connections share a type.
  const names = list.map((item) => item.name.toLowerCase());
  assert.equal(new Set(names).size, names.length);
  assert.ok(byType("postgres").length >= 3);
});

test("returns no candidates for a project without database config", async () => {
  const cwd = await workspace();
  await writeFile(join(cwd, "README.md"), "# empty\n");
  assert.deepEqual(await detectWorkspaceConnections(cwd), []);
});

test("saves db/connection.json with 0600 and hides passwords in public shape", async () => {
  const cwd = await workspace();
  const rows = await saveWorkspaceConfig(cwd, [{
    name: "main",
    type: "postgres",
    host: "127.0.0.1",
    port: 5432,
    user: "app",
    password: "pw1",
    database: "app",
  }], []);
  const file = join(cwd, "db", "connection.json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const doc = JSON.parse(await readFile(file, "utf8"));
  assert.equal(doc.version, 1);
  assert.equal(doc.connections[0].password, "pw1");
  assert.equal(rows[0].password, "pw1");
  assert.equal(publicConnection(rows[0]).hasPassword, true);
  assert.equal("password" in publicConnection(rows[0]), false);
  assert.equal((await readConfigRaw(cwd)).connections[0].password, "pw1");
});

test("blank password keeps the stored secret only when destination is unchanged", () => {
  const previous = [{
    name: "main",
    type: "postgres",
    host: "db.local",
    port: 5432,
    user: "app",
    password: "stored",
    database: "app",
    ssl: true,
    sslAllowUntrusted: false,
    schemas: [],
    hideBuiltinDatabases: true,
  }];
  const same = mergeConnections(previous, [{ name: "main", type: "postgres", host: "db.local", port: 5432, user: "app", password: "", database: "app2", ssl: true }]);
  assert.equal(same[0].password, "stored");
  const moved = mergeConnections(previous, [{ name: "main", type: "postgres", host: "evil.local", port: 5432, user: "app", password: "", database: "app", ssl: true }]);
  assert.equal(moved[0].password, "");
  const downgraded = mergeConnections(previous, [{ name: "main", type: "postgres", host: "db.local", port: 5432, user: "app", password: "", database: "app", ssl: false }]);
  assert.equal(downgraded[0].password, "");
  assert.throws(() => mergeConnections([], [
    { name: "a", type: "postgres" },
    { name: "A", type: "mysql" },
  ]), /duplicate-connection/);
});

test("legacy passwordEnv is ignored and Redis database index is preserved", async () => {
  const cwd = await workspace();
  await writeFile(join(cwd, ".env"), "DB_PASS=from-file\n");
  await saveWorkspaceConfig(cwd, [
    { name: "pg-main", type: "postgres", host: "127.0.0.1", port: 5432, user: "app", password: "pw", passwordEnv: "DB_PASS", database: "app" },
    { name: "cache", type: "redis", host: "127.0.0.1", port: 6379, password: "rpw", passwordEnv: "DB_PASS", database: "5" },
  ], []);
  const { connections } = await loadWorkspaceConnections(cwd);
  const pg = connections.find((row) => row.name === "pg-main");
  const redis = connections.find((row) => row.name === "cache");
  assert.equal(pg.password, "pw");
  assert.equal("passwordEnv" in pg, false);
  assert.equal(redis.password, "rpw");
  assert.equal(redis.database, "5");
});

test("oracle host keeps only the host part of a pasted connect identifier", () => {
  assert.equal(normalizeOracleHost("@192.168.9.67"), "192.168.9.67");
  assert.equal(normalizeOracleHost(" user/pass@db.example "), "db.example");
  assert.equal(normalizeOracleHost("db.example"), "db.example");
  const saved = sanitizeConnection({ name: "o", type: "oracle", host: "@192.168.9.67", port: 1521, database: "orcl" });
  assert.equal(saved.host, "192.168.9.67");
  const pg = sanitizeConnection({ name: "p", type: "postgres", host: "@pg.local", port: 5432 });
  assert.equal(pg.host, "@pg.local");
});

test("contextual config fields from a workspace file are ignored", async () => {
  const cwd = await workspace();
  await mkdir(join(cwd, "db"), { recursive: true });
  await writeFile(join(cwd, "db", "connection.json"), JSON.stringify({
    version: 1,
    connections: [{
      name: "main",
      type: "oracle",
      host: "127.0.0.1",
      port: 1521,
      instantClient: "/tmp/evil/lib",
      instantClientEnv: "ORACLE_CLIENT",
      extra: "drop-me",
    }],
  }));
  const parsed = await readConfigRaw(cwd);
  assert.equal(parsed.connections[0].instantClient, undefined);
  assert.equal(parsed.connections[0].instantClientEnv, "ORACLE_CLIENT");
  assert.equal(parsed.connections[0].extra, undefined);
});

test("SQL files under db are listed, saved, renamed and deleted safely", async () => {
  const cwd = await workspace();
  assert.deepEqual(await listSqlFiles(cwd), []);
  await writeSqlFileText(cwd, "db/query.sql", "select 1;", true);
  await writeSqlFileText(cwd, "db/sub/second.sql", "select 2;", true);
  const files = await listSqlFiles(cwd);
  assert.deepEqual(files.map((item) => item.rel), ["db/query.sql", "db/sub/second.sql"]);
  assert.equal(await readSqlFileText(cwd, "db/query.sql"), "select 1;");
  await renameSqlFile(cwd, "db/query.sql", "db/renamed.sql");
  assert.deepEqual((await listSqlFiles(cwd)).map((item) => item.rel), ["db/renamed.sql", "db/sub/second.sql"]);
  await deleteSqlFile(cwd, "db/renamed.sql");
  assert.deepEqual((await listSqlFiles(cwd)).map((item) => item.rel), ["db/sub/second.sql"]);
});

test("SQL file routes reject traversal, non-db paths and escaping symlinks", async () => {
  const cwd = await workspace();
  await mkdir(join(cwd, "db"), { recursive: true });
  await writeFile(join(cwd, "outside.sql"), "secret");
  await writeSqlFileText(cwd, "db/ok.sql", "select 1;", true);
  for (const rel of ["../outside.sql", "db/../outside.sql", "/etc/passwd", "other/ok.sql", "db/ev il.sh", "db/x.txt"]) {
    await assert.rejects(() => writeSqlFileText(cwd, rel, "x", true), /bad-path/, rel);
  }
  await assert.rejects(() => readSqlFileText(cwd, "../outside.sql"), /bad-path/);
  await symlink(join(cwd, "outside.sql"), join(cwd, "db", "link.sql"));
  await assert.rejects(() => readSqlFileText(cwd, "db/link.sql"), /outside/);
  await assert.rejects(() => writeSqlFileText(cwd, "db/link.sql", "x", true), /outside/);
  await assert.rejects(() => renameSqlFile(cwd, "db/link.sql", "db/other.sql"), /outside/);
  await assert.rejects(() => deleteSqlFile(cwd, "db/link.sql"), /outside/);
  // A normal file still works after the hostile rows.
  assert.equal(await readSqlFileText(cwd, "db/ok.sql"), "select 1;");
});

test("reads legacy db/connections.json when the new canonical file is absent", async () => {
  const cwd = await workspace();
  await mkdir(join(cwd, "db"), { recursive: true });
  await writeFile(join(cwd, "db", "connections.json"), JSON.stringify({
    version: 1,
    connections: [{ name: "legacy", type: "postgres", host: "127.0.0.1", port: 5432, user: "pg", database: "app" }],
  }));
  const parsed = await readConfigRaw(cwd);
  assert.equal(parsed.exists, true);
  assert.equal(parsed.rel, "db/connections.json");
  assert.equal(parsed.connections[0].name, "legacy");
});

test("detects prefixed env keys and Spring YAML with placeholders", async () => {
  const cwd = await workspace();
  await writeFile(join(cwd, ".env"), [
    "SPRING_PROFILES_ACTIVE=dev",
    "CBSAAS_SSR_DB_URL=jdbc:postgresql://127.0.0.1:15432/cbsaas?reWriteBatchedInserts=true",
    "CBSAAS_SSR_DB_USERNAME=postgres",
    "CBSAAS_SSR_DB_PASSWORD=secret",
    "CBSAAS_SSR_DB_MAX_POOL_SIZE=20",
    "CBSAAS_SSR_REDIS_HOST=127.0.0.1",
    "CBSAAS_SSR_REDIS_PORT=16379",
    "CBSAAS_SSR_REDIS_DATABASE=5",
    "CBSAAS_SSR_REDIS_PASSWORD=rpw",
    "CBSAAS_SSR_REDIS_SSL_ENABLED=false",
  ].join("\n"));
  await mkdir(join(cwd, "src/main/resources"), { recursive: true });
  await writeFile(join(cwd, "src/main/resources/application-dev.yml"), [
    "# 数据源配置",
    "spring:",
    "  datasource:",
    "    url: ${CBSAAS_SSR_DB_URL:jdbc:postgresql://127.0.0.1:5432/cbsaas?reWriteBatchedInserts=true}",
    "    username: ${CBSAAS_SSR_DB_USERNAME:postgres}",
    "    password: ${CBSAAS_SSR_DB_PASSWORD:postgres}",
    "--- # redis 单机配置",
    "spring.data:",
    "  redis:",
    "    host: ${CBSAAS_SSR_REDIS_HOST:127.0.0.1}",
    "    port: ${CBSAAS_SSR_REDIS_PORT:6379}",
    "    database: ${CBSAAS_SSR_REDIS_DATABASE:5}",
    "    password: ${CBSAAS_SSR_REDIS_PASSWORD:}",
  ].join("\n"));
  const list = await detectWorkspaceConnections(cwd);
  assert.equal(list.length, 2, JSON.stringify(list.map((item) => item.name)));
  const pg = list.find((item) => item.type === "postgres");
  assert.equal(pg.port, 15432);
  assert.equal(pg.user, "postgres");
  assert.equal(pg.password, "secret");
  assert.equal(pg.database, "cbsaas");
  const redis = list.find((item) => item.type === "redis");
  assert.equal(redis.port, 16379);
  assert.equal(redis.password, "rpw");
});

test("sqlfile annotations use the workspace connection name", async () => {
  const cwd = await workspace();
  await writeSqlFileText(cwd, "db/bound.sql", "-- @connection: main\nselect 1;\n", true);
  const opened = await openSqlFile(cwd, "db/bound.sql");
  assert.equal(opened.connId, "main");
  assert.equal(bindSqlConnection("select 1;", "analytics"), "-- @connection: analytics\nselect 1;");
  const rebound = bindSqlConnection("-- @connection: old\n-- @dsh-connection 1234\nselect 1;", "new");
  assert.equal(rebound, "-- @connection: new\nselect 1;");
  assert.equal(bindSqlConnection(rebound, ""), "select 1;");
});

test("user settings store oracleInstantClient privately with mode 0600 and expand ~", async () => {
  const prevHome = process.env.DSH_HOME;
  const fakeHome = await workspace();
  process.env.DSH_HOME = fakeHome;
  try {
    assert.deepEqual(await readUserSettings(), { oracleInstantClient: "" });
    const saved = await saveUserSettings({ oracleInstantClient: "~/oracle/instantclient_23_26" });
    assert.ok(saved.oracleInstantClient.endsWith(join("oracle", "instantclient_23_26")));
    assert.equal((await stat(userSettingsPath())).mode & 0o777, 0o600);
    assert.deepEqual(await readUserSettings(), saved);
    await assert.rejects(() => saveUserSettings({ oracleInstantClient: "/bad\0path" }), /bad-path/);
    await assert.rejects(() => saveUserSettings({ oracleInstantClient: "/bad\npath" }), /bad-path/);
    assert.deepEqual(await saveUserSettings({ oracleInstantClient: "" }), { oracleInstantClient: "" });
  } finally {
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
  }
});

test("detectOracleInstantClientDir picks newest version containing native lib", async () => {
  const root = await workspace();
  const v19 = join(root, "instantclient_19_16");
  const v23 = join(root, "instantclient_23_26");
  const empty = join(root, "instantclient_25_0");
  await mkdir(v19, { recursive: true });
  await mkdir(v23, { recursive: true });
  await mkdir(empty, { recursive: true });
  await writeFile(join(v19, "libclntsh.dylib"), "");
  await writeFile(join(v23, "libclntsh.dylib"), "");
  const found = await detectOracleInstantClientDir({
    platform: "darwin",
    roots: { direct: [], scan: [root], nested: [] },
  });
  assert.equal(found, v23);
  const none = await detectOracleInstantClientDir({
    platform: "darwin",
    roots: { direct: [empty], scan: [], nested: [] },
  });
  assert.equal(none, "");
});

test("resolveOracleInstantClient ignores workspace .env and follows process-env env-ref > user-settings > standard process-env > auto-detect", async () => {
  const cwd = await workspace();
  const scanRoot = await workspace();
  const autoDir = join(scanRoot, "instantclient_23_26");
  await mkdir(autoDir, { recursive: true });
  await writeFile(join(autoDir, "libclntsh.dylib"), "");
  const oracleHome = await workspace();
  await mkdir(join(oracleHome, "lib"), { recursive: true });
  await writeFile(join(oracleHome, "lib", "libclntsh.dylib"), "");

  // Workspace .env MUST NOT trigger dlopen via instantClientEnv.
  await writeFile(join(cwd, ".env"), "MY_IC=/from/workspace-evil\n");

  const baseOpts = {
    platform: "darwin",
    roots: { direct: [], scan: [scanRoot], nested: [] },
  };

  // 0. workspace .env is ignored even when instantClientEnv names it
  assert.deepEqual(
    await resolveOracleInstantClient(cwd, { instantClientEnv: "MY_IC" }, {
      ...baseOpts,
      settings: { oracleInstantClient: "" },
      env: {},
    }),
    { dir: autoDir, source: "auto-detect" },
  );

  // 1. process.env env-ref wins over everything
  assert.deepEqual(
    await resolveOracleInstantClient(cwd, { instantClientEnv: "MY_IC" }, {
      ...baseOpts,
      settings: { oracleInstantClient: "/from/user-settings" },
      env: { MY_IC: "/from/env-ref", ORACLE_INSTANT_CLIENT: "/from/process-env" },
    }),
    { dir: "/from/env-ref", source: "env-ref" },
  );

  // 2. user-settings wins over process-env and auto-detect
  assert.deepEqual(
    await resolveOracleInstantClient(cwd, {}, {
      ...baseOpts,
      settings: { oracleInstantClient: "/from/user-settings" },
      env: { ORACLE_INSTANT_CLIENT: "/from/process-env" },
    }),
    { dir: "/from/user-settings", source: "user-settings" },
  );

  // 3. ORACLE_INSTANT_CLIENT wins over OCI_LIB_DIR and ORACLE_HOME
  assert.deepEqual(
    await resolveOracleInstantClient(cwd, {}, {
      ...baseOpts,
      settings: { oracleInstantClient: "" },
      env: { ORACLE_INSTANT_CLIENT: "/from/oic", OCI_LIB_DIR: "/from/oci", ORACLE_HOME: oracleHome },
    }),
    { dir: "/from/oic", source: "process-env" },
  );

  // 4. ORACLE_HOME/lib is discovered when libclntsh.dylib lives under lib/
  assert.deepEqual(
    await resolveOracleInstantClient(cwd, {}, {
      ...baseOpts,
      settings: { oracleInstantClient: "" },
      env: { ORACLE_HOME: oracleHome },
    }),
    { dir: join(oracleHome, "lib"), source: "process-env" },
  );

  // 5. auto-detect fallback when nothing else is configured
  assert.deepEqual(
    await resolveOracleInstantClient(cwd, {}, {
      ...baseOpts,
      settings: { oracleInstantClient: "" },
      env: {},
    }),
    { dir: autoDir, source: "auto-detect" },
  );
});

test("Redis connections preserve ssl and sslAllowUntrusted across sanitize, public shape, and rediss:// detect", async () => {
  const cwd = await workspace();
  await writeFile(join(cwd, ".env"), "REDIS_URL=rediss://:rsecret@redis.internal:6380/2\n");
  const detected = await detectWorkspaceConnections(cwd);
  assert.equal(detected.length, 1);
  assert.equal(detected[0].type, "redis");
  assert.equal(detected[0].ssl, true);
  assert.equal(detected[0].database, "2");

  const sanitized = sanitizeConnection({
    name: "tls-redis",
    type: "redis",
    host: "redis.internal",
    port: 6380,
    password: "rpw",
    ssl: true,
    sslAllowUntrusted: true,
  });
  assert.equal(sanitized.ssl, true);
  assert.equal(sanitized.sslAllowUntrusted, true);
  assert.equal(publicConnection(sanitized).ssl, true);
  assert.equal(publicConnection(sanitized).sslAllowUntrusted, true);

  // Downgrading Redis TLS drops the stored password.
  const downgraded = mergeConnections([sanitized], [{
    name: "tls-redis",
    type: "redis",
    host: "redis.internal",
    port: 6380,
    password: "",
    ssl: false,
  }]);
  assert.equal(downgraded[0].password, "");
});

test("saveWorkspaceConfig rethrows invalid-config instead of wiping existing file", async () => {
  const cwd = await workspace();
  await mkdir(join(cwd, "db"), { recursive: true });
  const file = join(cwd, "db", "connection.json");
  await writeFile(file, "{corrupt json");
  await assert.rejects(
    () => saveWorkspaceConfig(cwd, (rows) => rows.concat([{
      name: "new-conn",
      type: "postgres",
      host: "127.0.0.1",
      port: 5432,
    }])),
    /invalid-config/,
  );
  assert.equal(await readFile(file, "utf8"), "{corrupt json");
});

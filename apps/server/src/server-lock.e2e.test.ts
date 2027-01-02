import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import pg from "pg";
import { databaseHolder, lockDatabase, ServerAlreadyRunningError } from "./server-lock.js";
import { startServer } from "./server.js";

const ADMIN_URL = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5439/app";
const name = `bento_server_lock_${process.pid}`;
const testUrl = new URL(ADMIN_URL);
testUrl.pathname = `/${name}`;
const url = testUrl.toString();
let admin: pg.Client;

before(async () => {
  admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`create database ${name}`);
});

after(async () => {
  await admin.query(`drop database if exists ${name} with (force)`);
  await admin.end();
});

const isOther = (port: number) => (err: unknown) => {
  assert.ok(err instanceof ServerAlreadyRunningError);
  assert.deepEqual(err.holder, { port, pid: process.pid, host: err.holder!.host, local: true });
  assert.match(err.message, new RegExp(`already running on http://127\\.0\\.0\\.1:${port} \\(process ${process.pid}\\)`));
  return true;
};

test("a database takes one server, and names the one it has", async () => {
  assert.equal(await databaseHolder(url), null);
  const first = await lockDatabase(url, 4400);
  await assert.rejects(lockDatabase(url, 4401, 0), isOther(4400));
  const elsewhere = await lockDatabase(ADMIN_URL, 4402, 0);
  await elsewhere.release();

  // A restart: the old server lets go while the new one is asking.
  const next = lockDatabase(url, 4403, 5_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await first.release();
  const second = await next;
  assert.equal((await databaseHolder(url))?.port, 4403);
  await second.release();
  assert.equal(await databaseHolder(url), null);
});

test("a server that lost its connection takes the database again", async () => {
  const lock = await lockDatabase(url, 4400);
  await admin.query("select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and application_name like 'bento-server %'", [name]);
  const deadline = Date.now() + 10_000;
  await new Promise((resolve) => setTimeout(resolve, 200));
  while (!(await databaseHolder(url)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await databaseHolder(url))?.port, 4400);
  await lock.release();
});

test("a second server does not start on the same database, whatever its port and data folder", async () => {
  const boot = async () =>
    startServer({
      migrate: true,
      quiet: true,
      env: {
        BENTO_MODE: "local",
        DATABASE_URL: url,
        BENTO_DATA_DIR: await mkdtemp(path.join(os.tmpdir(), "bento-lock-")),
        BENTO_SANDBOX_DRIVER: "local-process",
        PORT: "0",
      },
    });
  const first = await boot();
  try {
    await assert.rejects(boot(), ServerAlreadyRunningError);
  } finally {
    await first.stop();
  }
  await (await boot()).stop();
});

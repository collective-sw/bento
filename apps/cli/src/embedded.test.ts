import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ServerAlreadyRunningError } from "@bento/server";
import { parseCliOptions } from "./cli-options.js";
import { databaseTakenMessage, portTakenMessage, servePlan, startEmbedded } from "./embedded.js";

const base = { sandbox: "docker" as const, sandboxChosen: false, dataDir: "/d" };

test("serve on a machine with no Docker keeps its own database and runs agents as processes", () => {
  assert.deepEqual(servePlan(base, false, false), { database: "own", sandbox: "local-process" });
});

test("serve with Docker keeps the container database and the Docker sandbox", () => {
  assert.deepEqual(servePlan(base, true, false), { database: "docker", sandbox: "docker" });
});

test("a database serve once made stays the database after Docker is installed", () => {
  assert.deepEqual(servePlan(base, true, true), { database: "own", sandbox: "docker" });
});

test("a sandbox someone chose is never swapped, and --db is always used", () => {
  assert.deepEqual(servePlan({ ...base, sandboxChosen: true, db: "postgres://x/app" }, false, false), {
    database: "given",
    sandbox: "docker",
  });
});

async function answering(body: unknown, run: (port: number) => Promise<void>): Promise<void> {
  const http = createServer((_req, res) => res.end(JSON.stringify(body)));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  try {
    await run((http.address() as AddressInfo).port);
  } finally {
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
}

test("a second server says Bento is already running, and leaves the first one's files alone", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "bento-second-"));
  const key = path.join(dataDir, "remote-local.key");
  writeFileSync(key, "bnl_first\n");
  await answering({ ok: true, mode: "local" }, async (port) => {
    const options = parseCliOptions(["serve", "--remote", "--port", String(port), "--data-dir", dataDir]);
    const said: string[] = [];
    await assert.rejects(startEmbedded(options, (line) => said.push(line)), {
      message: `Bento is already running on http://127.0.0.1:${port}, so there is no need to start it again. See it with \`bento status\`, or stop it with \`bento stop\`.`,
    });
    assert.deepEqual(said, [], "no database was started and no migration ran");
  });
  assert.equal(readFileSync(key, "utf8"), "bnl_first\n");
  assert.deepEqual(readdirSync(dataDir), ["remote-local.key"]);
});

test("a taken port names a Bento that is still starting, or another program", async () => {
  await answering({ ok: false, starting: true }, async (port) => {
    assert.match(await portTakenMessage(port), /^Bento is already starting on /);
  });
  await answering({ hello: "world" }, async (port) => {
    assert.match(await portTakenMessage(port, "0.0.0.0"), /in use by another program/);
  });
});

test("a taken database names the server that has it and how to stop it", () => {
  const holder = { port: 4401, pid: 12, host: "devbox", local: true };
  assert.equal(
    databaseTakenMessage(new ServerAlreadyRunningError(holder)),
    "Bento is already running on http://127.0.0.1:4401 (process 12) with this database, and a database takes one server at a time. To stop that one: bento stop --port 4401",
  );
  assert.match(databaseTakenMessage(new ServerAlreadyRunningError({ ...holder, local: false })), /on devbox, port 4401 .* Stop that one on devbox first\.$/);
  assert.match(databaseTakenMessage(new ServerAlreadyRunningError(null)), /^Bento is already running with this database/);
});

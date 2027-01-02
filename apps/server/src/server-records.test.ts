import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { recordServer, runningServers } from "./server-records.js";

test("a running server is listed until it removes its record, and a dead one's record is dropped", async () => {
  const before = process.env.HOME;
  process.env.HOME = mkdtempSync(path.join(tmpdir(), "bento-records-"));
  try {
    assert.deepEqual(await runningServers(), []);
    const handle = await recordServer({ port: 4400, host: "127.0.0.1", dataDir: "/d", startedBy: "serve", remote: true });
    handle.update({ database: "own" });
    const [found] = await runningServers();
    assert.equal(found?.pid, process.pid);
    assert.equal(found?.database, "own");

    const dir = path.join(process.env.HOME, ".bento", "servers");
    const mine = path.join(dir, `${process.pid}.json`);
    const record = JSON.parse(readFileSync(mine, "utf8")) as Record<string, unknown>;
    // The parent is alive, but is not the process this record describes.
    const reused = path.join(dir, `${process.ppid}.json`);
    writeFileSync(reused, JSON.stringify({ ...record, pid: process.ppid }));
    writeFileSync(path.join(dir, "1.json"), "not json");
    assert.deepEqual((await runningServers()).map((server) => server.pid), [process.pid]);
    assert.equal(existsSync(reused), false);

    handle.remove();
    assert.deepEqual(await runningServers(), []);
    assert.deepEqual(readdirSync(dir), ["1.json"]);
  } finally {
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
  }
});

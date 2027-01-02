import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerRecord } from "@bento/server/server-records";
import type { ServerAnswer } from "./embedded.js";
import { systemdUnit } from "./remote.js";
import { chooseServers, describeServer, joinServers, readService, uptime } from "./servers.js";

const record = (change: Partial<ServerRecord> = {}): ServerRecord => ({
  pid: 100,
  commandHash: "x",
  port: 4400,
  host: "127.0.0.1",
  dataDir: "/home/me/.bento",
  startedBy: "serve",
  remote: true,
  startedAt: "2027-01-01T00:00:00Z",
  ...change,
});

const unit = systemdUnit(["/usr/bin/node", "/opt/cli.js", "serve", "--remote", "--port", "4410", "--data-dir", "/home/me/my data"], {});
const shown = (active: string, sub: string, pid = 0) => `MainPID=${pid}\nLoadState=loaded\nActiveState=${active}\nSubState=${sub}\n`;
const answers = (map: Record<string, ServerAnswer>) => async (base: string) => map[base] ?? "nothing";

test("the service's state, port and data folder are read from systemd and its unit", () => {
  assert.deepEqual(readService(shown("active", "running", 100), unit), {
    state: "running",
    pid: 100,
    port: 4410,
    dataDir: "/home/me/my data",
  });
  assert.equal(readService(shown("activating", "auto-restart"), unit)?.state, "retrying");
  assert.equal(readService(shown("failed", "failed"), unit)?.state, "failed");
  assert.equal(readService(shown("inactive", "dead"), unit)?.state, "stopped");
  assert.equal(readService("LoadState=not-found\nActiveState=inactive\n", ""), null);
});

test("a server the service runs is one server, with or without a record", async () => {
  const service = readService(shown("active", "running", 100), unit)!;
  const ask = answers({ "http://127.0.0.1:4410": "running" });
  const known = await joinServers([record({ port: 4410 })], service, 0, ask);
  assert.equal(known.length, 1);
  assert.equal(known[0]!.service, service);
  const older = await joinServers([], service, 0, ask);
  assert.equal(older.length, 1);
  assert.match(describeServer(older[0]!).join("\n"), /running on http:\/\/127\.0\.0\.1:4410\n.*bento\.service\n {2}Process {8}100\n/);
});

test("a server with no record is still found on the usual port, and another program is not", async () => {
  const found = await joinServers([], null, 0, answers({ "http://127.0.0.1:4400": "running" }));
  assert.match(describeServer(found[0]!)[1]!, /older version of Bento, or another account/);
  assert.deepEqual(await joinServers([], null, 0, answers({ "http://127.0.0.1:4400": "another program" })), []);
});

test("--port leaves out every other server", async () => {
  const ask = answers({ "http://127.0.0.1:4400": "running", "http://127.0.0.1:4455": "running" });
  const found = await joinServers([record(), record({ pid: 101, port: 4455 })], null, 4455, ask);
  assert.deepEqual(found.map((server) => server.port), [4455]);
});

test("a service that keeps failing does not read as running", async () => {
  const service = readService(shown("activating", "auto-restart"), unit);
  const [found] = await joinServers([], service, 0, answers({}));
  assert.match(describeServer(found!)[0]!, /keeps failing to start/);
});

test("stop takes the only server, and asks which when there are several", async () => {
  const two = await joinServers([record(), record({ pid: 101, port: 4455, startedBy: "app" })], null, 0, answers({ "http://127.0.0.1:4400": "running" }));
  assert.equal(chooseServers(two.slice(0, 1), false).length, 1);
  assert.equal(chooseServers(two, true).length, 2);
  const asked = chooseServers(two, false);
  assert.match(String(asked), /--port 4400\tStarted by bento serve --remote\n.*--port 4455\tStarted by the Bento app/);
});

test("uptime is said in its largest unit", () => {
  const since = "2027-01-01T00:00:00Z";
  const after = (minutes: number) => uptime(since, Date.parse(since) + minutes * 60_000);
  assert.equal(after(0.5), "less than a minute");
  assert.equal(after(1), "1 minute");
  assert.equal(after(150), "2 hours");
  assert.equal(after(3 * 24 * 60), "3 days");
});

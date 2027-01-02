import assert from "node:assert/strict";
import test from "node:test";
import { connectionLines, remoteEnv, serveCommand, systemdUnit, waitForService } from "./remote.js";

test("the service runs this CLI's serve --remote with the chosen port and data", () => {
  const command = serveCommand({ port: 4410, dataDir: "/home/me/.bento", sandbox: "docker" });
  assert.equal(command[0], process.execPath);
  assert.deepEqual(command.slice(-8), ["serve", "--remote", "--port", "4410", "--data-dir", "/home/me/.bento", "--sandbox", "docker"]);
  assert.deepEqual(
    serveCommand({ port: 1, dataDir: "/d", sandbox: "local-process", db: "postgres://x/app" }).slice(-2),
    ["--db", "postgres://x/app"],
  );
});

test("serving remotely turns beta features on, unless they were set by hand", () => {
  assert.deepEqual(remoteEnv({ remote: true }, {}), { BENTO_REMOTE_ACCESS: "true", BENTO_BETA_FEATURES: "true" });
  assert.equal(remoteEnv({ remote: true }, { BENTO_BETA_FEATURES: "false" }).BENTO_BETA_FEATURES, "false");
  assert.deepEqual(remoteEnv({ remote: false }, {}), {});
});

test("the unit restarts on failure, keeps the PATH, and quotes what needs it", () => {
  const unit = systemdUnit(["/usr/bin/node", "/opt/bento cli/cli.js", "serve", "--remote"], { PATH: "/usr/bin:/home/me/.local/bin" });
  assert.match(unit, /^ExecStart=\/usr\/bin\/node "\/opt\/bento cli\/cli\.js" serve --remote$/m);
  assert.match(unit, /^Environment=PATH=\/usr\/bin:\/home\/me\/\.local\/bin$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^KillMode=mixed$/m);
  assert.match(unit, /^WantedBy=default\.target$/m);
});

test("the connection lines name the SSH login, the port, and a connection string", () => {
  const lines = connectionLines("bnt_abc", 4400, "192.168.1.9");
  assert.match(lines[0]!, /bnt_abc/);
  assert.match(lines[1]!, /@.* port 4400/);
  assert.match(lines[2]!, /bento:\/\/192\.168\.1\.9:4400#bnt_abc/);
  assert.equal(connectionLines("bnt_abc", 4400).length, 2, "on loopback only SSH reaches it");
});

test("the service leaves the sandbox open when nobody chose one", () => {
  const command = serveCommand({ port: 4400, dataDir: "/d", sandbox: "docker", sandboxChosen: false });
  assert.equal(command.includes("--sandbox"), false);
});

test("setup waits for the service to answer, and stops waiting once it ended", async () => {
  let asked = 0;
  const never = async () => false;
  assert.equal(await waitForService({ ready: async () => ++asked === 3, failed: never }, 1_000, 1), "ready");
  assert.equal(asked, 3);
  assert.equal(await waitForService({ ready: never, failed: async () => true }, 1_000, 1), "failed");
  assert.equal(await waitForService({ ready: never, failed: never }, 5, 1), "waiting");
});

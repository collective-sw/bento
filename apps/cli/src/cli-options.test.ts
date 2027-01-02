import assert from "node:assert/strict";
import test from "node:test";
import { HELP, parseCliOptions, REMOTE_DEFAULT_PORT } from "./cli-options.js";

test("uninstall is a standalone command without a confirmation bypass", () => {
  assert.equal(parseCliOptions(["uninstall"]).command, "uninstall");
  assert.match(HELP, /^ {2}uninstall\s/m);
  assert.throws(() => parseCliOptions(["uninstall", "--yes"]));
  assert.throws(() => parseCliOptions(["uninstall", "Y"]));
});

test("update is a standalone command with no version argument", () => {
  assert.equal(parseCliOptions(["update"]).command, "update");
  assert.match(HELP, /^ {2}update\s/m);
  assert.throws(() => parseCliOptions(["update", "v1.2.3"]));
});

test("omitting the login-sharing flag leaves saved settings and the environment in control", () => {
  assert.equal(parseCliOptions([]).shareAgentAuth, undefined);
  assert.equal(parseCliOptions(["serve"]).shareAgentAuth, undefined);
  assert.equal(parseCliOptions(["--share-agent-auth"]).shareAgentAuth, true);
});

test("bento --help lists all preview and production tool values", () => {
  assert.match(HELP, /--tool[\s\S]*pool/);
  assert.match(HELP, /--tool[\s\S]*dsh/);
  assert.match(HELP, /--tool[\s\S]*antigravity/);
  assert.match(HELP, /--tool[\s\S]*muse/);
  assert.match(HELP, /--tool[\s\S]*fx/);
});

test("bento --help lists spend, sessions, and mcp", () => {
  assert.match(HELP, /^ {2}spend/m);
  assert.match(HELP, /^ {2}sessions/m);
  assert.match(HELP, /^ {2}mcp \[list\]/m);
  assert.match(HELP, /mcp add <name> --url/);
});

test("--base-branch is kept for repos add and repos set, and blank means detect again", () => {
  const add = parseCliOptions(["repos", "add", "../api", "--base-branch", " master "]);
  assert.deepEqual(add.positionals, ["add", "../api"]);
  assert.equal(add.baseBranch, "master");
  assert.equal(parseCliOptions(["repos", "set", "api", "--base-branch", ""]).baseBranch, "");
  assert.equal(parseCliOptions(["repos", "add", "../api"]).baseBranch, undefined);
  assert.match(HELP, /--base-branch <branch>/);
});

test("swarm is not offered, and whatever follows it is not parsed", () => {
  const options = parseCliOptions(["swarm", "new", "Checkout", "--goal", "Make it work"]);
  assert.equal(options.command, "swarm");
  assert.deepEqual(options.positionals, []);
  assert.doesNotMatch(HELP, /swarm/);
});

test("a bare bento prints help, and the board's commands are gone", () => {
  assert.equal(parseCliOptions([]).command, "help");
  assert.equal(parseCliOptions(["--server", "https://bento.example.com"]).command, "help");
  assert.throws(() => parseCliOptions(["setup"]), /unknown command "setup"/);
});

test("the sandbox flag takes the three drivers and refuses anything else", () => {
  assert.equal(parseCliOptions(["serve"]).sandbox, "docker");
  assert.equal(parseCliOptions(["serve", "--sandbox", "sandbox-runtime"]).sandbox, "sandbox-runtime");
  assert.equal(parseCliOptions(["runner", "--server", "http://localhost:1", "--sandbox", "local-process"]).sandbox, "local-process");
  assert.throws(() => parseCliOptions(["serve", "--sandbox", "vm"]), /sandbox-runtime/);
});

test("serve and runner take the operating system's sandbox, and refuse one that does not exist", () => {
  assert.equal(parseCliOptions(["serve", "--sandbox", "sandbox-runtime"]).sandbox, "sandbox-runtime");
  assert.equal(parseCliOptions(["runner", "--server", "https://b.example", "--sandbox", "sandbox-runtime"]).sandbox, "sandbox-runtime");
  assert.throws(() => parseCliOptions(["serve", "--sandbox", "sprite"]), /sandbox-runtime/);
});

test("serve --remote defaults to a fixed port and stays on loopback unless --host says otherwise", () => {
  const serve = parseCliOptions(["serve", "--remote"]);
  assert.equal(serve.remote, true);
  assert.equal(serve.port, REMOTE_DEFAULT_PORT);
  assert.equal(serve.host, undefined);
  assert.equal(parseCliOptions(["serve", "--remote", "--port", "4410", "--host", "0.0.0.0"]).host, "0.0.0.0");
  assert.equal(parseCliOptions(["serve"]).remote, false);
  assert.equal(parseCliOptions(["serve"]).port, 0, "a plain serve still takes any free port");
  assert.throws(() => parseCliOptions(["serve", "--host", "0.0.0.0"]), /--remote/, "no token, no network");
  assert.throws(() => parseCliOptions(["--remote"]), /bento serve/);
});

test("status and stop look at every port unless one is named, and --all is only for stop", () => {
  assert.equal(parseCliOptions(["status"]).port, 0);
  assert.equal(parseCliOptions(["stop", "--port", "4500"]).port, 4500);
  assert.equal(parseCliOptions(["stop", "--all"]).all, true);
  assert.throws(() => parseCliOptions(["status", "--all"]), /bento stop/);
  assert.match(HELP, /^ {2}status /m);
  assert.match(HELP, /^ {2}stop /m);
});

test("remote takes setup, token and status, and --rotate only with token", () => {
  assert.equal(parseCliOptions(["remote", "setup"]).command, "remote");
  assert.deepEqual(parseCliOptions(["remote", "status", "--port", "4500"]).positionals, ["status"]);
  assert.equal(parseCliOptions(["remote", "status"]).port, REMOTE_DEFAULT_PORT);
  assert.equal(parseCliOptions(["remote", "token", "--rotate"]).rotate, true);
  assert.throws(() => parseCliOptions(["remote"]), /remote needs an action/);
  assert.throws(() => parseCliOptions(["remote", "open"]), /remote needs an action/);
  assert.throws(() => parseCliOptions(["remote", "setup", "--rotate"]), /bento remote token/);
  assert.match(HELP, /^ {2}remote setup/m);
  assert.match(HELP, /^ {2}serve --remote/m);
});

test("login takes a token, or a bento:// string that carries one", () => {
  const plain = parseCliOptions(["login", "--server", "http://127.0.0.1:4400", "--token", "bnt_abc"]);
  assert.equal(plain.server, "http://127.0.0.1:4400");
  assert.equal(plain.token, "bnt_abc");
  const string = parseCliOptions(["login", "--server", "bento://10.0.0.5:4400#bnt_xyz"]);
  assert.equal(string.server, "http://10.0.0.5:4400");
  assert.equal(string.token, "bnt_xyz");
  assert.equal(parseCliOptions(["--server", "bento://devbox.local:4400#bnt_xyz"]).server, "http://devbox.local:4400");
  assert.throws(() => parseCliOptions(["login", "--server", "bento://203.0.113.4:4400#bnt_xyz"]), /SSH/);
  assert.throws(() => parseCliOptions(["repos", "--token", "bnt_abc"]), /bento login/);
  assert.throws(() => parseCliOptions(["login"]), /--server/);
  assert.throws(() => parseCliOptions(["login", "--server", "http://127.0.0.1:4400"]), /--token/);
});

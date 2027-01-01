import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { agentCli, type AgentCli } from "@bento/core";
import { agentSignIn, probeLogin, type Login, type LoginProbe, type SavedAccess } from "./agent-sign-in.js";

let home: string;
const kept = { ...process.env };

before(async () => {
  home = await mkdtemp(path.join(tmpdir(), "bento-sign-in-"));
  for (const name of Object.keys(process.env)) if (/_(API_KEY|TOKEN|BASE_URL)$|^CODEX_HOME$|^PI_CODING/.test(name)) delete process.env[name];
});
after(async () => {
  Object.assign(process.env, kept);
  await rm(home, { recursive: true, force: true });
});

function probe(code: number | null, output = "", cursor = false): LoginProbe {
  return { home, run: async () => (code === null ? null : { code, output }), cursorLogin: async () => cursor };
}

async function put(file: string, text: string): Promise<void> {
  await mkdir(path.dirname(path.join(home, file)), { recursive: true });
  await writeFile(path.join(home, file), text);
}

test("each CLI's own words decide, and silence is not a no", async () => {
  assert.equal(await probeLogin("claude-code", probe(0, '{"loggedIn": true}')), true);
  assert.equal(await probeLogin("claude-code", probe(1, '{"loggedIn": false}')), false);
  assert.equal(await probeLogin("claude-code", probe(1, "unknown command")), null);

  assert.equal(await probeLogin("codex", probe(0, "Logged in using ChatGPT")), true);
  assert.equal(await probeLogin("codex", probe(1, "WARNING: x\nNot logged in")), false);
  assert.equal(await probeLogin("codex", probe(1, "Error loading configuration")), null);

  assert.equal(await probeLogin("cursor", probe(0, "Logged in as a@b.c")), true);
  assert.equal(await probeLogin("cursor", probe(0, "Not logged in")), false);
  assert.equal(await probeLogin("cursor", probe(null, "", true)), true);

  assert.equal(await probeLogin("fx", probe(0, '{"auth": "missing"}')), false);
  assert.equal(await probeLogin("fx", probe(0, '{"auth": {"kind": "vercel"}}')), true);

  for (const cli of ["claude-code", "codex", "cursor", "fx", "muse", "antigravity"] as const) {
    assert.equal(await probeLogin(cli, probe(null)), null, `${cli} that could not be asked`);
  }
});

test("a Codex with a provider of its own is not signed out", async () => {
  await put(".codex/config.toml", 'model_provider = "mine"\n');
  assert.equal(await probeLogin("codex", probe(1, "Not logged in")), null);
});

test("pi and opencode are read from the file they keep logins in", async () => {
  assert.equal(await probeLogin("pi", probe(null)), false);
  assert.equal(await probeLogin("opencode", probe(null)), null, "its free models need no login");
  await put(".pi/agent/auth.json", "{}");
  assert.equal(await probeLogin("pi", probe(null)), false);
  await put(".pi/agent/models.json", "{}");
  assert.equal(await probeLogin("pi", probe(null)), null);
  await put(".pi/agent/auth.json", '{"anthropic":{"type":"api_key"}}');
  await put(".local/share/opencode/auth.json", '{"openai":{"type":"oauth"}}');
  assert.equal(await probeLogin("pi", probe(null)), true);
  assert.equal(await probeLogin("opencode", probe(null)), true);
});

const nothing: SavedAccess = { names: new Set(), accounts: new Set(), customProviders: new Set(), sharesLogins: true };
const login = (answer: Login) => async () => answer;
const ask = (cli: AgentCli, saved: Partial<SavedAccess>, model?: string, answer: Login = false) =>
  agentSignIn(cli, { ...nothing, ...saved }, model, login(answer));

test("every agent takes a saved key, and is refused only on a known no", async () => {
  const keys: Record<Exclude<AgentCli, "fake">, string> = {
    "claude-code": "ANTHROPIC_API_KEY", codex: "OPENROUTER_API_KEY", cursor: "CURSOR_API_KEY", opencode: "GEMINI_API_KEY",
    pi: "DEEPSEEK_API_KEY", pool: "POOLSIDE_API_KEY", dsh: "DEEPSEEK_API_KEY", antigravity: "GEMINI_API_KEY",
    muse: "META_API_KEY", fx: "AI_GATEWAY_API_KEY",
  };
  for (const cli of agentCli.options) {
    if (cli === "fake") continue;
    assert.equal((await ask(cli, { names: new Set([keys[cli]]) })).signedIn, true, `${cli} with ${keys[cli]}`);
    assert.equal((await ask(cli, {})).signedIn, false, `${cli} with nothing`);
    assert.equal((await ask(cli, { customProviders: new Set(["mine"]) })).signedIn, null, `${cli} beside a custom provider`);
  }
  for (const cli of ["pool", "dsh"] as const) assert.deepEqual(await ask(cli, {}, undefined, true), { signedIn: false, needs: "key" });
});

test("connected subscriptions count for the agents that can spend them", async () => {
  assert.equal((await ask("claude-code", { accounts: new Set(["anthropic"]) })).signedIn, true);
  assert.equal((await ask("codex", { accounts: new Set(["openai-codex"]) })).signedIn, true);
  assert.equal((await ask("codex", { accounts: new Set(["anthropic"]) })).signedIn, false);
  assert.equal((await ask("dsh", { accounts: new Set(["opencode"]) })).signedIn, true);
});

test("with a model, only what serves that model counts", async () => {
  const openRouter = { names: new Set(["OPENROUTER_API_KEY"]) };
  assert.equal((await ask("codex", openRouter, "openai/gpt-5-mini")).signedIn, true);
  assert.equal((await ask("codex", openRouter, "gpt-5-codex")).signedIn, false);
  assert.equal((await ask("claude-code", { names: new Set(["OLLAMA_API_KEY"]) }, "ollama/glm-5.1")).signedIn, true);
  assert.equal((await ask("codex", { customProviders: new Set(["mine"]) }, "mine/model")).signedIn, true);
  assert.notEqual((await ask("opencode", { sharesLogins: false }, "opencode/free", null)).signedIn, false);
});

test("a login nobody shares with agents is named as the reason", async () => {
  assert.deepEqual(await ask("codex", { sharesLogins: false }, undefined, true), { signedIn: false, needs: "sharing" });
  assert.deepEqual(await ask("codex", {}, undefined, true), { signedIn: true, needs: null });
});

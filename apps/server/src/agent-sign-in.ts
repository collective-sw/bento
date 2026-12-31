import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { credentialNamesFor, getAdapter, type AgentAdapter } from "@bento/agents";
import { agentAccounts, customModelProviders, secrets, userSecrets } from "@bento/db";
import type { AgentCli } from "@bento/core";
import { type AccountProvider } from "./agent-accounts/oauth.js";
import { personalProvider } from "./agent-accounts/store.js";
import type { AppContext } from "./context.js";
import { localAgentAuthEnv } from "./orchestrator/agent-auth.js";
import { shouldShareAgentAuth } from "./settings.js";

/** True or false when the CLI said so, null when nothing here can tell. */
export type Login = boolean | null;

export interface AgentSignIn {
  signedIn: Login;
  /** What is missing when `signedIn` is false. */
  needs: "login" | "key" | "sharing" | null;
}

export interface LoginProbe {
  home: string;
  run(binary: string, args: string[]): Promise<{ code: number; output: string } | null>;
  /** Whether Cursor's stored login reads as current. */
  cursorLogin(): Promise<boolean>;
}

const PROBE_TIMEOUT_MS = 5_000;

const machineProbe: LoginProbe = {
  home: homedir(),
  run: (binary, args) =>
    new Promise((resolve) => {
      const child = execFile(binary, args, { timeout: PROBE_TIMEOUT_MS }, (error, stdout, stderr) => {
        const code = error ? error.code : 0;
        // A CLI that is missing or was stopped has said nothing.
        resolve(typeof code === "number" ? { code, output: `${stdout}\n${stderr}` } : null);
      });
      child.stdin?.end();
    }),
  cursorLogin: async () => Object.keys(await localAgentAuthEnv(getAdapter("cursor"))).length > 0,
};

/** Asks a CLI whether it is signed in on this machine. */
export async function probeLogin(cli: AgentCli, probe: LoginProbe = machineProbe): Promise<Login> {
  switch (cli) {
    case "claude-code": {
      const answer = await probe.run("claude", ["auth", "status"]);
      const loggedIn = jsonIn(answer?.output)?.loggedIn;
      return typeof loggedIn === "boolean" ? loggedIn : null;
    }
    case "codex": {
      const answer = await probe.run("codex", ["login", "status"]);
      if (!answer) return null;
      if (answer.code === 0) return true;
      if (!/not logged in/i.test(answer.output)) return null;
      // A provider of the person's own needs no Codex login.
      const config = await textOf(path.join(process.env.CODEX_HOME || path.join(probe.home, ".codex"), "config.toml"));
      return config && /^\s*model_provider\s*=/m.test(config) ? null : false;
    }
    case "cursor": {
      if (await probe.cursorLogin().catch(() => false)) return true;
      const answer = await probe.run("cursor-agent", ["status"]);
      if (!answer) return null;
      // It exits 0 either way.
      if (/not logged in/i.test(answer.output)) return false;
      return /logged in/i.test(answer.output) ? true : null;
    }
    case "fx": {
      const answer = await probe.run("fx", ["status", "--json"]);
      const auth = jsonIn(answer?.output)?.auth;
      if (auth === undefined || auth === null) return null;
      return !/"?missing"?/i.test(JSON.stringify(auth));
    }
    case "opencode": {
      // Its free models need no login, so a missing one is never a no.
      return (await hasEntries(path.join(probe.home, ".local", "share", "opencode", "auth.json"))) ? true : null;
    }
    case "pi": {
      const agent = path.join(probe.home, ".pi", "agent");
      if (await hasEntries(path.join(agent, "auth.json"))) return true;
      // models.json can carry keys and endpoints of its own.
      return process.env.PI_CODING_AGENT_DIR || (await exists(path.join(agent, "models.json"))) ? null : false;
    }
    default:
      return null;
  }
}

/** Clients ask every few seconds, so askers at the same moment share one answer. */
const PROBE_CACHE_MS = 10_000;
const probes = new Map<AgentCli, { at: number; answer: Promise<Login> }>();

export function machineLogin(cli: AgentCli): Promise<Login> {
  const kept = probes.get(cli);
  if (kept && Date.now() - kept.at < PROBE_CACHE_MS) return kept.answer;
  const answer = probeLogin(cli).catch(() => null);
  probes.set(cli, { at: Date.now(), answer });
  return answer;
}

/** The credentials saved on this server, read once for every agent. */
export interface SavedAccess {
  names: ReadonlySet<string>;
  accounts: ReadonlySet<AccountProvider>;
  customProviders: ReadonlySet<string>;
  sharesLogins: boolean;
}

export async function savedAccess(ctx: AppContext): Promise<SavedAccess> {
  const [own, shared, accounts, custom, sharesLogins] = await Promise.all([
    ctx.db.select({ name: userSecrets.name }).from(userSecrets).where(eq(userSecrets.userId, ctx.userId)),
    ctx.db.select({ name: secrets.name }).from(secrets).where(isNull(secrets.organizationId)),
    ctx.db
      .select({ provider: agentAccounts.provider })
      .from(agentAccounts)
      .where(and(eq(agentAccounts.userId, ctx.userId), eq(agentAccounts.reconnectRequired, false))),
    ctx.db
      .select({ slug: customModelProviders.slug })
      .from(customModelProviders)
      .where(and(isNull(customModelProviders.organizationId), isNull(customModelProviders.deletedAt))),
    shouldShareAgentAuth(ctx),
  ]);
  return {
    names: new Set([...own, ...shared].map((row) => row.name)),
    accounts: new Set(accounts.map((row) => row.provider as AccountProvider)),
    customProviders: new Set(custom.map((row) => row.slug)),
    sharesLogins,
  };
}

/**
 * Whether a run of `cli` would find something to sign in with here: a saved
 * or exported key, a connected subscription, a custom provider, or the CLI's
 * own login. It follows what the executor accepts before it starts an agent.
 * Without a model it answers for the tool as a whole.
 */
export async function agentSignIn(
  cli: AgentCli,
  saved: SavedAccess,
  model?: string,
  login: (cli: AgentCli) => Promise<Login> = machineLogin,
): Promise<AgentSignIn> {
  if (cli === "fake") return { signedIn: true, needs: null };
  const adapter = getAdapter(cli);
  const has = (name: string) => saved.names.has(name) || Boolean(process.env[name]?.trim());
  if (keyNames(adapter, model).some(has)) return { signedIn: true, needs: null };
  if (accountsFor(cli, model).some((provider) => saved.accounts.has(provider))) return { signedIn: true, needs: null };
  if (model && saved.customProviders.has(model.split("/")[0]!)) return { signedIn: true, needs: null };

  // Either can serve some of this tool's models, so without a model it is not a no.
  const elsewhere = !model && (saved.customProviders.size > 0 || has("OLLAMA_API_KEY") || has("OLLAMA_BASE_URL"));
  const no = (needs: AgentSignIn["needs"]): AgentSignIn =>
    elsewhere ? { signedIn: null, needs: null } : { signedIn: false, needs };

  if (!adapter.configPaths?.length) return no("key");
  const free = cli === "opencode" && (!model || model.startsWith("opencode/"));
  if (!saved.sharesLogins && !free) return no("sharing");
  const own = await login(cli);
  return own === false ? no("login") : { signedIn: own, needs: null };
}

export function signInRefusal(label: string, needs: AgentSignIn["needs"], here: string): string {
  if (needs === "key") return `${label} needs an API key on ${here}.`;
  if (needs === "sharing") return `${label} cannot use the logins on ${here}. Turn on login sharing there, then try again.`;
  return `${label} is not signed in on ${here}. Sign in there, then try again.`;
}

function keyNames(adapter: AgentAdapter, model?: string): string[] {
  const names = credentialNamesFor(adapter, model);
  if (model) return [...names.required, ...names.alternatives, ...(names.ollama === "never" ? [] : ["OLLAMA_API_KEY", "OLLAMA_BASE_URL"])];
  return [...new Set([...names.required, ...names.alternatives, ...names.optional, ...(adapter.modelProxy?.keys ?? [])])].filter(
    (name) => !name.endsWith("_BASE_URL"),
  );
}

function accountsFor(cli: AgentCli, model?: string): AccountProvider[] {
  const models = model ? [model] : ["any", "anthropic/any", "openai/any", "opencode-go/any"];
  return [...new Set(models.map((m) => personalProvider(cli, m)).filter((p) => p !== null))];
}

function jsonIn(output: string | undefined): Record<string, unknown> | null {
  const text = output ?? "";
  try {
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function hasEntries(file: string): Promise<boolean> {
  const parsed = jsonIn((await textOf(file)) ?? undefined);
  return parsed !== null && Object.keys(parsed).length > 0;
}

const textOf = (file: string) => readFile(file, "utf8").catch(() => null);

const exists = (file: string) => access(file).then(() => true, () => false);

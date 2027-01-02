import { existsSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { createDockerClient } from "@bento/sandbox";
import {
  databaseHolder,
  embeddedPostgresInUse,
  ensureEmbeddedPostgres,
  ensureLocalPostgres,
  recordServer,
  reservePort,
  ServerAlreadyRunningError,
  startServer,
  type RunningServer,
  type ServerRecordHandle,
} from "@bento/server";
import type { CliOptions } from "./cli-options.js";
import { remoteEnv } from "./remote.js";
import { cliVersion } from "./version.js";

export interface EmbeddedHandle {
  url: string;
  port: number;
  sandbox: string;
  stop(): Promise<void>;
}

export const NO_DOCKER_AGENTS_NOTE =
  "Docker is not running here, so agents run as ordinary processes on this machine, with no sandbox around them. " +
  "Pass --sandbox sandbox-runtime to sandbox them, or --sandbox docker to require Docker.";

/** Where `serve` keeps its data and runs its agents, given whether Docker answers. */
export function servePlan(
  options: Pick<CliOptions, "db" | "sandbox" | "sandboxChosen" | "dataDir">,
  dockerUp: boolean,
  ownDatabaseExists: boolean,
): { database: "given" | "docker" | "own"; sandbox: CliOptions["sandbox"] } {
  return {
    // A database this command once made stays the database, or installing
    // Docker later would start an empty one beside it.
    database: options.db ? "given" : ownDatabaseExists || !dockerUp ? "own" : "docker",
    sandbox: options.sandboxChosen === false && !dockerUp ? "local-process" : options.sandbox,
  };
}

async function dockerAnswers(): Promise<boolean> {
  try {
    await createDockerClient().ping();
    return true;
  } catch {
    return false;
  }
}

/** The address this machine reaches a server on, given the one it binds. */
export function localUrl(port: number, host = "127.0.0.1"): string {
  const reachable = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  return `http://${reachable.includes(":") ? `[${reachable}]` : reachable}:${port}`;
}

export type ServerAnswer = "running" | "starting" | "database down" | "another program" | "nothing";

/** What answers at a server's address. The health route needs no token. */
export async function askServer(base: string): Promise<ServerAnswer> {
  let health: { ok?: unknown; mode?: unknown; starting?: unknown } | null;
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5_000) });
    health = await res.json().catch(() => null) as typeof health;
  } catch {
    return "nothing";
  }
  if (health?.starting === true) return "starting";
  if (health?.mode !== undefined) return "running";
  return health?.ok === false ? "database down" : "another program";
}

/** Why a taken port was taken, in words that say what to do about it. */
export async function portTakenMessage(port: number, host = "127.0.0.1"): Promise<string> {
  const base = localUrl(port, host);
  const answer = await askServer(base);
  if (answer === "another program" || answer === "nothing") {
    return `Port ${port} is in use by another program. Stop that program, or choose another port with --port.`;
  }
  return `Bento is already ${answer === "starting" ? "starting" : "running"} on ${base}, so there is no need to start it again. See it with \`bento status\`, or stop it with \`bento stop\`.`;
}

/** What to do about a database another server holds. */
export function databaseTakenMessage(error: ServerAlreadyRunningError): string {
  const { holder } = error;
  if (!holder) return `${error.message} Stop that one first.`;
  return `${error.message} ${holder.local ? `To stop that one: ${stopCommand(holder)}` : `Stop that one on ${holder.host} first.`}`;
}

/** SIGTERM is the clean stop, for the systemd service too. */
function stopCommand(server: { pid: number }): string {
  return `kill ${server.pid}`;
}

/** Runs the whole stack inside the CLI process, bound to a loopback port. */
export async function startEmbedded(
  options: CliOptions,
  onProgress: (message: string) => void,
): Promise<EmbeddedHandle> {
  // Before the database: a second server must stop here, having touched nothing of the first one's.
  let listener: Server;
  try {
    listener = await reservePort(options.port, { host: options.host });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") throw new Error(await portTakenMessage(options.port, options.host));
    throw new Error(`could not start the local server: ${(err as Error).message}`);
  }
  const record =
    options.command === "serve"
      ? await recordServer({
          port: (listener.address() as AddressInfo).port,
          host: options.host ?? "127.0.0.1",
          dataDir: path.resolve(options.dataDir),
          startedBy: "serve",
          remote: options.remote,
          version: cliVersion(),
        })
      : undefined;
  try {
    return await startOn(listener, options, onProgress, record);
  } catch (err) {
    record?.remove();
    listener.close();
    listener.closeAllConnections();
    throw err;
  }
}

async function startOn(
  listener: Server,
  options: CliOptions,
  onProgress: (message: string) => void,
  record?: ServerRecordHandle,
): Promise<EmbeddedHandle> {
  let databaseUrl = options.db;
  let sandbox = options.sandbox;
  let stopDatabase: (() => Promise<void>) | undefined;

  if (options.command === "serve") {
    const ownDatabaseExists = existsSync(path.join(options.dataDir, "postgres", "PG_VERSION"));
    const needsDocker = !options.db && !ownDatabaseExists;
    const dockerUp = needsDocker || options.sandboxChosen === false ? await dockerAnswers() : true;
    const plan = servePlan(options, dockerUp, ownDatabaseExists);
    if (plan.sandbox !== options.sandbox) onProgress(NO_DOCKER_AGENTS_NOTE);
    sandbox = plan.sandbox;
    if (plan.database === "own") {
      const inUse = await embeddedPostgresInUse(options.dataDir);
      if (inUse) throw new Error(databaseTakenMessage(new ServerAlreadyRunningError(await databaseHolder(inUse))));
      onProgress("Starting the local database...");
      const postgres = await ensureEmbeddedPostgres(options.dataDir);
      databaseUrl = postgres.databaseUrl;
      stopDatabase = postgres.stop;
      onProgress("Database started.");
    }
  }

  if (!databaseUrl) {
    onProgress("Starting the local database...");
    const postgres = await ensureLocalPostgres();
    databaseUrl = postgres.databaseUrl;
    onProgress(postgres.started ? "Database started." : "Database already running.");
  }

  onProgress("Applying migrations...");
  let server: RunningServer;
  try {
    server = await startServer({
      migrate: true,
      quiet: true,
      listener,
      besideAnotherServer: options.command !== "serve",
      version: cliVersion(),
      ...(options.shareAgentAuth !== undefined ? { initialShareAgentAuth: options.shareAgentAuth } : {}),
      env: {
        BENTO_MODE: "local",
        DATABASE_URL: databaseUrl,
        BENTO_SANDBOX_DRIVER: sandbox,
        BENTO_DATA_DIR: options.dataDir,
        PORT: String((listener.address() as AddressInfo).port),
        ...remoteEnv(options),
        ...(options.host ? { BENTO_HOST: options.host } : {}),
      },
    });
  } catch (err) {
    await stopDatabase?.().catch(() => {});
    if (err instanceof ServerAlreadyRunningError) throw new Error(databaseTakenMessage(err));
    throw new Error(`could not start the local server: ${(err as Error).message}`);
  }

  record?.update({ sandbox: server.sandboxDriver, database: options.db ? "given" : stopDatabase ? "own" : "docker" });
  onProgress("Ready.");
  return {
    url: server.url,
    port: server.port,
    sandbox: server.sandboxDriver,
    // The server first: it writes to the database while it closes.
    stop: async () => {
      await server.stop();
      await stopDatabase?.();
      record?.remove();
    },
  };
}

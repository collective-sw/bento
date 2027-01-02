import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { runningServers, serverAlive, type ServerRecord } from "@bento/server/server-records";
import { REMOTE_DEFAULT_PORT, type CliOptions } from "./cli-options.js";
import { askServer, localUrl, type ServerAnswer } from "./embedded.js";
import { hasSystemd, SERVICE_NAME } from "./remote.js";

const run = promisify(execFile);

/** What systemd says about the service `bento remote setup` installs. */
export interface Service {
  state: "running" | "retrying" | "failed" | "stopped";
  pid: number | null;
  port: number;
  dataDir: string | null;
}

/** A server found on this machine. Without a record, an older Bento or another account started it. */
export interface FoundServer {
  port: number;
  url: string;
  answer: ServerAnswer;
  record?: ServerRecord;
  service?: Service;
}

/** Reads `systemctl show` and the unit's ExecStart line. Null when the service is not installed. */
export function readService(shown: string, unit: string): Service | null {
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(shown)?.[1] ?? "";
  if (field("LoadState") !== "loaded") return null;
  const active = field("ActiveState");
  const pid = Number(field("MainPID"));
  const argument = (name: string) => {
    const match = new RegExp(` --${name} (?:"((?:[^"\\\\]|\\\\.)*)"|(\\S+))`).exec(unit);
    return match ? (match[1]?.replace(/\\(.)/g, "$1") ?? match[2]!) : null;
  };
  return {
    state:
      field("SubState").startsWith("auto-restart") ? "retrying"
      : active === "failed" ? "failed"
      : active === "inactive" ? "stopped"
      : "running",
    pid: pid > 0 ? pid : null,
    port: Number(argument("port")) || REMOTE_DEFAULT_PORT,
    dataDir: argument("data-dir"),
  };
}

async function findService(): Promise<Service | null> {
  if (!(await hasSystemd())) return null;
  const { stdout } = await run("systemctl", [
    "--user", "show", SERVICE_NAME, "--property=LoadState,ActiveState,SubState,MainPID",
  ]).catch(() => ({ stdout: "" }));
  const unit = await readFile(path.join(os.homedir(), ".config", "systemd", "user", SERVICE_NAME), "utf8").catch(() => "");
  return readService(stdout, unit);
}

/** Joins the records, the service, and whatever answers on the usual port into one entry per server. */
export async function joinServers(
  records: ServerRecord[],
  service: Service | null,
  port: number,
  ask: (base: string) => Promise<ServerAnswer> = askServer,
): Promise<FoundServer[]> {
  const live = service?.state === "running" || service?.state === "retrying" ? service : null;
  const found = await Promise.all(
    records.map(async (record): Promise<FoundServer> => {
      const url = localUrl(record.port, record.host);
      return {
        port: record.port,
        url,
        answer: await ask(url),
        record,
        ...(live && live.pid === record.pid ? { service: live } : {}),
      };
    }),
  );
  if (live && !found.some((server) => server.service)) {
    const url = localUrl(live.port);
    found.push({ port: live.port, url, answer: live.state === "running" ? await ask(url) : "nothing", service: live });
  }
  const usual = port || REMOTE_DEFAULT_PORT;
  if (!found.some((server) => server.port === usual && server.answer !== "nothing")) {
    const url = localUrl(usual);
    const answer = await ask(url);
    if (answer === "running" || answer === "starting") found.push({ port: usual, url, answer });
  }
  return port ? found.filter((server) => server.port === port) : found;
}

/** "3 minutes", for how long a server has been up. */
export function uptime(since: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(since)) / 60_000));
  const say = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return say(minutes, "minute");
  if (minutes < 48 * 60) return say(Math.floor(minutes / 60), "hour");
  return say(Math.floor(minutes / (24 * 60)), "day");
}

const SANDBOX_WORDS: Record<string, string> = {
  docker: "in Docker containers",
  "local-process": "as ordinary processes, with no sandbox",
  "sandbox-runtime": "in the operating system's sandbox",
};

const DATABASE_WORDS = {
  docker: "Docker container bento-postgres",
  own: "Bento's own Postgres, in the data folder",
  given: "the one it was given",
};

function headline(server: FoundServer): string {
  if (server.service?.state === "retrying") return "Bento is installed as a service, but it keeps failing to start.";
  switch (server.answer) {
    case "running":
      return `Bento is running on ${server.url}`;
    case "starting":
      return `Bento is starting on ${server.url}`;
    case "database down":
      return `Bento is running on ${server.url}, but its database does not answer.`;
    default:
      return `Bento is running, but does not answer on ${server.url}`;
  }
}

/** What `bento status` prints for one server. */
export function describeServer(server: FoundServer, now = Date.now()): string[] {
  const { record, service } = server;
  const rows: [string, string][] = [];
  if (service) rows.push(["Started by", `systemd, as the user service ${SERVICE_NAME}`]);
  else if (record) rows.push(["Started by", record.startedBy === "app" ? "the Bento app" : `bento serve${record.remote ? " --remote" : ""}`]);
  else rows.push(["Started by", "an older version of Bento, or another account"]);
  const pid = record?.pid ?? service?.pid;
  if (pid) rows.push(["Process", `${pid}${record ? `, up ${uptime(record.startedAt, now)}` : ""}`]);
  if (record?.version) rows.push(["Version", record.version]);
  if (record) rows.push(["Remote access", record.remote ? "on, every request needs the access token" : "off"]);
  if (record?.sandbox) rows.push(["Agents run", SANDBOX_WORDS[record.sandbox] ?? record.sandbox]);
  if (record?.database) rows.push(["Database", DATABASE_WORDS[record.database]]);
  const dataDir = record?.dataDir ?? service?.dataDir;
  if (dataDir) rows.push(["Data folder", dataDir]);
  if (service) rows.push(["Log", `journalctl --user-unit=${SERVICE_NAME} -n 20`]);
  return [headline(server), ...rows.map(([label, value]) => `  ${label.padEnd(15)}${value}`)];
}

function noneLines(options: CliOptions, service: Service | null): string[] {
  const lines = [
    options.port ? `No Bento server is running on port ${options.port}.` : "No Bento server is running on this machine.",
  ];
  if (!service) return [...lines, "Start one with `bento serve`, or keep one running as a service with `bento remote setup`."];
  return [
    ...lines,
    service.state === "failed"
      ? `The service ${SERVICE_NAME} failed. See why with: journalctl --user-unit=${SERVICE_NAME} -n 20`
      : `The service ${SERVICE_NAME} is installed but stopped.`,
    `Start it with: systemctl --user start ${SERVICE_NAME}`,
  ];
}

export async function runStatus(options: CliOptions): Promise<void> {
  const service = await findService();
  const servers = await joinServers(await runningServers(), service, options.port);
  if (servers.length === 0) {
    for (const line of noneLines(options, service)) console.log(line);
    process.exitCode = 1;
    return;
  }
  console.log(servers.map((server) => describeServer(server).join("\n")).join("\n\n"));
  // A service that only keeps failing is shown, but is not a running server.
  if (servers.every((server) => server.service?.state === "retrying")) process.exitCode = 1;
}

/** The servers `stop` ends, or why it will not choose. */
export function chooseServers(servers: FoundServer[], all: boolean): FoundServer[] | string {
  if (servers.length < 2 || all) return servers;
  return [
    "More than one Bento server is running. Choose one with --port, or stop every one with --all:",
    ...servers.map((server) => `  bento stop --port ${server.port}\t${describeServer(server)[1]!.trim().replace(/\s{2,}/, " ")}`),
  ].join("\n");
}

/** How long a server gets to close its sandboxes and database. */
const STOP_LIMIT_MS = 30_000;

async function stopProcess(record: ServerRecord): Promise<void> {
  // Asked again right before the signal, so it cannot reach a process that took the pid since.
  if (!(await serverAlive(record))) return;
  process.kill(record.pid, "SIGTERM");
  const deadline = Date.now() + STOP_LIMIT_MS;
  while (await serverAlive(record)) {
    if (Date.now() >= deadline) {
      throw new Error(`Bento was asked to stop but process ${record.pid} is still running. Check on it with: bento status`);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function stopServer(server: FoundServer): Promise<string[]> {
  const { record, service } = server;
  if (service) {
    await run("systemctl", ["--user", "stop", SERVICE_NAME]);
  } else if (record?.startedBy === "app") {
    throw new Error(`The Bento app runs the server on ${server.url}. Quit the app to stop it.`);
  } else if (record) {
    await stopProcess(record);
  } else {
    throw new Error(
      `The server on ${server.url} was started by an older version of Bento, or by another account, so it cannot be stopped from here. ` +
        "Press Ctrl+C in the terminal it runs in, or run `bento stop` from the account that started it.",
    );
  }
  const lines = [service?.state === "retrying" ? `Stopped the service ${SERVICE_NAME}.` : `Stopped Bento on ${server.url}.`];
  if (service) {
    lines.push(
      `It comes back when this machine restarts. To start it now: \`systemctl --user start ${SERVICE_NAME}\`. To keep it off: \`systemctl --user disable ${SERVICE_NAME}\`.`,
    );
  }
  if (record?.database === "docker") {
    lines.push("Its database container is still running, ready for the next start. To stop that too: docker stop bento-postgres");
  }
  return lines;
}

export async function runStop(options: CliOptions): Promise<void> {
  const service = await findService();
  const chosen = chooseServers(await joinServers(await runningServers(), service, options.port), options.all);
  if (typeof chosen === "string") {
    console.error(chosen);
    process.exitCode = 1;
    return;
  }
  if (chosen.length === 0) {
    console.log(noneLines(options, null)[0]);
    return;
  }
  for (const server of chosen) {
    try {
      for (const line of await stopServer(server)) console.log(line);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  }
}

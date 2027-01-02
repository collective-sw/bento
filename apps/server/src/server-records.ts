import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * One file per running server of this account, so `bento status` and
 * `bento stop` find a server whatever port and data folder it was given.
 */
export interface ServerRecord {
  pid: number;
  /** A hash of the process's command line, which tells it from a later process with the same pid. Hashed because --db can carry a password. */
  commandHash: string;
  port: number;
  host: string;
  dataDir: string;
  /** Who started it: `bento serve`, or the desktop app. */
  startedBy: "serve" | "app";
  remote: boolean;
  startedAt: string;
  version?: string;
  /** Known once the server has started. */
  sandbox?: string;
  /** "docker" is Bento's own container, "own" the Postgres in the data folder, "given" came from --db. */
  database?: "docker" | "own" | "given";
}

export interface ServerRecordHandle {
  update(change: Partial<Pick<ServerRecord, "sandbox" | "database">>): void;
  remove(): void;
}

/** In the home folder, not the data folder, because each server can have its own of those. */
function recordsDir(): string {
  return path.join(os.homedir(), ".bento", "servers");
}

function recordFile(pid: number): string {
  return path.join(recordsDir(), `${pid}.json`);
}

/** Null when there is no such process. */
async function commandHash(pid: number): Promise<string | null> {
  const command =
    process.platform === "linux"
      ? await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")
      : await execFileAsync("ps", ["-ww", "-p", String(pid), "-o", "args="]).then((r) => r.stdout.trim(), () => "");
  return command ? createHash("sha256").update(command).digest("hex") : null;
}

/** Records this process as a running server. A record that cannot be written never stops the server. */
export async function recordServer(server: Omit<ServerRecord, "pid" | "commandHash" | "startedAt">): Promise<ServerRecordHandle> {
  const pid = process.pid;
  let record: ServerRecord = { ...server, pid, commandHash: (await commandHash(pid)) ?? "", startedAt: new Date().toISOString() };
  const write = () => {
    try {
      mkdirSync(recordsDir(), { recursive: true, mode: 0o700 });
      const temp = `${recordFile(pid)}.tmp`;
      writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
      renameSync(temp, recordFile(pid));
    } catch (err) {
      console.warn("could not record this server for bento status:", err);
    }
  };
  write();
  return {
    update(change) {
      record = { ...record, ...change };
      write();
    },
    remove() {
      rmSync(recordFile(pid), { force: true });
    },
  };
}

/** Whether the process that wrote this record is still the one with its pid. */
export async function serverAlive(record: Pick<ServerRecord, "pid" | "commandHash">): Promise<boolean> {
  return (await commandHash(record.pid)) === record.commandHash;
}

/** Every recorded server that still runs, oldest first. Drops the records of those that do not. */
export async function runningServers(): Promise<ServerRecord[]> {
  let names: string[];
  try {
    names = readdirSync(recordsDir());
  } catch {
    return [];
  }
  const running: ServerRecord[] = [];
  for (const name of names.filter((entry) => /^\d+\.json$/.test(entry))) {
    const file = path.join(recordsDir(), name);
    let record: ServerRecord;
    try {
      record = JSON.parse(readFileSync(file, "utf8")) as ServerRecord;
    } catch {
      continue;
    }
    if (`${record.pid}.json` === name && record.pid > 1 && (await serverAlive(record))) running.push(record);
    else rmSync(file, { force: true });
  }
  return running.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

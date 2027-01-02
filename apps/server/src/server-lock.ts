import os from "node:os";
import pg from "pg";

/** One server per database. An advisory lock is scoped to its database, so the number is the same everywhere. */
const SERVER_LOCK_KEY = 8_472_113_005;
/** A server that is shutting down lets go within this, so a restart does not fail on it. */
const WAIT_MS = 3_000;
/** Postgres cuts an application name past this. */
const MAX_NAME_BYTES = 63;

export interface ServerHolder {
  port: number;
  pid: number;
  host: string;
  /** Whether it runs on this machine, where its address and process id mean something. */
  local: boolean;
}

export class ServerAlreadyRunningError extends Error {
  constructor(readonly holder: ServerHolder | null) {
    super(alreadyRunningMessage(holder));
    this.name = "ServerAlreadyRunningError";
  }
}

function alreadyRunningMessage(holder: ServerHolder | null): string {
  const where = !holder
    ? ""
    : holder.local
      ? ` on http://127.0.0.1:${holder.port} (process ${holder.pid})`
      : ` on ${holder.host}, port ${holder.port}`;
  return `Bento is already running${where} with this database, and a database takes one server at a time.`;
}

export interface ServerLock {
  release(): Promise<void>;
}

/**
 * Holds the database for this server until `release`, on a connection of its
 * own whose name says which server it is. Throws when another server has it.
 */
export async function lockDatabase(connectionString: string, port: number, waitMs = WAIT_MS): Promise<ServerLock> {
  let client: pg.Client | null = null;
  let timer: NodeJS.Timeout | null = null;
  let released = false;

  const take = async (): Promise<boolean> => {
    const next = new pg.Client({ connectionString, keepAlive: true, application_name: holderName(port) });
    // Until the lock is held, the query in flight reports a lost connection.
    next.on("error", () => {});
    try {
      await next.connect();
      const { rows } = await next.query<{ held: boolean }>("select pg_try_advisory_lock($1) as held", [SERVER_LOCK_KEY]);
      if (!rows[0]?.held || released) {
        await next.end();
        return released;
      }
    } catch (err) {
      await next.end().catch(() => {});
      throw err;
    }
    client = next;
    next.once("end", () => {
      if (client !== next) return;
      client = null;
      retakeSoon();
    });
    return true;
  };

  /** The database restarted or dropped the connection, and the lock went with it. */
  const retakeSoon = (): void => {
    if (released) return;
    timer = setTimeout(() => {
      take().then(
        (held) => {
          if (held) return;
          console.error("another Bento server took this database while the connection to it was down. Stop one of them.");
          retakeSoon();
        },
        () => retakeSoon(),
      );
    }, 2_000);
    timer.unref();
  };

  const deadline = Date.now() + waitMs;
  while (!(await take())) {
    if (Date.now() >= deadline) throw new ServerAlreadyRunningError(await databaseHolder(connectionString));
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  return {
    async release() {
      released = true;
      if (timer) clearTimeout(timer);
      const current = client;
      client = null;
      await current?.end().catch(() => {});
    },
  };
}

/** The server that holds this database, or null when none does. */
export async function databaseHolder(connectionString: string): Promise<ServerHolder | null> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5_000 });
  client.on("error", () => {});
  try {
    await client.connect();
    const { rows } = await client.query<{ name: string }>(
      `select a.application_name as name
         from pg_locks l join pg_stat_activity a on a.pid = l.pid
        where l.locktype = 'advisory' and l.granted and l.objsubid = 1
          and l.database = (select oid from pg_database where datname = current_database())
          and ((l.classid::bigint << 32) | l.objid::bigint) = $1`,
      [SERVER_LOCK_KEY],
    );
    return rows[0] ? parseHolder(rows[0].name) : null;
  } catch {
    return null;
  } finally {
    await client.end().catch(() => {});
  }
}

function holderName(port: number): string {
  const name = `bento-server port=${port} pid=${process.pid} host=${os.hostname()}`;
  return Buffer.from(name).subarray(0, MAX_NAME_BYTES).toString("latin1").replace(/[^\x20-\x7e]/g, "?");
}

function parseHolder(name: string): ServerHolder | null {
  const match = /^bento-server port=(\d+) pid=(\d+) host=(.*)$/.exec(name);
  if (!match) return null;
  const own = /host=(.*)$/.exec(holderName(Number(match[1])))?.[1] ?? "";
  // Both names were cut to the same length, but after pids of different lengths.
  const local = own.startsWith(match[3]!) || match[3]!.startsWith(own);
  return { port: Number(match[1]), pid: Number(match[2]), host: match[3]!, local };
}

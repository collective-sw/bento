import { and, count, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import type { Db } from "@bento/db";
import { agentProfiles, agentRuns, sessions, projects, projectSessions, swarms } from "@bento/db";

/**
 * What a person started in a window, counted, with no titles, prompts, paths
 * or ids: the Mac app sends it to product analytics once a day.
 */
export interface UsageSummary {
  from: string;
  to: string;
  projects: number;
  sessions: number;
  threads: number;
  workstreams: number;
  swarms: number;
  runs: UsageRuns[];
}

/** Runs queued in the window, by the agent's tool and model and the job they did. */
export interface UsageRuns {
  cli: string;
  model: string;
  role: string;
  runs: number;
  succeeded: number;
  failed: number;
  cancelled: number;
}

/** A conversation a workstream started. */
export const IS_THREAD = or(isNotNull(sessions.coordinatorId), isNotNull(sessions.projectSessionId))!;
/** A conversation a person started on its own, not a thread. One no agent has worked, such as an imported Linear issue, was not started. */
export const IS_SESSION = and(
  ne(sessions.kind, "coordinator"),
  isNull(sessions.coordinatorId),
  isNull(sessions.projectSessionId),
  sql`exists (select 1 from agent_runs r where r.session_id = ${sessions.id})`,
)!;

/** When a session started: its first run, because one filed earlier waits for it. */
export const SESSION_STARTED_AT = sql`(select min(r.queued_at) from agent_runs r where r.session_id = ${sessions.id})`;

/** The longest window one request may count, so a stale client cannot ask for everything at once. */
export const MAX_USAGE_DAYS = 31;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The window asked for, or why not. Without `from`, the last day. */
export function resolveUsageWindow(
  query: { from?: string | undefined; to?: string | undefined },
  now: Date = new Date(),
): { from: Date; to: Date } | { error: string } {
  const to = query.to ? new Date(query.to) : now;
  const from = query.from ? new Date(query.from) : new Date(to.getTime() - DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return { error: "from and to must be ISO times" };
  if (from >= to) return { error: "from must be before to" };
  if (to.getTime() - from.getTime() > MAX_USAGE_DAYS * DAY_MS) return { error: `a window may span at most ${MAX_USAGE_DAYS} days` };
  return { from, to };
}

export async function usageSummary(db: Db, visible: SQL | undefined, from: Date, to: Date): Promise<UsageSummary> {
  const projectIds = (await db.select({ id: projects.id }).from(projects).where(visible)).map((p) => p.id);
  const empty: UsageSummary = {
    from: from.toISOString(),
    to: to.toISOString(),
    projects: projectIds.length,
    sessions: 0,
    threads: 0,
    workstreams: 0,
    swarms: 0,
    runs: [],
  };
  if (projectIds.length === 0) return empty;

  const created = (at: PgColumn | SQL) => sql`${at} >= ${from} and ${at} < ${to}`;
  const ofCards = and(inArray(sessions.projectId, projectIds), ne(sessions.kind, "coordinator"));
  const countWhere = async (...where: (SQL | undefined)[]) =>
    Number((await db.select({ n: count() }).from(sessions).where(and(ofCards, ...where)))[0]?.n ?? 0);

  const [sessionCount, threads, workstreams, swarmCount, runRows] = await Promise.all([
    countWhere(IS_SESSION, created(SESSION_STARTED_AT)),
    countWhere(IS_THREAD, created(sessions.createdAt)),
    db
      .select({ n: count() })
      .from(projectSessions)
      .where(and(inArray(projectSessions.projectId, projectIds), created(projectSessions.createdAt)))
      .then((r) => Number(r[0]?.n ?? 0)),
    db
      .select({ n: count() })
      .from(swarms)
      .where(and(inArray(swarms.projectId, projectIds), created(swarms.createdAt)))
      .then((r) => Number(r[0]?.n ?? 0)),
    db
      .select({
        cli: agentProfiles.cli,
        model: agentProfiles.model,
        role: agentRuns.role,
        runs: count(),
        succeeded: sql<number>`count(*) filter (where ${agentRuns.status} = 'succeeded')`,
        failed: sql<number>`count(*) filter (where ${agentRuns.status} = 'failed')`,
        cancelled: sql<number>`count(*) filter (where ${agentRuns.status} = 'cancelled')`,
      })
      .from(agentRuns)
      .innerJoin(agentProfiles, eq(agentProfiles.id, agentRuns.agentProfileId))
      .leftJoin(sessions, eq(sessions.id, agentRuns.sessionId))
      .leftJoin(swarms, eq(swarms.id, agentRuns.swarmId))
      .where(
        and(
          inArray(sql`coalesce(${sessions.projectId}, ${swarms.projectId})`, projectIds),
          gte(agentRuns.queuedAt, from),
          lt(agentRuns.queuedAt, to),
        ),
      )
      .groupBy(agentProfiles.cli, agentProfiles.model, agentRuns.role),
  ]);

  return {
    ...empty,
    sessions: sessionCount,
    threads,
    workstreams,
    swarms: swarmCount,
    runs: runRows
      .map((r) => ({
        cli: r.cli,
        model: r.model,
        role: r.role,
        runs: Number(r.runs),
        succeeded: Number(r.succeeded),
        failed: Number(r.failed),
        cancelled: Number(r.cancelled),
      }))
      .sort((a, b) => b.runs - a.runs || a.cli.localeCompare(b.cli) || a.model.localeCompare(b.model)),
  };
}

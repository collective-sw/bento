import { and, eq, exists, gt, gte, inArray, isNull, lt, notExists, or, sql } from "drizzle-orm";
import { agentRuns, sessionMessages, sessions, projects } from "@bento/db";
import type { AppContext } from "../context.js";
import { ACTIVE_RUN_STATUSES } from "./start-run.js";

export async function archiveIdleSessions(ctx: AppContext, now = new Date()): Promise<void> {
  const cutoff = sql`${now.toISOString()}::timestamptz - ${projects.sessionAutoArchiveDays} * interval '24 hours'`;
  const eligible = and(
    gt(projects.sessionAutoArchiveDays, 0),
    eq(sessions.kind, "card"),
    isNull(sessions.archivedAt),
    lt(sessions.updatedAt, cutoff),
    // One no agent has worked, such as an imported Linear issue, is waiting and not idle.
    exists(ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(eq(agentRuns.sessionId, sessions.id))),
    notExists(ctx.db.select({ id: agentRuns.id }).from(agentRuns).where(and(
      eq(agentRuns.sessionId, sessions.id),
      or(inArray(agentRuns.status, ACTIVE_RUN_STATUSES), gte(agentRuns.queuedAt, cutoff), gte(agentRuns.endedAt, cutoff)),
    ))),
    notExists(ctx.db.select({ id: sessionMessages.id }).from(sessionMessages).where(and(
      eq(sessionMessages.sessionId, sessions.id),
      or(inArray(sessionMessages.status, ["queued", "sent"]), gte(sessionMessages.createdAt, cutoff)),
    ))),
  );
  const inProject = eq(sessions.projectId, projects.id);
  const candidates = await ctx.db.select({ id: sessions.id }).from(sessions)
    .innerJoin(projects, inProject).where(eligible);

  for (let i = 0; i < candidates.length; i += 100) {
    const ids = candidates.slice(i, i + 100).map(({ id }) => id);
    const archived = await ctx.db.transaction(async (tx) => {
      // Share the run-start lock, then recheck activity in a fresh snapshot.
      const locked = await tx.select({ id: sessions.id }).from(sessions)
        .where(inArray(sessions.id, ids)).for("update", { skipLocked: true });
      if (!locked.length) return [];
      return tx.update(sessions).set({ archivedAt: now }).from(projects)
        .where(and(inProject, eligible, inArray(sessions.id, locked.map(({ id }) => id))))
        .returning({ id: sessions.id, projectId: sessions.projectId });
    });
    for (const { id, projectId } of archived) {
      ctx.bus.emitBoardEvent({ type: "session_updated", projectId, sessionId: id });
    }
  }
}

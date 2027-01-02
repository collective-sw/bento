import { and, eq, isNull, ne } from "drizzle-orm";
import { sessionEvents, sessions, type Db } from "@bento/db";
import type { AppContext } from "../context.js";
import { queueLinearOutbound } from "./linear-sync.js";
import { queueSandboxReap } from "./reap-sandbox.js";

export type SessionEvent = {
  sessionId: string;
  kind: "stage_moved" | "status_changed";
  fromStageId?: string | null;
  toStageId?: string | null;
  fromStatus?: string | null;
  toStatus?: string | null;
  trigger: "manual" | "manual_back" | "agent_run" | "system";
  actorUserId?: string | null;
  runId?: string | null;
  detail?: Record<string, unknown> | null;
};

type SessionEventWriter = Pick<Db, "insert">;

/** Appends to a session's history. Takes a writer to join the caller's transaction. */
export async function insertSessionEvent(db: SessionEventWriter, event: SessionEvent): Promise<void> {
  await db.insert(sessionEvents).values({
    sessionId: event.sessionId,
    kind: event.kind,
    fromStageId: event.fromStageId ?? null,
    toStageId: event.toStageId ?? null,
    fromStatus: event.fromStatus ?? null,
    toStatus: event.toStatus ?? null,
    trigger: event.trigger,
    actorUserId: event.actorUserId ?? null,
    runId: event.runId ?? null,
    detail: event.detail ?? null,
  });
}

/**
 * What a history row triggers, run after commit: a job queued inside a
 * transaction that rolls back would describe nothing.
 */
export async function queueSessionEventFollowUps(ctx: AppContext, event: SessionEvent): Promise<void> {
  // Mirror the transition to Linear when the card came from there. Queued, so
  // a slow Linear API never blocks the board.
  await queueLinearOutbound(ctx, {
    sessionId: event.sessionId,
    toStatus: event.toStatus,
    toStageId: event.toStageId,
  });
}

/** Marks a card done and gives its sandbox back. Returns null when it already was. */
export async function finishSession(
  ctx: AppContext,
  sessionId: string,
  actorUserId?: string,
): Promise<{ status: string; currentStageId: string | null } | null> {
  const [session] = await ctx.db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!session) return null;

  /** Guarded on the stage and on not being done, so a double click finishes once. */
  const events: SessionEvent[] = [
    {
      sessionId: session.id,
      kind: "stage_moved",
      fromStageId: session.currentStageId,
      // Null, as at the end of the pipeline.
      toStageId: null,
      trigger: "manual",
      actorUserId: actorUserId ?? null,
    },
    {
      sessionId: session.id,
      kind: "status_changed",
      fromStatus: session.status,
      toStatus: "done",
      trigger: "manual",
      actorUserId: actorUserId ?? null,
    },
  ];

  // Both history rows commit with the finish, so a crash cannot leave a done
  // card with half its history.
  const updated = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(sessions)
      .set({ status: "done", updatedAt: new Date() })
      .where(
        and(
          eq(sessions.id, session.id),
          session.currentStageId
            ? eq(sessions.currentStageId, session.currentStageId)
            : isNull(sessions.currentStageId),
          ne(sessions.status, "done"),
        ),
      )
      .returning();
    if (!row) return null;
    for (const event of events) await insertSessionEvent(tx, event);
    return row;
  });
  if (!updated) return null;

  for (const event of events) await queueSessionEventFollowUps(ctx, event);
  await queueSandboxReap(ctx, session.id);

  ctx.bus.emitBoardEvent({
    type: "session_updated",
    projectId: session.projectId,
    sessionId: session.id,
    status: "done",
    currentStageId: session.currentStageId,
  });

  return { status: "done", currentStageId: session.currentStageId };
}

/** Reopens a finished card. Nothing starts. */
export async function reopenSession(
  ctx: AppContext,
  sessionId: string,
  actorUserId?: string,
): Promise<{ status: string; currentStageId: string | null } | null> {
  const [session] = await ctx.db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!session || session.status !== "done") return null;

  const event: SessionEvent = {
    sessionId: session.id,
    kind: "status_changed",
    fromStatus: "done",
    toStatus: "active",
    trigger: "manual_back",
    actorUserId: actorUserId ?? null,
  };

  const updated = await ctx.db.transaction(async (tx) => {
    const [row] = await tx
      .update(sessions)
      .set({ status: "active", updatedAt: new Date() })
      .where(and(eq(sessions.id, session.id), eq(sessions.status, "done")))
      .returning();
    if (!row) return null;
    await insertSessionEvent(tx, event);
    return row;
  });
  if (!updated) return null;

  await queueSessionEventFollowUps(ctx, event);

  ctx.bus.emitBoardEvent({
    type: "session_updated",
    projectId: session.projectId,
    sessionId: session.id,
    status: "active",
    currentStageId: session.currentStageId,
  });

  return { status: "active", currentStageId: session.currentStageId };
}

export function defaultSessionBranch(session: { title: string; id: string }): string {
  return `feature/${slugify(session.title)}-${session.id.slice(0, 8)}`;
}

function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "feature"
  );
}

/** Gives back the machine of a card that is done or cancelled. */
export async function reapIfFinished(ctx: AppContext, sessionId: string): Promise<void> {
  const [session] = await ctx.db.select({ status: sessions.status }).from(sessions).where(eq(sessions.id, sessionId));
  if (session?.status === "done" || session?.status === "cancelled") await queueSandboxReap(ctx, sessionId);
}

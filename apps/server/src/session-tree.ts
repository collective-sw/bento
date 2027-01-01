import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { agentRuns, sessionPullRequests, sessions, stages, type Db } from "@bento/db";
import { ACTIVE_RUN_STATUSES } from "./orchestrator/start-run.js";

/**
 * Cards that spawned other cards, modelled by `sessions.parent_id`. Holds the
 * rules the column cannot state, so the HTTP route and the MCP tool refuse
 * the same things. The edge is not a dependency or an ordering: every child
 * is an ordinary card.
 */

/**
 * How many children one card may spawn. A backstop against an agent that
 * splits everything, possibly through injected text.
 */
export const MAX_CHILDREN_PER_CARD = 20;

/**
 * How deep a chain of spawns may go, counting the root as depth 1. The
 * bounded walk also terminates on a cycle.
 */
export const MAX_PARENT_DEPTH = 3;

export const PARENT_NOT_FOUND = "that session is not in this project";
export const PARENT_TOO_DEEP = `sessions can only be split ${MAX_PARENT_DEPTH} levels deep`;
export const PARENT_FULL = `that session already has ${MAX_CHILDREN_PER_CARD} children, which is the limit`;

/**
 * Why a card may not be given this parent, or null. The caller has already
 * checked access to the parent. Checked here: same project (the tenant column
 * and board query depend on it), bounded depth, and room under the child cap.
 */
export async function parentRefusal(
  db: Db,
  input: { parentId: string; projectId: string },
): Promise<string | null> {
  let currentId: string | null = input.parentId;
  let depth = 0;
  while (currentId) {
    depth += 1;
    // Compared against the depth the new row would take.
    if (depth >= MAX_PARENT_DEPTH) return PARENT_TOO_DEEP;
    const [row]: { parentId: string | null; projectId: string }[] = await db
      .select({ parentId: sessions.parentId, projectId: sessions.projectId })
      .from(sessions)
      .where(eq(sessions.id, currentId))
      .limit(1);
    if (!row) return PARENT_NOT_FOUND;
    if (row.projectId !== input.projectId) return PARENT_NOT_FOUND;
    currentId = row.parentId;
  }
  if ((await childCount(db, input.parentId)) >= MAX_CHILDREN_PER_CARD) return PARENT_FULL;
  return null;
}

export async function childCount(db: Pick<Db, "select">, sessionId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(sessions)
    .where(eq(sessions.parentId, sessionId));
  return row?.count ?? 0;
}

export interface RelatedCard {
  id: string;
  title: string;
  status: string;
  currentStageId: string | null;
  stageName: string | null;
  /** The newest run's status, or null for a card no agent has worked. */
  runStatus: string | null;
  /** Summed reported cost, null when no run reported one. */
  costUsd: number | null;
  prNumber: number | null;
  prUrl: string | null;
}

/**
 * The group a card belongs to: the parent and everything it spawned,
 * whichever end it is opened from. A card with its own parts is the root of
 * its group even when it has a parent. Read from the rows, so finished
 * children stay. Null when the card is neither parent nor child.
 */
export async function relatedGroup(
  db: Db,
  session: { id: string; parentId: string | null },
): Promise<{ parent: RelatedCard; children: RelatedCard[]; partOf: RelatedCard | null } | null> {
  const spawned = await childCount(db, session.id);
  const rootId = spawned > 0 ? session.id : (session.parentId ?? session.id);
  // When this card is itself a parent, its own parent is not in the group.
  // Read here so the drawer can name it.
  const ancestorId = spawned > 0 ? session.parentId : null;
  const rows = await db
    .select({ session: sessions, stageName: stages.name })
    .from(sessions)
    .leftJoin(stages, eq(stages.id, sessions.currentStageId))
    .where(
      or(
        eq(sessions.id, rootId),
        eq(sessions.parentId, rootId),
        ...(ancestorId ? [eq(sessions.id, ancestorId)] : []),
      ),
    )
    // Creation order, so the view is stable between visits.
    .orderBy(asc(sessions.createdAt));
  const parentRow = rows.find((r) => r.session.id === rootId);
  const childRows = rows.filter((r) => r.session.parentId === rootId);
  // A child whose parent was deleted, or a card with no children: no group.
  if (!parentRow || childRows.length === 0) return null;

  const ids = rows.map((r) => r.session.id);
  const [runRows, prRows] = await Promise.all([
    db
      .select({
        sessionId: agentRuns.sessionId,
        status: agentRuns.status,
        costUsd: agentRuns.costUsd,
        queuedAt: agentRuns.queuedAt,
      })
      .from(agentRuns)
      .where(inArray(agentRuns.sessionId, ids))
      .orderBy(desc(agentRuns.queuedAt)),
    db
      .select()
      .from(sessionPullRequests)
      .where(inArray(sessionPullRequests.sessionId, ids))
      .orderBy(asc(sessionPullRequests.createdAt)),
  ]);

  // Keyed by the number the card mirrors, since a card has a row per
  // published branch. First match wins, because two repositories can hold the
  // same number. The oldest row is the fallback.
  const prByNumber = new Map<string, string>();
  const oldestPr = new Map<string, string>();
  for (const pr of prRows) {
    const owner = rows.find((r) => r.session.id === pr.sessionId);
    if (!owner) continue;
    if (!oldestPr.has(pr.sessionId)) oldestPr.set(pr.sessionId, pr.url);
    if (owner.session.prNumber === pr.number && !prByNumber.has(pr.sessionId)) {
      prByNumber.set(pr.sessionId, pr.url);
    }
  }
  const prBySession = new Map([...oldestPr, ...prByNumber]);

  const draw = (row: (typeof rows)[number]): RelatedCard => {
    const runs = runRows.filter((r) => r.sessionId === row.session.id);
    const reported = runs.filter((r) => r.costUsd !== null);
    return {
      id: row.session.id,
      title: row.session.title,
      status: row.session.status,
      currentStageId: row.session.currentStageId,
      stageName: row.stageName ?? null,
      runStatus: runs[0]?.status ?? null,
      costUsd: reported.length > 0 ? reported.reduce((sum, r) => sum + Number(r.costUsd), 0) : null,
      prNumber: row.session.prNumber,
      prUrl: prBySession.get(row.session.id) ?? null,
    };
  };

  const ancestorRow = ancestorId ? rows.find((r) => r.session.id === ancestorId) : undefined;
  return {
    parent: draw(parentRow),
    children: childRows.map(draw),
    partOf: ancestorRow ? draw(ancestorRow) : null,
  };
}

/**
 * The children of one card, as the agent that spawned them sees them, so a
 * re-queue does not file the same part twice.
 */
export async function childCardsFor(
  db: Db,
  parentId: string,
): Promise<{ id: string; title: string; status: string; stage: string | null; agentWorking: boolean }[]> {
  const rows = await db
    .select({ session: sessions, stageName: stages.name })
    .from(sessions)
    .leftJoin(stages, eq(stages.id, sessions.currentStageId))
    .where(eq(sessions.parentId, parentId))
    .orderBy(asc(sessions.createdAt));
  if (rows.length === 0) return [];
  const active = await db
    .select({ sessionId: agentRuns.sessionId })
    .from(agentRuns)
    .where(
      and(
        inArray(
          agentRuns.sessionId,
          rows.map((r) => r.session.id),
        ),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
      ),
    );
  const working = new Set(active.map((r) => r.sessionId));
  return rows.map((r) => ({
    id: r.session.id,
    title: r.session.title,
    status: r.session.status,
    stage: r.stageName ?? null,
    agentWorking: working.has(r.session.id),
  }));
}

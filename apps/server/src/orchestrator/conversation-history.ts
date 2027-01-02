import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { agentRuns, sessions, runEvents, type Db } from "@bento/db";
import { compactTranscript, type ConversationTurn } from "@bento/core";
import { openingPrompt } from "./first-run.js";

/** A card's spoken turns, oldest first. No judge transcripts or assembling run. */
export async function loadConversationTurns(
  db: Db,
  sessionId: string,
  excludeRunId?: string,
): Promise<ConversationTurn[]> {
  const runs = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.sessionId, sessionId), ne(agentRuns.role, "judge")))
    .orderBy(asc(agentRuns.queuedAt));
  const ids = runs.map((row) => row.id).filter((id) => id !== excludeRunId);
  if (ids.length === 0) return [];

  const rows = await db
    .select({ payload: runEvents.payload, ts: runEvents.ts, seq: runEvents.seq })
    .from(runEvents)
    .where(and(inArray(runEvents.runId, ids), eq(runEvents.type, "message")))
    .orderBy(asc(runEvents.ts), asc(runEvents.seq));

  const turns: ConversationTurn[] = [];
  for (const row of rows) {
    const payload = row.payload as { role?: string; text?: string };
    if (payload.role !== "user" && payload.role !== "assistant") continue;
    const text = payload.text?.trim() ?? "";
    if (!text) continue;
    turns.push({ role: payload.role, text });
  }
  return turns;
}

/**
 * What the session was filed with, when no message of its transcript says it:
 * an imported issue's first message shows only what the person typed.
 */
async function filedAs(db: Db, sessionId: string, turns: ConversationTurn[], excludeRunId?: string): Promise<string> {
  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!session || session.kind === "coordinator") return "";
  const [earlier] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.sessionId, sessionId), ne(agentRuns.role, "judge"), excludeRunId ? ne(agentRuns.id, excludeRunId) : undefined))
    .limit(1);
  // A first run's own prompt carries it.
  if (!earlier) return "";
  const collapse = (text: string) => text.replaceAll(/\s+/g, " ").trim();
  const asked = collapse(session.description) || collapse(session.title);
  if (turns.some((turn) => turn.role === "user" && collapse(turn.text).includes(asked))) return "";
  return `This session was filed as:\n${openingPrompt(session)}`;
}

/** Compacted history for a follow-up that cannot resume a CLI session, or empty. */
export async function compactedConversation(
  db: Db,
  sessionId: string,
  excludeRunId?: string,
  budget?: number,
): Promise<string> {
  const turns = await loadConversationTurns(db, sessionId, excludeRunId);
  // Outside the budget, which drops the oldest turns first.
  return [await filedAs(db, sessionId, turns, excludeRunId), compactTranscript(turns, budget)].filter(Boolean).join("\n\n");
}

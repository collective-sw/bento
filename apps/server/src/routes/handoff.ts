import { zValidator } from "@hono/zod-validator";
import { and, asc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { rm } from "node:fs/promises";
import { type Context } from "hono";
import { sessions, projectSessions, projects, type Db } from "@bento/db";
import { canAccessProject, getAccessibleSession } from "../access.js";
import type { AppContext } from "../context.js";
import { getBetaTester } from "../feature-flags.js";
import { HandoffRefused } from "../handoff/archive.js";
import { AGENT_WORKING, cardRefusal, handoffPlan, prepareExport } from "../handoff/export.js";
import { applyCard, checkHandoff, checkInput, readAnyArchive } from "../handoff/import.js";
import { prepareWorkstreamExport, workstreamCards, workstreamPlan, workstreamRefusal } from "../handoff/workstream-export.js";
import { applyWorkstream, checkWorkstream, discardWorkstream, workstreamCheckInput } from "../handoff/workstream-import.js";
import { CARD_MOVING, HANDOFF_STALE, MOVE_LOCK_MS, activeRun, heldOnly, moveLocked, usedSince } from "../handoff/lock.js";
import { releaseHeldRuns } from "../orchestrator/held-run.js";

const label = z.string().trim().min(1).max(200);
const exportBody = z.object({
  handoffId: z.string().uuid(),
  destination: label.optional(),
  fullBundle: z.array(z.string().max(64)).max(50).default([]),
});
const handoverBody = z.object({ handoffId: z.string().uuid(), destination: label.optional() });
const arrivedBody = z.object({ kind: z.enum(["card", "workstream"]), id: z.string().uuid(), handoffId: z.string().uuid() });
const discardBody = z.object({ kind: z.literal("workstream"), chatId: z.string().uuid(), handoffId: z.string().uuid(), source: label });

const WORKING_MESSAGE = "The agent is in the middle of a turn. The session moves when the turn ends, or stop the agent first.";

/**
 * Moving a card between two local servers, which never call each other: the
 * client reads the export here and writes it to the other machine's import.
 * Outside the tenant transaction, because an export streams for as long as its
 * repositories take.
 */
export function sessionHandoffRoutes(ctx: AppContext) {
  return new Hono()
    .use("/:id/handoff/*", betaOnly(ctx))
    .use("/:id/handoff", betaOnly(ctx))
    .get("/:id/handoff", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const [project] = await ctx.db.select().from(projects).where(eq(projects.id, session.projectId));
      const working = (await activeRun(ctx.db, session.id)) !== null && !(await heldOnly(ctx, session.id));
      return c.json(await handoffPlan(ctx, session, project!, working));
    })
    .post("/:id/handoff/export", zValidator("json", exportBody), async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const [project] = await ctx.db.select().from(projects).where(eq(projects.id, session.projectId));
      const refusal = cardRefusal(session, project!);
      if (refusal) return c.json({ error: refusal, code: "CANNOT_MOVE" }, 409);

      // A held agent lets go and keeps its session; one mid turn is left alone.
      const released = await releaseHeldRuns(ctx, session.id);
      if (released !== "idle") return c.json({ error: WORKING_MESSAGE, code: AGENT_WORKING }, 409);

      const locked = await ctx.db.transaction(async (tx) => {
        const [card] = await tx.select().from(sessions).where(eq(sessions.id, session.id)).for("update");
        if (!card) return "gone" as const;
        if (card.movedTo) return "moved" as const;
        if (moveLocked(card) && card.handoffId !== body.handoffId) return "moving" as const;
        if (await activeRun(tx as unknown as Db, card.id)) return "working" as const;
        const [row] = await tx
          .update(sessions)
          .set({ movingSince: new Date(), handoffId: body.handoffId })
          .where(eq(sessions.id, card.id))
          .returning();
        return row!;
      });
      if (locked === "gone") return c.json({ error: "not found" }, 404);
      if (locked === "moved") return c.json({ error: `This session is already on ${session.movedTo ?? "another machine"}.`, code: "CANNOT_MOVE" }, 409);
      if (locked === "moving") return c.json({ error: "This session is already moving to another machine.", code: CARD_MOVING }, 409);
      if (locked === "working") return c.json({ error: WORKING_MESSAGE, code: AGENT_WORKING }, 409);

      try {
        const prepared = await prepareExport(ctx, locked, {
          handoffId: body.handoffId,
          fullBundle: new Set(body.fullBundle),
          label: body.destination ?? null,
        });
        return new Response(prepared.stream, {
          headers: { "content-type": "application/octet-stream", "x-bento-handoff": body.handoffId },
        });
      } catch (err) {
        await unlock(ctx.db, session.id, body.handoffId);
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: `Could not save the session's work: ${message}`, code: "EXPORT_FAILED" }, 500);
      }
    })
    .post("/:id/handoff/complete", zValidator("json", handoverBody), async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const done = await ctx.db.transaction(async (tx) => {
        const [card] = await tx.select().from(sessions).where(eq(sessions.id, session.id)).for("update");
        if (!card || card.handoffId !== body.handoffId) return "unknown" as const;
        if (card.movedTo) return card.movedTo;
        if (!card.movingSince) return "unknown" as const;
        // A lock that lapsed while the other machine set the card up let work start here again.
        if (await usedSince(tx as unknown as Db, card.id, card.movingSince)) return "stale" as const;
        const movedTo = body.destination ?? "another machine";
        await tx.update(sessions).set({ movingSince: null, movedTo, movedAt: new Date() }).where(eq(sessions.id, card.id));
        return movedTo;
      });
      if (done === "unknown") return c.json({ error: "This session is not moving under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      if (done === "stale") {
        await unlock(ctx.db, session.id, body.handoffId);
        return c.json({ error: "This session was used here again before the move finished, so it stays here.", code: HANDOFF_STALE }, 409);
      }
      ctx.bus.emitBoardEvent({ type: "session_updated", projectId: session.projectId, sessionId: session.id });
      return c.json({ movedTo: done });
    })
    .post("/:id/handoff/keep", zValidator("json", handoverBody), async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      // Only a lock still held is kept: one that lapsed may already have let work start.
      const [kept] = await ctx.db
        .update(sessions)
        .set({ movingSince: new Date() })
        .where(
          and(
            eq(sessions.id, session.id),
            eq(sessions.handoffId, body.handoffId),
            isNull(sessions.movedTo),
            gt(sessions.movingSince, new Date(Date.now() - MOVE_LOCK_MS)),
          ),
        )
        .returning({ id: sessions.id });
      if (!kept) return c.json({ error: "This session is not moving under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      return c.json({ kept: true });
    })
    .post("/:id/handoff/cancel", zValidator("json", handoverBody), async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      await unlock(ctx.db, session.id, body.handoffId);
      return c.json({ cancelled: true });
    });
}

export function handoffRoutes(ctx: AppContext) {
  return new Hono()
    .use("*", betaOnly(ctx))
    .post("/check", async (c) => {
      const raw: unknown = await c.req.json().catch(() => null);
      const kind = (raw as { plan?: { kind?: unknown } } | null)?.plan?.kind;
      if (kind === "workstream") {
        const parsed = workstreamCheckInput.safeParse(raw);
        if (!parsed.success) return c.json({ error: "The plan is not one this machine reads.", code: "HANDOFF_INVALID" }, 400);
        return c.json(await checkWorkstream(ctx, parsed.data));
      }
      const parsed = checkInput.safeParse(raw);
      if (!parsed.success) return c.json({ error: "The plan is not one this machine reads.", code: "HANDOFF_INVALID" }, 400);
      return c.json(await checkHandoff(ctx, parsed.data));
    })
    .post("/import", async (c) => {
      const body = c.req.raw.body;
      if (!body) return c.json({ error: "The archive is empty.", code: "HANDOFF_INVALID" }, 400);
      try {
        // The cast bridges Node's two ReadableStream declarations.
        const read = await readAnyArchive(body as unknown as ReadableStream<Uint8Array>);
        try {
          const result = read.kind === "workstream" ? await applyWorkstream(ctx, read.staged) : { kind: "card" as const, ...(await applyCard(ctx, read.staged)) };
          if (!result.alreadyHere) {
            ctx.bus.emitBoardEvent({ type: "session_updated", projectId: result.projectId, sessionId: result.sessionId });
          }
          return c.json(result, result.alreadyHere ? 200 : 201);
        } finally {
          await rm(read.staged.dir, { recursive: true, force: true });
        }
      } catch (err) {
        if (err instanceof HandoffRefused) return c.json({ error: err.message, code: err.code }, err.code === "HANDOFF_INVALID" ? 400 : 409);
        console.warn("a move could not be taken from another machine:", err);
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: `Could not set it up here: ${message}`, code: "IMPORT_FAILED" }, 500);
      }
    })
    // Asked before a source is told a move it did not see finish is done.
    .post("/arrived", zValidator("json", arrivedBody), async (c) => {
      const body = c.req.valid("json");
      const table = body.kind === "card" ? sessions : projectSessions;
      const [row] = await ctx.db
        .select({ projectId: table.projectId })
        .from(table)
        .where(and(eq(table.id, body.id), eq(table.handoffId, body.handoffId), isNull(table.movedTo)))
        .limit(1);
      return c.json({ arrived: Boolean(row && (await canAccessProject(ctx, c, row.projectId))) });
    })
    .post("/discard", zValidator("json", discardBody), async (c) => {
      const body = c.req.valid("json");
      const [chat] = await ctx.db.select().from(projectSessions).where(eq(projectSessions.id, body.chatId)).limit(1);
      if (!chat || !(await canAccessProject(ctx, c, chat.projectId))) return c.json({ error: "not found" }, 404);
      const outcome = await discardWorkstream(ctx, body);
      if (outcome === "unknown") return c.json({ error: "This workstream did not arrive under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      if (outcome === "used") return c.json({ error: "This workstream was used here since it arrived, so it stays here.", code: "HANDOFF_USED" }, 409);
      ctx.bus.emitBoardEvent({ type: "session_updated", projectId: chat.projectId, sessionId: chat.sessionId });
      return c.json({ discarded: true });
    });
}

/**
 * Moving a workstream (a project chat, its coordinator card and its threads)
 * as one, under the same rules as a card.
 */
export function workstreamHandoffRoutes(ctx: AppContext) {
  const base = "/:id/chat/sessions/:chatId/handoff";
  return new Hono()
    .use(`${base}/*`, betaOnly(ctx))
    .use(base, betaOnly(ctx))
    .get(base, async (c) => {
      const found = await accessibleChat(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const cards = await workstreamCards(ctx.db, found.chat);
      const working = async (id: string) => (await activeRun(ctx.db, id)) !== null && !(await heldOnly(ctx, id));
      return c.json(await workstreamPlan(ctx, found.chat, cards, found.project, working));
    })
    .post(`${base}/export`, zValidator("json", exportBody), async (c) => {
      const found = await accessibleChat(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const cards = await workstreamCards(ctx.db, found.chat);
      const refusal = workstreamRefusal(found.chat, cards, found.project);
      if (refusal) return c.json({ error: refusal, code: "CANNOT_MOVE" }, 409);
      for (const card of cards) {
        if ((await releaseHeldRuns(ctx, card.id)) !== "idle") return c.json({ error: workingMessage(card, found.chat), code: AGENT_WORKING }, 409);
      }

      const locked = await ctx.db.transaction(async (tx) => {
        const db = tx as unknown as Db;
        const [chat] = await db.select().from(projectSessions).where(eq(projectSessions.id, found.chat.id)).for("update");
        if (!chat) return { refused: "gone" as const };
        if (chat.movedTo) return { refused: "moved" as const };
        const rows = await lockCards(db, chat);
        for (const card of rows) {
          if (card.movedTo) return { refused: "moved" as const };
          if (moveLocked(card) && card.handoffId !== body.handoffId) return { refused: "moving" as const };
          if (await activeRun(db, card.id)) return { refused: "working" as const, card };
        }
        const now = new Date();
        await db.update(sessions).set({ movingSince: now, handoffId: body.handoffId }).where(inArray(sessions.id, rows.map((r) => r.id)));
        const [updated] = await db.update(projectSessions).set({ handoffId: body.handoffId }).where(eq(projectSessions.id, chat.id)).returning();
        return { chat: updated!, cards: await workstreamCards(db, updated!) };
      });
      if ("refused" in locked) {
        if (locked.refused === "gone") return c.json({ error: "not found" }, 404);
        if (locked.refused === "moved") return c.json({ error: "This workstream is already on another machine.", code: "CANNOT_MOVE" }, 409);
        if (locked.refused === "moving") return c.json({ error: "This workstream is already moving to another machine.", code: CARD_MOVING }, 409);
        return c.json({ error: workingMessage(locked.card!, found.chat), code: AGENT_WORKING }, 409);
      }

      try {
        const prepared = await prepareWorkstreamExport(ctx, locked.chat, locked.cards, {
          handoffId: body.handoffId,
          fullBundle: new Set(body.fullBundle),
          label: body.destination ?? null,
        });
        return new Response(prepared.stream, {
          headers: { "content-type": "application/octet-stream", "x-bento-handoff": body.handoffId },
        });
      } catch (err) {
        await unlockChat(ctx.db, found.chat, body.handoffId);
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: `Could not save the workstream's work: ${message}`, code: "EXPORT_FAILED" }, 500);
      }
    })
    .post(`${base}/complete`, zValidator("json", handoverBody), async (c) => {
      const found = await accessibleChat(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const done = await ctx.db.transaction(async (tx) => {
        const db = tx as unknown as Db;
        const [chat] = await db.select().from(projectSessions).where(eq(projectSessions.id, found.chat.id)).for("update");
        if (!chat || chat.handoffId !== body.handoffId) return "unknown" as const;
        if (chat.movedTo) return chat.movedTo;
        const rows = await lockCards(db, chat);
        for (const card of rows) {
          // A thread started after the lock was taken is work the archive does not hold.
          if (card.handoffId !== body.handoffId) return "stale" as const;
          if (!card.movingSince) return "unknown" as const;
          if (await usedSince(db, card.id, card.movingSince)) return "stale" as const;
        }
        const movedTo = body.destination ?? "another machine";
        const now = new Date();
        await db.update(sessions).set({ movingSince: null, movedTo, movedAt: now }).where(inArray(sessions.id, rows.map((r) => r.id)));
        await db.update(projectSessions).set({ movedTo, movedAt: now }).where(eq(projectSessions.id, chat.id));
        return movedTo;
      });
      if (done === "unknown") return c.json({ error: "This workstream is not moving under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      if (done === "stale") {
        await unlockChat(ctx.db, found.chat, body.handoffId);
        return c.json({ error: "This workstream was used here again before the move finished, so it stays here.", code: HANDOFF_STALE }, 409);
      }
      ctx.bus.emitBoardEvent({ type: "session_updated", projectId: found.project.id, sessionId: found.chat.sessionId });
      return c.json({ movedTo: done });
    })
    .post(`${base}/keep`, zValidator("json", handoverBody), async (c) => {
      const found = await accessibleChat(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const kept = await ctx.db
        .update(sessions)
        .set({ movingSince: new Date() })
        .where(
          and(
            or(eq(sessions.projectSessionId, found.chat.id), eq(sessions.id, found.chat.sessionId)),
            eq(sessions.handoffId, body.handoffId),
            isNull(sessions.movedTo),
            gt(sessions.movingSince, new Date(Date.now() - MOVE_LOCK_MS)),
          ),
        )
        .returning({ id: sessions.id });
      if (!kept.some((k) => k.id === found.chat.sessionId)) return c.json({ error: "This workstream is not moving under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      return c.json({ kept: true });
    })
    .post(`${base}/cancel`, zValidator("json", handoverBody), async (c) => {
      const found = await accessibleChat(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      await unlockChat(ctx.db, found.chat, body.handoffId);
      return c.json({ cancelled: true });
    });
}

type ChatRow = typeof projectSessions.$inferSelect;

async function accessibleChat(ctx: AppContext, c: Context) {
  if (!getBetaTester(ctx, c)) return null;
  const projectId = c.req.param("id")!;
  if (!(await canAccessProject(ctx, c, projectId))) return null;
  const [chat] = await ctx.db
    .select()
    .from(projectSessions)
    .where(and(eq(projectSessions.id, c.req.param("chatId")!), eq(projectSessions.projectId, projectId)))
    .limit(1);
  const [project] = chat ? await ctx.db.select().from(projects).where(eq(projects.id, projectId)) : [];
  return chat && project ? { chat, project } : null;
}

/** The chat's card and its threads, locked in id order so two moves never wait on each other. */
async function lockCards(db: Db, chat: ChatRow) {
  return db
    .select()
    .from(sessions)
    .where(or(eq(sessions.projectSessionId, chat.id), eq(sessions.id, chat.sessionId)))
    .orderBy(asc(sessions.id))
    .for("update");
}

function workingMessage(card: { id: string; title: string }, chat: ChatRow): string {
  const who = card.id === chat.sessionId ? "The chat's agent" : `The agent of ${card.title}`;
  return `${who} is in the middle of a turn. The workstream moves when the turn ends, or stop that agent first.`;
}

async function unlockChat(db: Db, chat: ChatRow, handoffId: string): Promise<void> {
  await db
    .update(sessions)
    .set({ movingSince: null })
    .where(and(or(eq(sessions.projectSessionId, chat.id), eq(sessions.id, chat.sessionId)), eq(sessions.handoffId, handoffId), isNull(sessions.movedTo)));
}

function betaOnly(ctx: AppContext): MiddlewareHandler {
  return async (c, next) => {
    if (!getBetaTester(ctx, c)) return c.json({ error: "not found" }, 404);
    await next();
  };
}
async function unlock(db: Db, sessionId: string, handoffId: string): Promise<void> {
  await db
    .update(sessions)
    .set({ movingSince: null })
    .where(and(eq(sessions.id, sessionId), eq(sessions.handoffId, handoffId)));
}

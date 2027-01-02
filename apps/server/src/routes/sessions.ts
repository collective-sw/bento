import { randomUUID } from "node:crypto";
import { recordedRunEvent } from "../events.js";
import { zValidator } from "@hono/zod-validator";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { CARD_MOVING, moveLocked, moveRefusal } from "../handoff/lock.js";
import { NOT_COORDINATOR, coordinatorFollowUp, isCoordinatorCard, personWroteToCoordinator, tellCoordinator } from "../orchestrator/project-chat.js";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { attachToMessage, messageAttachments, stashMessageInputs, stashRunInputs, type MessageAttachment, type RunInputFile } from "../message-attachments.js";
import { z } from "zod";
import { continuedRunIds, parentDeleteRefusal, withoutBootSteps, type AgentEvent } from "@bento/core";
import {
  agentProfiles,
  agentRuns,
  sessionEvents,
  sessionMessages,
  sessionPullRequests,
  runArtifacts,
  runEvents,
  sessions,
  gateChecks,
  member,
  pipelines,
  projects,
  repositories,
  sandboxes,
  user,
  stages,
} from "@bento/db";
import type { SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { deferAfterCommit, respondAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import { actor } from "../middleware/actor.js";
import { canAccessProject, getAccessibleSession } from "../access.js";
import { driverForSandbox, SandboxDriverUnavailable } from "../orchestrator/sandbox-driver.js";
import { childCount, parentRefusal, relatedGroup } from "../session-tree.js";
import { getBetaTester, runsForCaller } from "../feature-flags.js";
import { finishSession, reopenSession } from "../orchestrator/session-lifecycle.js";
import { ACTIVE_RUN_STATUSES, CARD_BUSY, CARD_BUSY_ARCHIVE, CARD_BUSY_DELETE, NO_REPOSITORIES, projectHasRepositories, startRunIfIdle } from "../orchestrator/start-run.js";
import { enqueueRun } from "../orchestrator/queue.js";
import { NO_AGENT_TO_START, laneForRun, latestProjectAgent, nameBranch, openingPrompt } from "../orchestrator/first-run.js";
import { liveDeliveryOf, nudgeAndAwaitSent } from "../orchestrator/remote-live.js";
import { queueLinearIssueCreate } from "../orchestrator/linear-sync.js";
import {
  claimQueuedMessages,
  enqueueMessage,
  markMessagesDelivered,
  requeueMessages,
} from "../orchestrator/messages.js";
import { latestConversationRun } from "../orchestrator/conversation-run.js";
import { releaseHeldRuns } from "../orchestrator/held-run.js";
import { AGENT_SWITCH_WHILE_WORKING, UNKNOWN_AGENT, ownedProfile, switchedFollowUp } from "../orchestrator/agent-switch.js";
import { asPipelineRun } from "../orchestrator/pipeline-run.js";
import { buildCiFixPrompt, buildConflictResolutionPrompt, buildRebaseForPublishPrompt } from "../orchestrator/prompt.js";
import { finishMergedSession, recordEnded } from "../orchestrator/project-pulls.js";
import { GITHUB_NOT_CONNECTED, publishCard } from "../orchestrator/publish-card.js";
import { startSessionFollowUpRun, startSessionRebaseRun } from "../orchestrator/rebase-run.js";
import { parseRepoUrl, type GitHubClient, type GitHubPublisher } from "@bento/github";
import { githubConnectionFor } from "../github.js";
import {
  sessionPullRequestHistory,
  sessionPullRequestTargets,
  pullRequestStateOf,
  type SessionPullRequestTarget,
} from "../session-prs.js";
import { collectSessionChanges } from "../session-changes.js";
import { cardFolder, readCardFile, readCardImage } from "../card-file.js";

const createSession = z.object({
  projectId: z.string().uuid(),
  title: z.string().min(1),
  description: z.string().default(""),
  /** The card this one was split out of. */
  parentId: z.string().uuid().optional(),
});

/** The card's log with who moved it, joined here so every reader agrees. */
function sessionHistory(c: Parameters<typeof db>[0], ctx: AppContext, sessionId: string) {
  return db(c, ctx)
    .select({
      event: sessionEvents,
      actorName: user.name,
      actorEmail: user.email,
    })
    .from(sessionEvents)
    .leftJoin(user, eq(user.id, sessionEvents.actorUserId))
    .where(eq(sessionEvents.sessionId, sessionId))
    .orderBy(asc(sessionEvents.at));
}

/** Attaches to each card the URL of the row `sessions.pr_number` mirrors. */
async function withPullRequestUrls<T extends { id: string; prNumber: number | null }>(
  c: Parameters<typeof db>[0],
  ctx: AppContext,
  rows: T[],
): Promise<(T & { prUrl: string | null })[]> {
  const wanted = rows.filter((row) => row.prNumber !== null).map((row) => row.id);
  if (wanted.length === 0) return rows.map((row) => ({ ...row, prUrl: null }));
  const prs = await db(c, ctx)
    .select()
    .from(sessionPullRequests)
    .where(inArray(sessionPullRequests.sessionId, wanted))
    .orderBy(asc(sessionPullRequests.createdAt));
  /**
   * Matched on the number the card mirrors: a card keeps a row per branch it
   * published from. First match wins (numbers are per repository), and the
   * oldest row is the fallback for a number linked by hand.
   */
  const byNumber = new Map<string, string>();
  const oldest = new Map<string, string>();
  for (const pr of prs) {
    const owner = rows.find((row) => row.id === pr.sessionId);
    if (!owner) continue;
    if (!oldest.has(pr.sessionId)) oldest.set(pr.sessionId, pr.url);
    if (owner.prNumber === pr.number && !byNumber.has(pr.sessionId)) byNumber.set(pr.sessionId, pr.url);
  }
  return rows.map((row) => ({ ...row, prUrl: byNumber.get(row.id) ?? oldest.get(row.id) ?? null }));
}

/** "acme/api" from a GitHub address, for a repository no longer in the project. */
function repoNameFromUrl(repoUrl: string): string {
  return repoUrl.replace(/\.git$/, "").split("/").slice(-2).join("/") || repoUrl;
}

interface PullRequestMergeRow {
  name: string;
  number: number;
  url: string;
  defaultBranch: string;
  /**
   * "conflicted" implies the pull request is still open. "unknown" is
   * anything unreadable: no GitHub connection, a non-GitHub remote,
   * mergeability still computing, a refused read.
   */
  state: "clean" | "conflicted" | "unknown";
}

interface PullRequestCheckRow {
  name: string;
  number: number;
  url: string;
  /** "passed" also when no checks are configured. "unknown" is anything unreadable. */
  state: "passed" | "pending" | "failed" | "unknown";
}

/**
 * In multi mode a slow GitHub answer holds a pooled connection inside the
 * tenant transaction. Past this bound the state is "unknown".
 */
const MERGE_STATE_TIMEOUT_MS = 8000;

/** One failing read does not spoil the others. */
async function readMergeStates(
  connection: (GitHubClient & GitHubPublisher) | undefined,
  rows: SessionPullRequestTarget[],
): Promise<PullRequestMergeRow[]> {
  return Promise.all(
    rows.map(async (row) => {
      const base: Omit<PullRequestMergeRow, "state"> = {
        name: row.name ?? repoNameFromUrl(row.repoUrl),
        number: row.number,
        url: row.url,
        defaultBranch: row.defaultBranch ?? "main",
      };
      const parsed = parseRepoUrl(row.repoUrl);
      if (!connection?.mergeState || !parsed) return { ...base, state: "unknown" };
      try {
        const summary = await boundedRead(
          connection.mergeState({ owner: parsed.owner, repo: parsed.repo, prNumber: row.number }),
        );
        return { ...base, state: summary.state };
      } catch {
        return { ...base, state: "unknown" };
      }
    }),
  );
}

interface PullRequestStateRow {
  number: number;
  url: string;
  /** "closed" means closed without merging. "unknown" is anything unreadable. */
  state: "merged" | "open" | "closed" | "unknown";
}

/** One failing read does not spoil the others. */
async function readPullRequestStates(
  connection: (GitHubClient & GitHubPublisher) | undefined,
  rows: (SessionPullRequestTarget & { state?: string })[],
): Promise<PullRequestStateRow[]> {
  return Promise.all(
    rows.map(async (row) => {
      const base = { number: row.number, url: row.url };
      if (row.state === "merged") return { ...base, state: "merged" as const };
      const parsed = parseRepoUrl(row.repoUrl);
      if (!connection || !parsed) return { ...base, state: "unknown" as const };
      try {
        const pr = await boundedRead(
          connection.getPullRequest({ owner: parsed.owner, repo: parsed.repo, prNumber: row.number }),
        );
        return { ...base, state: pullRequestStateOf(pr) };
      } catch {
        return { ...base, state: "unknown" as const };
      }
    }),
  );
}

/** One failing read does not spoil the others. */
async function readCheckStates(
  connection: (GitHubClient & GitHubPublisher) | undefined,
  rows: SessionPullRequestTarget[],
): Promise<PullRequestCheckRow[]> {
  return Promise.all(
    rows.map(async (row) => {
      const base: Omit<PullRequestCheckRow, "state"> = {
        name: row.name ?? repoNameFromUrl(row.repoUrl),
        number: row.number,
        url: row.url,
      };
      const parsed = parseRepoUrl(row.repoUrl);
      if (!connection || !parsed) return { ...base, state: "unknown" };
      try {
        const checks = await boundedRead(
          connection.checks({ owner: parsed.owner, repo: parsed.repo, prNumber: row.number }),
        );
        if (checks.failed > 0) return { ...base, state: "failed" };
        if (checks.pending > 0) return { ...base, state: "pending" };
        return { ...base, state: "passed" };
      } catch {
        return { ...base, state: "unknown" };
      }
    }),
  );
}

/** The timer is cleared on the fast path so it cannot outlive the request. */
async function boundedRead<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("merge state read timed out")), MERGE_STATE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Thrown so the delete rolls back: a deleted card with a running machine is a
 * billed sandbox nothing can find.
 */
class SandboxDestroyFailed extends Error {
  /** A missing driver will fail the same way on every retry. */
  readonly permanent: boolean;

  constructor(message: string, permanent = false) {
    super(message);
    this.permanent = permanent;
  }
}

/** Events returned per finished run by the conversation route: the tail. */
export const CONVERSATION_EVENTS_PER_RUN = 200;

/** The first message on a session nobody started, such as an imported Linear issue: it starts the agent. */
async function startOnMessage(
  ctx: AppContext,
  c: Context,
  session: typeof sessions.$inferSelect,
  message: { text: string; attachments?: MessageAttachment[] | undefined; agentProfileId?: string | undefined },
  /** Reopens a finished session, or answers why not. Called only once nothing refuses the message. */
  reopen: () => Promise<Response | null>,
): Promise<Response> {
  const tx = db(c, ctx);
  if (!(await projectHasRepositories(tx, session.projectId))) return c.json({ error: NO_REPOSITORIES }, 409);
  if (message.attachments?.length && !ctx.artifacts) {
    return c.json({ error: "This server has no file storage, so it cannot take files with a first message." }, 409);
  }
  const agentProfileId = message.agentProfileId ?? (await latestProjectAgent(tx, session.projectId));
  if (!agentProfileId) return c.json({ error: NO_AGENT_TO_START }, 400);
  const stageId = await laneForRun(tx, session);
  if (!stageId) return c.json({ error: "This project's board has no lane, so no agent can start. Add one in Settings." }, 400);
  const [project] = await tx.select().from(projects).where(eq(projects.id, session.projectId)).limit(1);
  const executor = project?.executor ?? "server";
  const refused = await reopen();
  if (refused) return refused;
  await nameBranch(tx, session);
  const run = await startRunIfIdle(tx, {
    type: "pipeline" as const,
    sessionId: session.id,
    stageId,
    agentProfileId,
    prompt: openingPrompt(session, message.text),
    ...(message.text ? { shownPrompt: message.text } : {}),
    cliSessionId: null,
    executor,
    startedBy: actor(c),
  }, ctx.analytics, (task) => deferAfterCommit(c, async () => task()));
  if (run === "busy") return c.json({ error: CARD_BUSY }, 409);
  if (run === "gone") return c.json({ error: "not found" }, 404);
  if ("outOfCompute" in run) return c.json({ error: run.outOfCompute, code: "PLAN_LIMIT" }, 402);
  if (message.attachments?.length) {
    const inputFiles = await stashRunInputs(ctx, run.id, message.attachments);
    await tx.update(agentRuns).set({ inputFiles }).where(eq(agentRuns.id, run.id));
  }
  if (executor === "server") await enqueueRun(ctx, run.id);
  return c.json({ queued: false as const, run }, 201);
}

export function sessionRoutes(ctx: AppContext) {
  return new Hono()
    .get("/", async (c) => {
      const projectId = c.req.query("projectId");
      if (!projectId) return c.json({ error: "projectId is required" }, 400);
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const rows = await db(c, ctx).select().from(sessions).where(and(eq(sessions.projectId, projectId), NOT_COORDINATOR));
      return c.json(await withPullRequestUrls(c, ctx, rows));
    })
    .post("/", zValidator("json", createSession), async (c) => {
      const body = c.req.valid("json");
      if (!(await canAccessProject(ctx, c, body.projectId))) return c.json({ error: "not found" }, 404);
      const [pipeline] = await db(c, ctx)
        .select()
        .from(pipelines)
        .where(eq(pipelines.projectId, body.projectId));
      if (!pipeline) return c.json({ error: "project has no pipeline" }, 400);
      /**
       * The parent must be visible to the caller, in this project, and not
       * deep in a chain of splits. The access check comes first, with the
       * usual 404.
       */
      if (body.parentId) {
        const parent = await getAccessibleSession(ctx, c, body.parentId);
        if (!parent) return c.json({ error: "not found" }, 404);
        const refusal = await parentRefusal(db(c, ctx), {
          parentId: body.parentId,
          projectId: body.projectId,
        });
        if (refusal) return c.json({ error: refusal }, 400);
      }
      const [session] = await db(c, ctx)
        .insert(sessions)
        .values({
          projectId: body.projectId,
          pipelineId: pipeline.id,
          title: body.title,
          description: body.description,
          ...(body.parentId ? { parentId: body.parentId } : {}),
        })
        .returning();
      if (!session) return c.json({ error: "something went wrong saving the session; try again" }, 500);
      // Mirror the card into Linear. Queued so a slow Linear never blocks the
      // card, and after the commit (like the metric) so the card exists.
      const createdBy = actor(c);
      deferAfterCommit(c, async () => {
        ctx.analytics?.capture({
          event: "feature card created",
          userId: createdBy,
          organizationId: session.organizationId,
          properties: { feature_id: session.id, project_id: session.projectId },
        });
        await queueLinearIssueCreate(ctx, session);
      });
      return c.json(session, 201);
    })
    .get("/:id", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const runs = await db(c, ctx)
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.sessionId, session.id))
        .orderBy(desc(agentRuns.queuedAt));
      const [withUrl] = await withPullRequestUrls(c, ctx, [session]);
      /** All of them: a card spanning repositories has a pull request in each. */
      const pullRequests = await sessionPullRequestTargets(db(c, ctx), session);
      /** And those on earlier branches. /pull-request-status says which merged. */
      const history = await sessionPullRequestHistory(db(c, ctx), session);
      const continued = continuedRunIds([...runs].reverse());
      return c.json({
        ...(withUrl ?? session),
        runs: (await runsForCaller(ctx, c, runs)).map((run) => ({ ...run, continues: continued.has(run.id) })),
        pullRequests: pullRequests.map((pr) => ({
          // A removed repository's pull request is named by its address.
          name: pr.name ?? repoNameFromUrl(pr.repoUrl),
          number: pr.number,
          url: pr.url,
        })),
        pullRequestHistory: history.map((pr) => ({
          name: pr.name ?? repoNameFromUrl(pr.repoUrl),
          number: pr.number,
          url: pr.url,
          branch: pr.branch,
          current: pr.current,
        })),
      });
    })
    /**
     * Removes the card with its runs, transcripts, history, gate checks and
     * sandbox. The branch and pull requests survive untracked. A card that
     * spawned others is refused: the foreign key deliberately has no cascade.
     */
    .delete("/:id", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);

      // An agent only waiting to be spoken to is not a reason to refuse.
      await releaseHeldRuns(ctx, session.id);
      const outcome = await db(c, ctx)
        .transaction(async (tx) => {
          /** The row lock startRunIfIdle takes, so a delete and a run start serialize. */
          const [locked] = await tx
            .select({ id: sessions.id, movingSince: sessions.movingSince })
            .from(sessions)
            .where(eq(sessions.id, session.id))
            .for("update");
          if (!locked) return "gone" as const;
          // A pointer to a moved card may go; a card in flight would take its export with it.
          if (moveLocked({ movingSince: locked.movingSince, movedTo: null })) return "moving" as const;

          // After the lock, so a part filed this instant is counted, not a
          // 500.
          const children = await childCount(tx, session.id);
          if (children > 0) return { refused: parentDeleteRefusal(children) };

          const [active] = await tx
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .where(and(eq(agentRuns.sessionId, session.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
            .limit(1);
          // Queued counts as working, so no job can name a run this delete
          // removes.
          if (active) return "busy" as const;

          /**
           * The machines go before the rows, and a failure fails the request:
           * the other order leaves a metered sandbox nothing can name.
           * Destroyed rows are read too, so they go as well.
           */
          const owned = await tx.select().from(sandboxes).where(eq(sandboxes.sessionId, session.id));
          for (const sandbox of owned.filter((s) => s.status !== "destroyed")) {
            try {
              const driver = driverForSandbox(ctx.drivers, sandbox, ctx);
              const handle: SandboxHandle = {
                externalId: sandbox.externalId,
                provider: driver.provider,
                workdir: sandbox.workdir,
                ...(sandbox.imageRef ? { imageRef: sandbox.imageRef } : {}),
              };
              await driver.destroy(handle);
            } catch (err) {
              if (err instanceof SandboxDriverUnavailable) {
                throw new SandboxDestroyFailed(
                  `No ${err.provider} driver is configured on this server, so the sandbox cannot be destroyed from here. The session was not deleted.`,
                  true,
                );
              }
              throw new SandboxDestroyFailed(err instanceof Error ? err.message : String(err));
            }
          }

          // Local mode: removing the worktree leaves the branch where it is.
          // Uncommitted work goes, and so does the workspace directory.
          const repos = await tx.select().from(repositories).where(eq(repositories.projectId, session.projectId));
          await ctx.worktrees.removeWorkspace(repos, session.id);

          // Runs, gate checks, history and pull request links cascade from
          // this row.
          await tx.delete(sessions).where(eq(sessions.id, session.id));
          /**
           * The sandbox rows go last and by id: agent_runs.sandbox_id is "no
           * action", and the delete above set their session_id to null. That
           * "set null" normally leaves evidence of a machine adrift; here the
           * machines are confirmed gone.
           */
          if (owned.length > 0) {
            await tx.delete(sandboxes).where(
              inArray(
                sandboxes.id,
                owned.map((s) => s.id),
              ),
            );
          }
          return "deleted" as const;
        })
        .catch((err: unknown) => {
          if (err instanceof SandboxDestroyFailed) return err;
          throw err;
        });

      if (outcome instanceof SandboxDestroyFailed) {
        if (outcome.permanent) return c.json({ error: outcome.message }, 409);
        return c.json(
          { error: `the sandbox could not be destroyed (${outcome.message}). The session was not deleted; try again` },
          502,
        );
      }
      // A repeat is 404: success would not tell "already deleted" from "not
      // yours".
      if (outcome === "gone") return c.json({ error: "not found" }, 404);
      if (outcome === "busy") return c.json({ error: CARD_BUSY_DELETE }, 409);
      if (outcome === "moving") {
        return c.json({ error: "This session is moving to another machine. Delete it once the move ends.", code: CARD_MOVING }, 409);
      }
      if (typeof outcome === "object" && "refused" in outcome) {
        return c.json({ error: outcome.refused }, 409);
      }

      ctx.bus.emitBoardEvent({
        type: "session_deleted",
        projectId: session.projectId,
        sessionId: session.id,
      });
      return c.json({ ok: true });
    })
    /**
     * Hides a session from Sessions until it is restored. A held agent is let
     * go first; one in the middle of a turn is refused, not stopped.
     */
    .post("/:id/archive", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      if (isCoordinatorCard(session)) return c.json({ error: "A workstream cannot be archived." }, 400);
      if (session.archivedAt) return c.json(session);

      await releaseHeldRuns(ctx, session.id);
      const outcome = await db(c, ctx).transaction(async (tx) => {
        const [locked] = await tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, session.id)).for("update");
        if (!locked) return "gone" as const;
        const [active] = await tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(and(eq(agentRuns.sessionId, session.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
          .limit(1);
        if (active) return "busy" as const;
        const [updated] = await tx
          .update(sessions)
          .set({ archivedAt: new Date() })
          .where(eq(sessions.id, session.id))
          .returning();
        return updated ?? ("gone" as const);
      });
      if (outcome === "gone") return c.json({ error: "not found" }, 404);
      if (outcome === "busy") return c.json({ error: CARD_BUSY_ARCHIVE, code: "CARD_BUSY" }, 409);
      ctx.bus.emitBoardEvent({ type: "session_updated", projectId: session.projectId, sessionId: session.id });
      return c.json(outcome);
    })
    .post("/:id/unarchive", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      if (!session.archivedAt) return c.json(session);
      const [updated] = await db(c, ctx)
        .update(sessions)
        .set({ archivedAt: null, updatedAt: new Date() })
        .where(eq(sessions.id, session.id))
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      ctx.bus.emitBoardEvent({ type: "session_updated", projectId: session.projectId, sessionId: session.id });
      return c.json(updated);
    })
    /** Which browser this card's agents may use, or null for none. A held agent is let go, since its tools are fixed. */
    .put("/:id/browser", zValidator("json", z.object({ browser: z.enum(["bento", "own"]).nullable() })), async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const { browser } = c.req.valid("json");
      if (session.browser === browser) return c.json(session);
      const [updated] = await db(c, ctx)
        .update(sessions)
        .set({ browser, updatedAt: new Date() })
        .where(eq(sessions.id, session.id))
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      deferAfterCommit(c, async () => {
        await releaseHeldRuns(ctx, session.id, { waitMs: 0 }).catch(() => {});
        ctx.bus.emitBoardEvent({ type: "session_updated", projectId: session.projectId, sessionId: session.id });
      });
      return c.json(updated);
    })
    /** Every finished run's events in order. The live run is streamed instead. */
    .get("/:id/conversation", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const terminal = ["succeeded", "failed", "cancelled"];
      const runRows = await db(c, ctx)
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.sessionId, session.id))
        .orderBy(asc(agentRuns.queuedAt));
      // The last 30 finished runs bound the payload.
      const finishedRuns = runRows.filter((r) => terminal.includes(r.status)).slice(-30);
      // By the runs' own profiles, so a colleague's agent is named.
      const profileIds = [...new Set(finishedRuns.map((r) => r.agentProfileId))];
      const profileRows = profileIds.length
        ? await db(c, ctx)
            .select({ id: agentProfiles.id, name: agentProfiles.name })
            .from(agentProfiles)
            .where(inArray(agentProfiles.id, profileIds))
        : [];
      const names = new Map(profileRows.map((p) => [p.id, p.name]));

      /** The tail of each run. GET /api/runs/:id/events/before pages the rest. */
      // Decided over every run, not only the finished ones shown: the
      // run a block continues may be older than the thirty kept here.
      const continued = continuedRunIds(runRows);
      const blocks = [];
      for (const run of finishedRuns) {
        const tail = await db(c, ctx)
          .select({ seq: runEvents.seq, type: runEvents.type, payload: runEvents.payload, ts: runEvents.ts })
          .from(runEvents)
          .where(eq(runEvents.runId, run.id))
          .orderBy(desc(runEvents.seq))
          .limit(CONVERSATION_EVENTS_PER_RUN);
        tail.reverse();
        const firstSeq = tail[0]?.seq ?? null;
        const earlierRows = firstSeq === null || firstSeq <= 1
          ? []
          : await db(c, ctx)
              .select({ earlier: sql<number>`count(*)::int` })
              .from(runEvents)
              .where(and(eq(runEvents.runId, run.id), sql`${runEvents.seq} < ${firstSeq}`));
        const earlier = earlierRows[0]?.earlier ?? 0;
        // Keep the checklist visible without adding out-of-page rows to the transcript.
        const olderTodos = session.projectSessionId && firstSeq !== null && earlier > 0 && !tail.some((e) => e.type === "thread_todos")
          ? (await db(c, ctx)
              .select({ seq: runEvents.seq, payload: runEvents.payload })
              .from(runEvents)
              .where(and(eq(runEvents.runId, run.id), eq(runEvents.type, "thread_todos"), sql`${runEvents.seq} < ${firstSeq}`))
              .orderBy(desc(runEvents.seq))
              .limit(1))[0]
          : undefined;
        const todoEvent = olderTodos?.payload as AgentEvent | undefined;
        blocks.push({
          runId: run.id,
          agentName: names.get(run.agentProfileId) ?? "agent",
          queuedAt: run.queuedAt,
          status: run.status,
          /** A continuing run's boot steps are left out here, so every client agrees. */
          continues: continued.has(run.id),
          events: continued.has(run.id)
            ? withoutBootSteps(tail.map(recordedRunEvent), true)
            : tail.map(recordedRunEvent),
          firstSeq,
          earlier,
          ...(olderTodos && todoEvent?.type === "thread_todos" ? { olderTodos: { seq: olderTodos.seq, items: todoEvent.items } } : {}),
        });
      }
      // Messages not yet a user line in any transcript, so a reload shows
      // each once. A run a message started writes it as it is claimed, which
      // can wait on a full queue.
      const pending = await db(c, ctx)
        .select()
        .from(sessionMessages)
        .where(and(
          eq(sessionMessages.sessionId, session.id),
          sql`(${sessionMessages.status} = 'queued' or (
            ${sessionMessages.status} = 'delivered'
            and exists (select 1 from ${agentRuns} r where r.id = ${sessionMessages.runId} and r.status in ('queued', 'starting'))
            and not exists (select 1 from ${runEvents} e where e.run_id = ${sessionMessages.runId} and e.type = 'message' and e.payload->>'role' = 'user')
          ))`,
        ))
        .orderBy(asc(sessionMessages.createdAt));
      return c.json({
        blocks,
        pending: pending.map((m) => ({ id: m.id, text: m.text, status: m.status, createdAt: m.createdAt })),
      });
    })
    /**
     * A message to the card's agent. Idle: it resumes the latest session now.
     * Working: it waits and is delivered as a resume when the run ends.
     */
    .post("/:id/message", bodyLimit({ maxSize: 12 * 1024 * 1024 }), zValidator("json", z.object({
      text: z.string().max(20000),
      attachments: messageAttachments.optional(),
      /** The agent that answers, from here on: `/agent-<name>` in a composer. */
      agentProfileId: z.string().uuid().optional(),
    })), async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const moved = moveRefusal(session);
      if (moved) return c.json(moved, 409);
      const body = c.req.valid("json");
      const owned = body.agentProfileId ? await ownedProfile(db(c, ctx), actor(c), body.agentProfileId) : null;
      // Another team's agent would carry that team's keys into this card's run.
      const switchTo = owned && owned.organizationId === session.organizationId ? owned : null;
      if (body.agentProfileId && !switchTo) return c.json({ error: UNKNOWN_AGENT, code: "UNKNOWN_AGENT" }, 400);
      // A chat's coordinator keeps its own agent: `/agent-<name>` there starts a thread (POST /api/projects/:id/chat/threads).
      if (switchTo && isCoordinatorCard(session)) return c.json({ error: "In a project chat, naming an agent starts a thread on it." }, 400);
      // A session finished by its merge is reopened by the next message; any other finished card is reopened by hand.
      const reopens = session.status === "done" && !isCoordinatorCard(session) && Boolean(body.text.trim() || body.attachments?.length);
      if (session.status === "cancelled" || (session.status === "done" && !reopens)) {
        return c.json({ error: `session is ${session.status}; reopen it first` }, 409);
      }
      const reopen = async () =>
        reopens && !(await reopenSession(ctx, session.id, actor(c)))
          ? c.json({ error: "the session moved while you were looking at it" }, 409)
          : null;
      let text = body.text.trim();
      if (!text && !body.attachments?.length) return c.json({ error: "Enter a message or attach a file." }, 400);
      const newestRun = () =>
        db(c, ctx)
          .select()
          .from(agentRuns)
          .where(and(eq(agentRuns.sessionId, session.id), eq(agentRuns.type, "pipeline")))
          .orderBy(desc(agentRuns.queuedAt))
          .limit(1);
      let [newest] = await newestRun();
      /*
       * Another agent cannot speak into this one's process, so a held agent is
       * let go first and the message starts the new one. One mid turn is not
       * cut off.
       */
      if (switchTo && newest && newest.agentProfileId !== switchTo.id && (ACTIVE_RUN_STATUSES as readonly string[]).includes(newest.status)) {
        if ((await releaseHeldRuns(ctx, session.id)) !== "idle") {
          return c.json({ error: AGENT_SWITCH_WHILE_WORKING, code: "CARD_BUSY" }, 409);
        }
        [newest] = await newestRun();
      }
      if (!newest) return startOnMessage(ctx, c, session, { text, attachments: body.attachments, agentProfileId: switchTo?.id }, reopen);
      const latest = asPipelineRun(newest);
      const working =
        latest.status === "queued" || latest.status === "starting" || latest.status === "running";
      // An idle card would start a new workspace, which needs a checkout.
      if (!working && !(await projectHasRepositories(db(c, ctx), session.projectId))) {
        return c.json({ error: NO_REPOSITORIES }, 409);
      }
      const refused = await reopen();
      if (refused) return refused;

      const messageId = randomUUID();
      let inputFiles: RunInputFile[] | undefined;
      if (body.attachments?.length) {
        const [sandbox] = await db(c, ctx).select().from(sandboxes)
          .where(and(eq(sandboxes.sessionId, session.id), ne(sandboxes.status, "destroyed")))
          .orderBy(desc(sandboxes.createdAt)).limit(1);
        if (sandbox) {
          const attached = await attachToMessage(ctx, sandbox, body.attachments, text);
          if ("error" in attached) return c.json({ error: attached.error }, attached.status);
          text = attached.text;
        } else {
          if (!ctx.artifacts) return c.json({ error: "This server has no file storage, so it cannot take files with a message." }, 409);
          inputFiles = await stashMessageInputs(ctx, messageId, body.attachments);
        }
      }
      const stashed = inputFiles !== undefined;

      /**
       * Durable first: whatever delivery does, the lifecycle and boot sweep
       * find the row.
       */
      await enqueueMessage(db(c, ctx), session.id, text, actor(c), { id: messageId, ...(inputFiles ? { inputFiles } : {}) });
      // Reports held past the unattended ceiling go out now that a person is here.
      if (isCoordinatorCard(session)) {
        const coordinatorId = await personWroteToCoordinator(ctx, db(c, ctx), session.id);
        if (coordinatorId) deferAfterCommit(c, () => tellCoordinator(ctx, coordinatorId).catch(() => {}));
      }

      if (latest.status === "queued" || latest.status === "starting" || latest.status === "running") {
        // Stashed files wait for the run that will carry them, never for a
        // live session that has no way to point at them yet.
        if (!stashed) {
          // A live session hears it now, steering (pi) or queued behind the
          // turn (Claude Code). With none, it stays parked until the run ends.
          const liveSession = ctx.liveInputs.get(latest.id);
          if (liveSession && (await liveSession.deliver(text))) {
            await db(c, ctx)
              .update(sessionMessages)
              .set({ status: "sent", runId: latest.id, sentAt: new Date() })
              .where(eq(sessionMessages.id, messageId));
            return c.json({ queued: false as const, live: true as const, delivery: liveSession.delivery });
          }
          /*
           * The run may be live on another server: the row is committed, that
           * server is told to claim it (run-ownership.ts), and the row is
           * watched for about a second. Sent means live; otherwise it stays
           * parked and the answer is queued.
           */
          respondAfterCommit(c, async () => {
            const sent = await nudgeAndAwaitSent(ctx, latest.id, async () => {
              const [row] = await ctx.db
                .select({ status: sessionMessages.status })
                .from(sessionMessages)
                .where(eq(sessionMessages.id, messageId))
                .limit(1);
              return row?.status === "sent";
            });
            if (!sent) return null;
            const delivery = (await liveDeliveryOf(ctx, latest.id)) ?? "queue";
            return c.json({ queued: false as const, live: true as const, delivery });
          });
        }
        return c.json({ queued: true as const });
      }
      // A follow-up continues the card's own work, never a judge's.
      const conversation = await latestConversationRun(db(c, ctx), session.id);
      const followUp = conversation ?? latest;
      const resumeFrom = await coordinatorFollowUp(
        db(c, ctx),
        session,
        switchTo ? await switchedFollowUp(db(c, ctx), followUp, switchTo) : followUp,
        ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS,
      );
      // Older messages have no author.
      const claimed = await claimQueuedMessages(db(c, ctx), session.id, {
        userId: actor(c), includeAnonymous: true,
      });
      if (claimed.length === 0) {
        // A terminal path claimed it in the same instant; its run
        // carries the message.
        return c.json({ queued: true as const });
      }
      const claimedFiles = claimed.flatMap((m) => m.inputFiles ?? []);
      const run = await startRunIfIdle(db(c, ctx), {
        type: "pipeline" as const,
        sessionId: session.id,
        stageId: resumeFrom.stageId,
        agentProfileId: resumeFrom.agentProfileId,
        prompt: claimed.map((m) => m.text).join("\n"),
        ...(claimedFiles.length > 0 ? { inputFiles: claimedFiles } : {}),
        cliSessionId: resumeFrom.cliSessionId,
        executor: resumeFrom.executor,
        // The person sending the message owns the hours the resumed run
        // spends.
        startedBy: actor(c),
      }, ctx.analytics, (task) => deferAfterCommit(c, async () => task()));
      // A run started meanwhile: the messages wait for it like any other.
      if (run === "busy") {
        await requeueMessages(db(c, ctx), claimed.map((m) => m.id));
        return c.json({ queued: true as const });
      }
      if (run === "gone") return c.json({ error: "not found" }, 404);
      if ("outOfCompute" in run) {
        // Out of compute: requeued for the stranded sweep to deliver later.
        await requeueMessages(db(c, ctx), claimed.map((m) => m.id));
        return c.json({ queued: true as const });
      }
      // The run's prompt carries them, so they are delivered: a run that
      // fails is resumed, not redelivered.
      await markMessagesDelivered(db(c, ctx), claimed.map((m) => m.id), run.id);
      if (resumeFrom.executor === "server") await enqueueRun(ctx, run.id);
      return c.json({ queued: false as const, run }, 201);
    })
    /**
     * What the card's agents produced, per repository: changed files, the
     * diff, and docs/bento/ write-ups. Read from the feature branch in each
     * source repository, so it outlives the sandbox and the worktree.
     */
    .get("/:id/changes", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const repos = await collectSessionChanges(ctx, session.projectId, session.branchName);
      return c.json({ branch: session.branchName, repositories: repos });
    })
    /**
     * One text file of the card's work, by the path an agent wrote for it
     * (a view's Open). Answers JSON, so nothing an agent wrote is served as
     * a page.
     */
    .get("/:id/file", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const file = await readCardFile(ctx, session, c.req.query("path") ?? "");
      if (!file) return c.json({ error: "not found" }, 404);
      return c.json(file);
    })
    /** Where a terminal beside the card opens, on this machine. */
    .get("/:id/folder", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      return c.json({ path: await cardFolder(ctx, session) });
    })
    /**
     * A picture in the card's work, for a view's Image. Only the formats a
     * conversation draws, told by their bytes, and never a page: agents wrote
     * every byte.
     */
    .get("/:id/image", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const image = await readCardImage(ctx, session, c.req.query("path") ?? "");
      if (!image) return c.json({ error: "not found" }, 404);
      c.header("content-type", image.mime);
      c.header("x-content-type-options", "nosniff");
      c.header("content-security-policy", "sandbox");
      c.header("cache-control", "no-store");
      return c.body(new Uint8Array(image.bytes));
    })
    /** Artifact metadata, newest first. Bodies: /api/artifacts/:id/content. */
    .get("/:id/artifacts", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const rows = await db(c, ctx)
        .select({
          id: runArtifacts.id,
          runId: runArtifacts.runId,
          stageSlug: runArtifacts.stageSlug,
          stageName: runArtifacts.stageName,
          path: runArtifacts.path,
          kind: runArtifacts.kind,
          mime: runArtifacts.mime,
          size: runArtifacts.size,
          createdAt: runArtifacts.createdAt,
        })
        .from(runArtifacts)
        .where(eq(runArtifacts.sessionId, session.id))
        .orderBy(desc(runArtifacts.createdAt))
        .limit(200);
      return c.json(rows);
    })
    /**
     * The card a split started from and every card it produced. A child
     * resolves upward first, so both ends answer alike. Null for a card in no
     * group.
     */
    .get("/:id/related", async (c) => {
      // Unfinished product, so a non-tester gets 404. The access check still
      // runs after it: the flag is not an authorization boundary.
      if (!(await getBetaTester(ctx, c))) return c.json({ error: "not found" }, 404);
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      return c.json(await relatedGroup(db(c, ctx), session));
    })
    /** Reopens a finished card. */
    .post("/:id/back", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const moved = moveRefusal(session);
      if (moved) return c.json(moved, 409);
      if (session.status !== "done") return c.json({ error: "only a finished session can be reopened" }, 409);
      const result = await reopenSession(ctx, session.id, actor(c));
      if (!result) return c.json({ error: "the session changed while you were looking at it" }, 409);
      const [updated] = await db(c, ctx).select().from(sessions).where(eq(sessions.id, session.id));
      return c.json(updated);
    })
    /** Marks the card done. */
    .post("/:id/finish", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const moved = moveRefusal(session);
      if (moved) return c.json(moved, 409);
      if (session.status === "done") return c.json({ error: "session is already done" }, 409);
      if (session.status === "cancelled") return c.json({ error: "session is cancelled; reopen it first" }, 409);
      const result = await finishSession(ctx, session.id, actor(c));
      if (!result) return c.json({ error: "the session changed while you were looking at it" }, 409);
      const [updated] = await db(c, ctx).select().from(sessions).where(eq(sessions.id, session.id));
      return c.json(updated);
    })
    /** Files the card under a lane of the board. A label only: no agent starts or stops. */
    .post(
      "/:id/lane",
      zValidator("json", z.object({ stageId: z.string().uuid().nullable() })),
      async (c) => {
        const session = await getAccessibleSession(ctx, c, c.req.param("id"));
        if (!session) return c.json({ error: "not found" }, 404);
        const moved = moveRefusal(session);
        if (moved) return c.json(moved, 409);
        const target = c.req.valid("json").stageId;
        if (target) {
          const [stage] = await db(c, ctx)
            .select({ id: stages.id })
            .from(stages)
            .where(and(eq(stages.id, target), eq(stages.pipelineId, session.pipelineId)));
          if (!stage) return c.json({ error: "that lane is not on this session's board" }, 400);
        }
        const [updated] = await db(c, ctx)
          .update(sessions)
          .set({ boardStageId: target, updatedAt: new Date() })
          .where(eq(sessions.id, session.id))
          .returning();
        ctx.bus.emitBoardEvent({
          type: "session_updated",
          projectId: session.projectId,
          sessionId: session.id,
          status: session.status,
          currentStageId: session.currentStageId,
        });
        return c.json(updated);
      },
    )
    /**
     * Publishes the card's branch and pull requests on demand. The server
     * pushes, never the agent: a push credential must not enter a sandbox. A
     * host driver reads worktrees and a clone driver exports bundles.
     */
    .post("/:id/publish", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const moved = moveRefusal(session);
      if (moved) return c.json(moved, 409);
      const result = await publishCard(ctx, db(c, ctx), session, actor(c), (task) => deferAfterCommit(c, async () => task()));
      if ("refused" in result) return c.json({ error: result.refused }, 409);
      return c.json(result);
    })
    /** Its own request: it costs a GitHub round trip per pull request. */
    .get("/:id/merge-status", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const rows = c.req.query("history") === "all"
        ? await sessionPullRequestHistory(db(c, ctx), session)
        : await sessionPullRequestTargets(db(c, ctx), session);
      if (rows.length === 0) return c.json([]);
      const connection = await githubConnectionFor(ctx);
      const states = await readMergeStates(connection, rows);
      // defaultBranch is the resolve route's business and is dropped here.
      return c.json(states.map(({ defaultBranch, ...pr }) => pr));
    })
    /** How every pull request the card ever opened ended, not only the live ones. */
    .get("/:id/pull-request-status", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const history = await sessionPullRequestHistory(db(c, ctx), session);
      const urls = new Set(history.map((pr) => pr.url));
      const current = await sessionPullRequestTargets(db(c, ctx), session);
      const rows = [...history, ...current.filter((pr) => !urls.has(pr.url))];
      if (rows.length === 0) return c.json([]);
      const connection = await githubConnectionFor(ctx);
      const states = await readPullRequestStates(connection, rows);
      const ended = (state: "merged" | "closed") => states.filter((pr) => pr.state === state).map((pr) => pr.url);
      const merged = ended("merged");
      if (merged.length > 0) {
        const by = actor(c);
        // A merge on GitHub is often seen here first. Not awaited: letting a held agent go takes seconds.
        deferAfterCommit(c, async () => {
          void (async () => {
            await recordEnded(ctx.db, session.id, merged, "merged");
            await recordEnded(ctx.db, session.id, ended("closed"), "closed");
            await finishMergedSession(ctx, session.id, by);
          })().catch((err: unknown) => console.warn(`could not finish merged session ${session.id}:`, err));
        });
      }
      return c.json(states);
    })
    .get("/:id/check-status", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const rows = c.req.query("history") === "all"
        ? await sessionPullRequestHistory(db(c, ctx), session)
        : await sessionPullRequestTargets(db(c, ctx), session);
      if (rows.length === 0) return c.json([]);
      const connection = await githubConnectionFor(ctx);
      const states = await readCheckStates(connection, rows);
      return c.json(states);
    })
    /**
     * Merges the card's open pull requests. A session whose pull requests all
     * merged, with no agent working, is finished: its work has landed.
     */
    .post("/:id/merge", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const moved = moveRefusal(session);
      if (moved) return c.json(moved, 409);
      const rows = await sessionPullRequestTargets(db(c, ctx), session);
      if (rows.length === 0) return c.json({ error: "This session has no open pull request." }, 409);
      const connection = await githubConnectionFor(ctx);
      const merge = connection?.mergePullRequest?.bind(connection);
      if (!merge) return c.json({ error: "Connect GitHub to merge from Bento." }, 409);
      const by = actor(c);
      // GitHub is asked once the request's transaction has let its connection go.
      respondAfterCommit(c, async () => {
        const results = await Promise.all(
          rows.map(async (row) => {
            const parsed = parseRepoUrl(row.repoUrl);
            const base = { number: row.number, url: row.url };
            if (!parsed) return { ...base, merged: false, reason: "The repository's address is not a GitHub one." };
            try {
              return { ...base, ...(await merge({ owner: parsed.owner, repo: parsed.repo, prNumber: row.number })) };
            } catch (err) {
              return { ...base, merged: false, reason: err instanceof Error ? err.message : "GitHub could not be reached." };
            }
          }),
        );
        await recordEnded(ctx.db, session.id, results.filter((r) => r.merged).map((r) => r.url), "merged");
        // A pull request closed without merging is not waited for: another repository's may carry the work.
        const live = results.filter((r) => !("closed" in r && r.closed));
        let finished = false;
        if (live.length > 0 && live.every((r) => r.merged) && session.status !== "cancelled" && !isCoordinatorCard(session)) {
          const agent = await releaseHeldRuns(ctx, session.id);
          finished = agent === "idle" && (await finishSession(ctx, session.id, by)) !== null;
        }
        return Response.json({ results, finished });
      });
      return c.json({ results: [], finished: false });
    })
    /** Checks are re-read here, so a stale drawer cannot start a run nothing needs. */
    .post("/:id/fix-ci-tests", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const moved = moveRefusal(session);
      if (moved) return c.json(moved, 409);
      if (session.status === "done" || session.status === "cancelled") {
        return c.json({ error: `session is ${session.status}; reopen it first` }, 409);
      }
      if (!session.branchName) {
        return c.json({ error: "this session has no branch yet; send it a message to start an agent first" }, 409);
      }
      const rows = await sessionPullRequestTargets(db(c, ctx), session);
      if (rows.length === 0) {
        return c.json({ error: "this session has no pull request yet; publish it first" }, 409);
      }
      const connection = await githubConnectionFor(ctx);
      if (!connection) {
        return c.json({ error: GITHUB_NOT_CONNECTED }, 409);
      }
      const states = await readCheckStates(connection, rows);
      const failing = states.filter((pr) => pr.state === "failed");
      if (failing.length === 0) {
        return c.json(
          {
            error: states.some((pr) => pr.state === "unknown")
              ? "GitHub check status could not be read for this session's pull requests. Try again in a moment."
              : states.some((pr) => pr.state === "pending")
                ? "CI checks are still running on this session's pull requests."
                : "GitHub reports no failing CI checks on this session's pull requests",
          },
          409,
        );
      }

      const result = await startSessionFollowUpRun(
        ctx,
        db(c, ctx),
        session,
        buildCiFixPrompt(failing),
        actor(c),
        "stage",
        (task) => deferAfterCommit(c, async () => task()),
      );
      if (!result.ok) {
        return c.json(
          { error: result.error, ...(result.code ? { code: result.code } : {}) },
          result.status,
        );
      }
      return c.json(result.run, 201);
    })
    /**
     * Starts a run in which the stage's agent rebases onto the latest base
     * and resolves conflicts. The agent only commits: the server pushes with
     * force-with-lease, which the "rebase" kind makes run-executor do
     * whatever the stage's setting. Conflicts are re-read from GitHub here.
     */
    .post("/:id/resolve-conflicts", async (c) => {
      const session = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!session) return c.json({ error: "not found" }, 404);
      const moved = moveRefusal(session);
      if (moved) return c.json(moved, 409);
      if (session.status === "done" || session.status === "cancelled") {
        return c.json({ error: `session is ${session.status}; reopen it first` }, 409);
      }
      if (!session.branchName) {
        return c.json({ error: "this session has no branch yet; send it a message to start an agent first" }, 409);
      }
      const rows = await sessionPullRequestTargets(db(c, ctx), session);
      if (rows.length === 0) {
        return c.json({ error: "this session has no pull request yet; publish it first" }, 409);
      }
      const connection = await githubConnectionFor(ctx);
      if (!connection) {
        return c.json({ error: GITHUB_NOT_CONNECTED }, 409);
      }
      const states = await readMergeStates(connection, rows);
      const conflicted = states.filter((pr) => pr.state === "conflicted");
      if (conflicted.length === 0) {
        // "unknown" is not "clean": GitHub may still be computing, or the
        // read failed.
        return c.json(
          {
            error: states.some((pr) => pr.state === "unknown")
              ? "GitHub has not finished computing mergeability for this session's pull requests, or the state could not be read. Try again in a moment."
              : "GitHub reports no merge conflicts on this session's pull requests",
          },
          409,
        );
      }

      const result = await startSessionRebaseRun(
        ctx,
        db(c, ctx),
        session,
        buildConflictResolutionPrompt(session.branchName, conflicted),
        actor(c),
        (task) => deferAfterCommit(c, async () => task()),
      );
      if (!result.ok) {
        return c.json(
          { error: result.error, ...(result.code ? { code: result.code } : {}) },
          result.status,
        );
      }
      return c.json(result.run, 201);
    })
    .post("/:id/link-pr", zValidator("json", z.object({ prNumber: z.number().int().positive() })), async (c) => {
      const linked = await getAccessibleSession(ctx, c, c.req.param("id"));
      if (!linked) return c.json({ error: "not found" }, 404);
      const moved = moveRefusal(linked);
      if (moved) return c.json(moved, 409);
      const [updated] = await db(c, ctx)
        .update(sessions)
        .set({ prNumber: c.req.valid("json").prNumber, updatedAt: new Date() })
        .where(eq(sessions.id, c.req.param("id")))
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      return c.json(updated);
    })
    .get("/:id/history", async (c) => {
      if (!(await getAccessibleSession(ctx, c, c.req.param("id")))) return c.json({ error: "not found" }, 404);
      const rows = await sessionHistory(c, ctx, c.req.param("id"));
      return c.json(
        rows.map(({ event, actorName, actorEmail }) => ({
          ...event,
          actorName: actorName ?? null,
          actorEmail: actorEmail ?? null,
        })),
      );
    })
    /** Stage moves only. Kept for clients written before the history view. */
    .get("/:id/transitions", async (c) => {
      if (!(await getAccessibleSession(ctx, c, c.req.param("id")))) return c.json({ error: "not found" }, 404);
      const rows = await db(c, ctx)
        .select()
        .from(sessionEvents)
        .where(and(eq(sessionEvents.sessionId, c.req.param("id"))))
        .orderBy(asc(sessionEvents.at));
      return c.json(rows);
    });
}

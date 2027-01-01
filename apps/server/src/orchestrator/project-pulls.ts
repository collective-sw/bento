import { and, asc, desc, eq, gt, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { NOT_MOVED, moveRefusal } from "../handoff/lock.js";
import { agentRuns, sessionEvents, sessionPullRequests, sessions, projects, repositories, type Db } from "@bento/db";
import { parseRepoUrl, type GitHubClient, type GitHubPublisher } from "@bento/github";
import type { AppContext } from "../context.js";
import { pullRequestStateOf } from "../session-prs.js";
import { githubConnectionFor } from "../github.js";
import { cardBranch } from "./branch-rotation.js";
import { finishSession } from "./session-lifecycle.js";
import { afterRelease, releaseHeldRuns } from "./held-run.js";
import { NOT_COORDINATOR, isCoordinatorCard } from "./project-chat.js";
import { ACTIVE_RUN_STATUSES } from "./start-run.js";

/** How many of a project's pull requests a console is shown. */
const LIST_MAX = 100;
/** How many open ones one refresh asks GitHub about, least recently asked first. */
const REFRESH_MAX = 12;
/** A row GitHub answered for this recently is not asked about again. */
const REFRESH_EVERY_MS = 30_000;
const GITHUB_TIMEOUT_MS = 8000;

export interface ProjectPullRequest {
  id: string;
  sessionId: string;
  /** The card's title, which is what the pull request was opened as. */
  title: string;
  number: number;
  url: string;
  repository: string;
  state: "open" | "merged" | "closed";
  checks: "passed" | "pending" | "failed" | null;
  mergeable: "clean" | "conflicted" | null;
  /** An agent is working on the card now. */
  working: boolean;
  openedAt: string;
  updatedAt: string;
}

function repositoryName(name: string | null, repoUrl: string): string {
  return name ?? (repoUrl.replace(/\.git$/, "").split("/").slice(-1)[0] || repoUrl);
}

/** Every pull request the project's cards opened, newest first, as last read from GitHub. */
export async function listProjectPullRequests(db: Db, projectId: string): Promise<ProjectPullRequest[]> {
  const rows = await db
    .select({
      pr: sessionPullRequests,
      session: { title: sessions.title },
      repository: repositories.name,
      // As a thread's state: an agent held open between turns is not working.
      working: sql<boolean>`exists (
        select 1 from agent_runs r where r.session_id = ${sessions.id} and r.status in ('queued', 'starting', 'running')
          and coalesce((select e.type from run_events e where e.run_id = r.id
            and (e.type <> 'message' or e.payload->>'role' <> 'system') order by e.id desc limit 1), '') <> 'result')`,
    })
    .from(sessionPullRequests)
    .innerJoin(sessions, eq(sessions.id, sessionPullRequests.sessionId))
    .leftJoin(repositories, eq(repositories.id, sessionPullRequests.repositoryId))
    .where(and(eq(sessions.projectId, projectId), NOT_COORDINATOR, NOT_MOVED))
    .orderBy(desc(sessionPullRequests.createdAt))
    .limit(LIST_MAX);
  return rows.map(({ pr, session, repository, working }) => ({
    id: pr.id,
    sessionId: pr.sessionId,
    title: pr.title ?? session.title,
    number: pr.number,
    url: pr.url,
    repository: repositoryName(repository, pr.repoUrl),
    state: pr.state === "merged" || pr.state === "closed" ? pr.state : "open",
    checks: pr.state === "open" && (pr.checks === "passed" || pr.checks === "pending" || pr.checks === "failed") ? pr.checks : null,
    mergeable: pr.state === "open" && (pr.mergeable === "clean" || pr.mergeable === "conflicted") ? pr.mergeable : null,
    working,
    openedAt: pr.createdAt.toISOString(),
    updatedAt: pr.updatedAt.toISOString(),
  }));
}

async function bounded<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("GitHub did not answer in time")), GITHUB_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asks GitHub about the project's open pull requests and records the answers.
 * Outside any request transaction: it waits on GitHub. A session whose pull
 * requests all merged on GitHub, with no agent working, is finished, as a
 * merge from Bento finishes it. Returns whether any row changed.
 */
export async function refreshProjectPullRequests(
  ctx: AppContext,
  projectId: string,
  by: string,
  /** A test's stand-in for the project's GitHub connection. */
  using?: Pick<GitHubClient, "checks" | "mergeState"> & Pick<GitHubPublisher, "getPullRequest">,
): Promise<boolean> {
  const [project] = await ctx.db.select({ organizationId: projects.organizationId }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (!project) return false;
  const due = await ctx.db
    .select({ pr: sessionPullRequests })
    .from(sessionPullRequests)
    .innerJoin(sessions, eq(sessions.id, sessionPullRequests.sessionId))
    .where(
      and(
        eq(sessions.projectId, projectId),
        NOT_COORDINATOR,
        NOT_MOVED,
        eq(sessionPullRequests.state, "open"),
        or(isNull(sessionPullRequests.stateCheckedAt), lt(sessionPullRequests.stateCheckedAt, new Date(Date.now() - REFRESH_EVERY_MS))),
      ),
    )
    .orderBy(sql`${sessionPullRequests.stateCheckedAt} asc nulls first`)
    .limit(REFRESH_MAX);
  if (due.length === 0) return false;
  const connection = using ?? (await githubConnectionFor(ctx));
  if (!connection) return false;

  let changed = false;
  const merged = new Set<string>();
  await Promise.all(
    due.map(async ({ pr }) => {
      const parsed = parseRepoUrl(pr.repoUrl);
      if (!parsed) return;
      const ref = { owner: parsed.owner, repo: parsed.repo, prNumber: pr.number };
      try {
        const details = await bounded(connection.getPullRequest(ref));
        const state = pullRequestStateOf(details);
        let checks: string | null = null;
        let mergeable: string | null = null;
        if (state === "open") {
          const [summary, merge] = await Promise.all([
            bounded(connection.checks(ref)).catch(() => null),
            connection.mergeState ? bounded(connection.mergeState(ref)).catch(() => null) : null,
          ]);
          checks = summary ? (summary.failed > 0 ? "failed" : summary.pending > 0 ? "pending" : "passed") : pr.checks;
          mergeable = merge && merge.state !== "unknown" ? merge.state : null;
        }
        const same = state === pr.state && checks === pr.checks && mergeable === pr.mergeable && details.title === pr.title;
        await ctx.db
          .update(sessionPullRequests)
          .set({ state, checks, mergeable, title: details.title, stateCheckedAt: new Date(), ...(same ? {} : { updatedAt: new Date() }) })
          .where(and(eq(sessionPullRequests.id, pr.id), eq(sessionPullRequests.number, pr.number)));
        if (!same) changed = true;
        if (state === "merged") merged.add(pr.sessionId);
      } catch {
        // Unreadable now: the stored answer stands and the next refresh asks again.
      }
    }),
  );
  for (const sessionId of merged) await finishMergedSession(ctx, sessionId, by);
  return changed;
}

/** PR numbers are local to a repository. Match the full URL. */
export async function recordEnded(db: Db, sessionId: string, urls: string[], state: "merged" | "closed"): Promise<void> {
  if (urls.length === 0) return;
  await db
    .update(sessionPullRequests)
    .set({ state, checks: null, mergeable: null, stateCheckedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(sessionPullRequests.sessionId, sessionId), inArray(sessionPullRequests.url, urls), ne(sessionPullRequests.state, state), ne(sessionPullRequests.state, "merged")));
}

/**
 * Finishes every unfinished session whose recorded pull requests all merged.
 * The refresh finishes one only as it sees the merge, which a session whose
 * agent was mid turn then let pass.
 */
export async function finishMergedSessions(ctx: AppContext): Promise<void> {
  const rows = await ctx.db
    .selectDistinct({ id: sessions.id })
    .from(sessions)
    .innerJoin(sessionPullRequests, eq(sessionPullRequests.sessionId, sessions.id))
    .where(
      and(
        NOT_COORDINATOR,
        NOT_MOVED,
        notInArray(sessions.status, ["done", "cancelled"]),
        eq(sessionPullRequests.state, "merged"),
      ),
    );
  for (const row of rows) {
    try {
      await finishMergedSession(ctx, row.id);
    } catch (err) {
      console.warn(`could not finish merged session ${row.id}:`, err);
    }
  }
}

/** A session whose pull requests all merged, with no agent working, is finished. */
export async function finishMergedSession(ctx: AppContext, sessionId: string, by?: string): Promise<void> {
  const [session] = await ctx.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (!session || session.status === "done" || session.status === "cancelled" || isCoordinatorCard(session)) return;
  // The person wrote again after the merge, so the conversation is theirs to end.
  if (session.followUpBranch) return;
  // Its machine finishes it.
  if (moveRefusal(session)) return;
  const live = await ctx.db
    .select({ state: sessionPullRequests.state, updatedAt: sessionPullRequests.updatedAt })
    .from(sessionPullRequests)
    .where(and(eq(sessionPullRequests.sessionId, sessionId), eq(sessionPullRequests.branch, cardBranch(session))))
    .orderBy(asc(sessionPullRequests.createdAt));
  // A pull request closed without merging is not waited for: another repository's may carry the work.
  const waited = live.filter((row) => row.state !== "closed");
  if (waited.length === 0 || waited.some((row) => row.state !== "merged")) return;
  // Reopened after the merge was recorded: it is the person's to finish.
  const mergedAt = new Date(Math.max(...waited.map((row) => row.updatedAt.getTime())));
  const [reopened] = await ctx.db
    .select({ id: sessionEvents.id })
    .from(sessionEvents)
    .where(and(eq(sessionEvents.sessionId, sessionId), eq(sessionEvents.trigger, "manual_back"), gt(sessionEvents.at, mergedAt)))
    .limit(1);
  if (reopened) return;
  const [active] = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.sessionId, sessionId), inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES])))
    .limit(1);
  if (active) {
    const agent = await releaseHeldRuns(ctx, sessionId);
    // Mid turn: the reap's sweep asks again once the turn is over.
    if (agent === "working") return;
    if (agent === "releasing") {
      afterRelease(ctx, sessionId, () => finishMergedSession(ctx, sessionId, by));
      return;
    }
  }
  await finishSession(ctx, sessionId, by);
}
